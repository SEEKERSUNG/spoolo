/* ==========================================================================
   SPOOLO · app — 取景 / 快门 / 冲印 / 影集
   ========================================================================== */
(function () {
  'use strict';

  var S = window.SPOOLO;
  var Store = S.Store;
  var I18N = S.I18N;
  var t = I18N.t;
  /* 成片 WebGL 上下文惰性创建：首屏只编译预览 shader，避免启动时同步创建
     第二个 WebGL 上下文 + 5 个 shader 阻塞首帧；空闲时预热，首次拍照直接复用。 */
  var gpuDevelop = null, gpuDevelopTried = false;
  var gpuDevelopRetry = false;
  function getGpuDevelop() {
    if (gpuDevelopTried) return gpuDevelop;
    gpuDevelopTried = true;
    try { gpuDevelop = S.GLDevelop ? S.GLDevelop() : null; } catch (e) { gpuDevelop = null; }
    return gpuDevelop;
  }

  function rebuildGpuDevelop() {
    if (gpuDevelop && gpuDevelop.dispose) {
      try { gpuDevelop.dispose(); } catch (e) { /* 旧上下文已失效，忽略 */ }
    }
    gpuDevelop = null;
    gpuDevelopTried = false;
    return getGpuDevelop();
  }
  var FRAMES_PER_ROLL = 36;
  var PREFS_KEY = 'spoolo.prefs.v1';
  /* 缩略图直接从冲印完成的原图缩放：720px 让影集格子（约 165 CSS × DPR3）
     与灯箱（约 282 CSS × DPR3）的缩小倍率接近，颗粒图案同源、观感一致 */
  var THUMB_W = 720;
  /* CPU 兜底（软件 WebGL / WebGL 丢失）优先保证成片速度：GPU 路径仍按源分辨率
     输出；CPU 路径按画质模式限制长边，避免低端机上“最后一步”等太久。 */
  var QUALITY_PREVIEW = {
    high: { min: 600000, max: 1000000, start: 1000000 },
    medium: { min: 360000, max: 600000, start: 600000 },
    low: { min: 120000, max: 300000, start: 180000 }
  };
  function qualityPreviewRange() {
    return QUALITY_PREVIEW[prefs.quality] || QUALITY_PREVIEW.medium;
  }
  function qualityGpuMax() {
    if (prefs.quality === 'high') return 6000000;
    if (prefs.quality === 'medium') return 4000000;
    var finePointer = window.matchMedia ? window.matchMedia('(pointer: fine)').matches : false;
    return finePointer ? 2500000 : 2000000;
  }
  function qualityOutputMax() {
    return prefs.quality === 'high' ? 3072 : prefs.quality === 'medium' ? 2560 : 1920;
  }
  function cpuMaxLongEdge() {
    return prefs.quality === 'high' ? 2048 : prefs.quality === 'medium' ? 1600 : 1280;
  }

  var $ = function (sel, root) { return (root || document).querySelector(sel); };
  var $$ = function (sel, root) {
    return Array.prototype.slice.call((root || document).querySelectorAll(sel));
  };
  var pad2 = function (n) { return (n < 10 ? '0' : '') + n; };
  var fmtEv = function (v) { return (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(1); };

  /* ---------- 状态 ---------- */
  var state = {
    ev: 0,                    /* 以 1/3 档为单位 */
    facing: 'environment',
    stream: null,
    live: false,
    mirror: false,
    source: 'none',           /* camera | file | none */
    sourceUrl: null,          /* 导入图当前使用的 blob URL，换图时释放 */
    sourceLock: false,        /* 用户已选好导入底片，晚到的镜头请求不再顶掉它 */
    importHint: false,        /* 刚显示过导入错误提示，晚到的相机失败不要覆盖它 */
    cameraLost: false,        /* 轨道被系统掐断，回到相机时自动重连一次 */
    busy: false,
    rewinding: false,         /* 回卷动画期间不接受新的快门 */
    dirty: true,
    running: true,
    previewPixels: 180000,
    shots: [],
    urls: [],
    current: null,            /* 灯箱中的照片 */
    managing: false,
    selected: Object.create(null),
    /* 光谱模拟：数据启动后懒加载，LUT 只保留当前胶片×相纸一份 */
    spectralLut: null,
    spectralFilmId: '',
    spectralPaperId: '',
    spectralFilmObj: null,
    spectralLoading: false,
    spectralError: '',
    spectralLoadPromise: null,
    spectralBakeTimer: 0,
    spectralPendingFilm: '',
    spectralPendingPaper: '',
    /* 始终保留中文翻译 key，切换语言时重画当前临时状态 */
    spectralStatus: '正在载入…',
    noticeText: '',
    procTitle: '',
    procNote: ''
  };

  /* LUT / CPU 成片 Worker：不可用或被安全策略拦截时，下面所有调用都会回到
     原来的主线程路径，功能不丢，只是会重新出现长任务。 */
  var spectralWorker = null, spectralWorkerTried = false, spectralWorkerReady = null;
  var spectralWorkerFailed = false, spectralWorkerSeq = 0;
  var spectralWorkerPending = Object.create(null);
  var spectralBakeSerial = 0;

  var prefs = loadPrefs();
  state.ev = prefs.ev;

  function clampInt(v, min, max, dflt) {
    v = Math.round(Number(v));
    if (!isFinite(v)) return dflt;
    return Math.min(max, Math.max(min, v));
  }

  /* 本地存的偏好可能是旧版本/手工改过的脏值，读进来先收敛到可用范围 */
  function normalizePrefs(p) {
    p.ev = clampInt(p.ev, -6, 6, 0);
    p.roll = clampInt(p.roll, 1, 9999, 1);

    var frame = Math.round(Number(p.frame));
    if (!isFinite(frame) || frame < 1) frame = 1;
    if (frame > FRAMES_PER_ROLL) {
      /* 旧数据停在“本卷已满但没来得及回卷”的状态：顺延到新卷 */
      p.roll = Math.min(9999, p.roll + 1);
      frame = 1;
    }
    p.frame = frame;

    p.timer = Number(p.timer) === 3 || Number(p.timer) === 10 ? Number(p.timer) : 0;
    p.flash = [0, 1, 2].indexOf(Number(p.flash)) >= 0 ? Number(p.flash) : 0;
    p.grid = !!p.grid;
    p.date = !!p.date;
    p.sound = !!p.sound;
    p.grain = p.grain === undefined ? true : !!p.grain;
    p.lang = p.lang === 'en' ? 'en' : 'zh-CN';
    var q = p.quality;
    if (q === 'sharp' || q === 'auto') q = 'medium';
    else if (q === 'eco') q = 'low';
    else if (['high', 'medium', 'low'].indexOf(q) < 0) q = 'medium';
    p.quality = q;
    if (typeof p.spectralFilm !== 'string' || !p.spectralFilm) p.spectralFilm = 'kodak_portra_400';
    if (typeof p.spectralPaper !== 'string' || !p.spectralPaper) p.spectralPaper = 'kodak_portra_endura';
    return p;
  }

  function loadPrefs() {
    var d = {
      ev: 0, grid: true, date: false, sound: true, grain: true, timer: 0, flash: 0, roll: 1, frame: 1,
      lang: 'zh-CN', quality: 'medium', spectralFilm: 'kodak_portra_400', spectralPaper: 'kodak_portra_endura'
    };
    try {
      var raw = localStorage.getItem(PREFS_KEY);
      if (raw) {
        var p = JSON.parse(raw);
        for (var k in d) if (p[k] !== undefined) d[k] = p[k];
      }
    } catch (e) { /* 忽略 */ }
    return normalizePrefs(d);
  }
  function savePrefs() {
    try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch (e) { /* 忽略 */ }
  }

  function qualityLabel() {
    return prefs.quality === 'high' ? '高' : prefs.quality === 'medium' ? '中' : '低';
  }
  function updateQualityUi() {
    var mode = qualityLabel();
    $$('[data-quality-toggle]').forEach(function (b) {
      b.textContent = t('画质') + ' ' + t(mode);
      b.setAttribute('aria-label', t('画质：' + mode));
      b.title = t('画质：' + mode);
    });
  }
  function applyQuality() {
    state.previewPixels = qualityPreviewRange().start;
    layoutPreview();
    updateQualityUi();
  }
  function cycleQuality() {
    var order = ['low', 'medium', 'high'];
    prefs.quality = order[(order.indexOf(prefs.quality) + 1) % order.length];
    savePrefs();
    applyQuality();
    toast(t('画质：' + qualityLabel()));
  }
  /* 载入期间用的占位乳剂：只保证 UI 字段完整，不参与冲印 */
  var PENDING_FILM = {
    code: '···', name: '正在载入', en: '', process: '', iso: 0, tone: '#c9a888',
    grain: { amount: 0, size: 1, shadow: 0, coarse: 0, coarseScale: 2 },
    halation: null, vignette: 0, leak: 0, lens: false
  };
  function currentFilm() {
    return state.spectralFilmObj || PENDING_FILM;
  }

  /* ---------- 光谱模拟（spektrafilm 移植层的懒加载与 UI） ---------- */
  function activeSpectralLut() {
    return state.spectralLut || null;
  }
  function spectralSwitchPending() {
    return (state.spectralPendingFilm && state.spectralFilmId &&
        state.spectralPendingFilm !== state.spectralFilmId) ||
      (state.spectralPendingPaper && state.spectralPaperId &&
        state.spectralPendingPaper !== state.spectralPaperId);
  }
  function activeSpectral() {
    return !!(state.spectralLut && state.spectralFilmObj && !spectralSwitchPending());
  }
  function spectralFilmIndex(id) {
    if (!S.Spektra) return 0;
    var list = S.Spektra.films();
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return i;
    return 0;
  }
  function spectralPaperName(id) {
    if (!S.Spektra) return '';
    var list = S.Spektra.papers();
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i].name;
    return '';
  }
  function spectralPaperShort(id) {
    return PAPER_CODES[id] || spectralPaperName(id) || '—';
  }
  function spectralFilmLabel(id) {
    if (!S.Spektra) return id;
    var list = S.Spektra.films();
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === id) return list[i].code + ' · ' + list[i].name;
    }
    return id;
  }
  function setSpectralStatus(text) {
    state.spectralStatus = text;
    if (el.spectraStatus) el.spectraStatus.textContent = t(text);
  }
  function loadScriptOnce(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = function () { resolve(); };
      s.onerror = function () { reject(new Error('script-load-failed')); };
      document.head.appendChild(s);
    });
  }
  function ensureSpectralData() {
    if (S.Spektra && S.SPEKTRA_DATA) return Promise.resolve();
    if (state.spectralLoadPromise) return state.spectralLoadPromise;
    state.spectralLoadPromise = loadScriptOnce('js/spektra-data.js?v=1.29.3')
      .then(function () { return loadScriptOnce('js/spektra.js?v=1.29.3'); })
      .then(function () {
        if (!S.Spektra || !S.SPEKTRA_DATA) throw new Error('spectral-data-missing');
        /* setData() 会原地解码并替换 base64 字符串；先把未解码的快照交给
           Worker，避免 Worker 再对 Float32Array 调 atob。 */
        getSpectralWorker(S.SPEKTRA_DATA);
        S.Spektra.setData(S.SPEKTRA_DATA);
      })
      .catch(function (err) {
        state.spectralLoadPromise = null;
        throw err;
      });
    return state.spectralLoadPromise;
  }

  /* Worker 只负责两件重活：33³ LUT 烘焙、CPU 成片像素循环。
     数据传输用 structured clone：render 的源图必须留一份在主线程，Worker
     失败时才能安全回退；bake 的结果才用 transfer。 */
  function getSpectralWorker(data) {
    if (spectralWorkerTried) return spectralWorker;
    spectralWorkerTried = true;
    var payload = data || S.SPEKTRA_DATA;
    if (typeof Worker !== 'function' || !payload) return null;
    try {
      var w = new Worker('js/spektra-worker.js?v=1.29.3');
      spectralWorker = w;
      spectralWorkerReady = new Promise(function (resolve) {
        w.onmessage = function (e) {
          var m = e.data || {};
          if (m.type === 'ready') {
            if (m.ok === false) spectralWorkerFailed = true;
            resolve(m.ok !== false);
            return;
          }
          if (m.id == null) return;
          var p = spectralWorkerPending[m.id];
          if (!p) return;
          delete spectralWorkerPending[m.id];
          if (m.type === 'error') p.reject(new Error(m.message || 'worker-error'));
          else p.resolve(m.lut != null ? m.lut : m.data);
        };
        w.onerror = function () {
          spectralWorkerFailed = true;
          resolve(false);
          Object.keys(spectralWorkerPending).forEach(function (id) {
            spectralWorkerPending[id].reject(new Error('worker-failed'));
          });
          spectralWorkerPending = Object.create(null);
        };
        w.postMessage({ type: 'init', data: payload });
      });
    } catch (e) {
      spectralWorker = null;
      spectralWorkerReady = null;
    }
    return spectralWorker;
  }

  function bakeSpectral(filmId, paperId) {
    var w = getSpectralWorker();
    if (!w || !spectralWorkerReady || spectralWorkerFailed) {
      return Promise.resolve().then(function () {
        return S.Spektra.bake(filmId, paperId, 33);
      });
    }
    return spectralWorkerReady.then(function (ready) {
      if (!ready || spectralWorkerFailed) return S.Spektra.bake(filmId, paperId, 33);
      return new Promise(function (resolve, reject) {
        var id = ++spectralWorkerSeq;
        spectralWorkerPending[id] = { resolve: resolve, reject: reject };
        try {
          w.postMessage({ type: 'bake', id: id, filmId: filmId, paperId: paperId, size: 33 });
        } catch (e) {
          delete spectralWorkerPending[id];
          reject(e);
        }
      });
    }).catch(function () {
      return S.Spektra.bake(filmId, paperId, 33);
    });
  }

  function renderCpu(data, w, h, film, opts) {
    var worker = getSpectralWorker();
    if (!worker || !spectralWorkerReady || spectralWorkerFailed) {
      return Promise.resolve().then(function () {
        return S.render(data, w, h, film, opts);
      });
    }
    return spectralWorkerReady.then(function (ready) {
      if (!ready || spectralWorkerFailed) return S.render(data, w, h, film, opts);
      return new Promise(function (resolve, reject) {
        var id = ++spectralWorkerSeq;
        spectralWorkerPending[id] = { resolve: resolve, reject: reject };
        try {
          worker.postMessage({ type: 'render', id: id, data: data, w: w, h: h, film: film, opts: opts });
        } catch (e) {
          delete spectralWorkerPending[id];
          reject(e);
        }
      });
    }).then(function (out) {
      return out instanceof ArrayBuffer ? new Uint8ClampedArray(out) : out;
    }).catch(function () {
      return S.render(data, w, h, film, opts);
    });
  }

  var PAPER_CODES = {
    kodak_portra_endura: 'ENDURA',
    kodak_endura_premier: 'PREMIER',
    kodak_supra_endura: 'SUPRA',
    kodak_ektacolor_edge: 'EDGE',
    kodak_ultra_endura: 'ULTRA',
    fujifilm_crystal_archive_typeii: 'CRYSTAL',
    kodak_2383: '2383',
    kodak_2393: '2393'
  };
  /* 列表重绘会销毁当前按钮；键盘选纸/选卷后仍要留在原卡片上，
     否则移动抽屉的焦点会掉到 body，下一次 Tab 只能从关闭键重新开始。 */
  function replaceCardsHtml(list, html) {
    var active = document.activeElement;
    var card = active && active.closest ? active.closest('.film-card') : null;
    var index = card && list.contains(card) ? card.getAttribute('data-index') : null;
    list.innerHTML = html;
    if (index === null) return;
    var next = list.querySelector('.film-card[data-index="' + index + '"] .film-load');
    if (next) {
      try { next.focus({ preventScroll: true }); } catch (e) { next.focus(); }
    }
  }
  function renderPaperList() {
    if (!el.paperList) return;
    if (!S.Spektra) {
      el.paperList.innerHTML = '<li class="panel-note">' + t('正在载入相纸…') + '</li>';
      return;
    }
    var list = S.Spektra.papers();
    var activeId = state.spectralPendingPaper || state.spectralPaperId;
    var html = '';
    list.forEach(function (p, i) {
      var on = p.id === activeId;
      var code = PAPER_CODES[p.id] || 'PAPER';
      html +=
        '<li class="film-card' + (on ? ' is-active' : '') + '" data-index="' + i + '">' +
        '<button class="film-load" type="button" aria-pressed="' + on + '">' +
        '<span class="fc-swatch" style="--tone:#d8cbb6"></span>' +
        '<span class="fc-head"><span class="fc-code">' + code + '</span><span class="fc-badge">' + t('使用中') + '</span></span>' +
        '<span class="fc-name">' + p.name + '</span>' +
        '<span class="fc-en">' + t(p.kind || '彩色相纸') + ' · ' + t(p.type === 'positive' ? '正像' : '负像') + ' · ' + (p.view || 'D50') + ' ' + t('观察光') + '</span>' +
        '<span class="fc-note">' + t('换纸会重新烘焙当前胶卷的 LUT。') + '</span>' +
        '</button></li>';
    });
    replaceCardsHtml(el.paperList, html);
  }
  /* 选纸只改高亮，不再整列表 innerHTML 重建：快速连点时 DOM 开销小得多 */
  function updatePaperListActive() {
    if (!el.paperList || !S.Spektra) return;
    var list = S.Spektra.papers();
    var activeId = state.spectralPendingPaper || state.spectralPaperId;
    var idx = -1;
    for (var i = 0; i < list.length; i++) if (list[i].id === activeId) { idx = i; break; }
    $$('.film-card', el.paperList).forEach(function (li) {
      var on = Number(li.dataset.index) === idx;
      li.classList.toggle('is-active', on);
      var b = li.querySelector('.film-load');
      if (b) b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }
  function setPaper(index) {
    if (!S.Spektra) return;
    var list = S.Spektra.papers();
    var n = list.length;
    if (!n) return;
    var i = ((index % n) + n) % n;
    var id = list[i].id;
    if (id === (state.spectralPendingPaper || state.spectralPaperId) && activeSpectral()) return;
    prefs.spectralPaper = id;
    savePrefs();
    queueSpectralBake(state.spectralPendingFilm || state.spectralFilmId, id);
    updatePaperListActive();
  }
  function commitSpectralBake(filmId, paperId) {
    if (!S.Spektra) return;
    var prevFilm = state.spectralFilmId;
    var serial = ++spectralBakeSerial;
    setSpectralStatus('正在计算 ' + spectralFilmLabel(filmId) + ' × ' + spectralPaperName(paperId) + ' …');
    bakeSpectral(filmId, paperId).then(function (lut) {
      if (serial !== spectralBakeSerial) return;
      state.spectralLut = lut;
      state.spectralFilmId = filmId;
      state.spectralPaperId = paperId;
      state.spectralPendingFilm = filmId;
      state.spectralPendingPaper = paperId;
      state.spectralFilmObj = S.Spektra.effectsFor(filmId);
      state.spectralError = '';
      prefs.spectralFilm = filmId;
      prefs.spectralPaper = paperId;
      savePrefs();
      setSpectralStatus('已就绪 · 33³ LUT · ' + S.Spektra.films().length + ' 卷 / ' +
        S.Spektra.papers().length + ' 种相纸');
      paintCurrentFilm();
      renderFilmList();
      renderPaperList();
      refreshPreview();
      if (prevFilm && prevFilm !== filmId) {
        el.canister.classList.remove('swapping');
        void el.canister.offsetWidth;
        el.canister.classList.add('swapping');
        if (state.live || state.source !== 'none') Sound.play('tick');
      }
    }).catch(function () {
      if (serial !== spectralBakeSerial) return;
      state.spectralLut = null;
      state.spectralFilmObj = null;
      state.spectralError = '光谱 LUT 计算失败，请换一组胶卷 / 相纸重试';
      setSpectralStatus('LUT 计算失败 · 请换一组胶卷 / 相纸重试');
      paintCurrentFilm();
      renderFilmList();
      renderPaperList();
      refreshPreview();
      toast('光谱 LUT 计算失败，请换一组胶卷 / 相纸重试');
    });
  }
  function queueSpectralBake(filmId, paperId) {
    if (!S.Spektra) return;
    state.spectralPendingFilm = filmId;
    state.spectralPendingPaper = paperId;
    setSpectralStatus('正在计算 ' + spectralFilmLabel(filmId) + ' × ' + spectralPaperName(paperId) + ' …');
    clearTimeout(state.spectralBakeTimer);
    state.spectralBakeTimer = setTimeout(function () {
      commitSpectralBake(state.spectralPendingFilm, state.spectralPendingPaper);
    }, 80);
  }
  function loadSpectral() {
    if (state.spectralLoading || activeSpectral()) return;
    state.spectralLoading = true;
    state.spectralError = '';
    setSpectralStatus('正在载入光谱数据…');
    ensureSpectralData().then(function () {
      getSpectralWorker();
      var films = S.Spektra.films(), papers = S.Spektra.papers();
      var fid = prefs.spectralFilm, pid = prefs.spectralPaper, i, hasF = false, hasP = false;
      for (i = 0; i < films.length; i++) if (films[i].id === fid) hasF = true;
      if (!hasF) fid = films.length ? films[0].id : '';
      for (i = 0; i < papers.length; i++) if (papers[i].id === pid) hasP = true;
      if (!hasP) pid = S.Spektra.defaultPaper(fid);
      state.spectralLoading = false;
      commitSpectralBake(fid, pid);
    }).catch(function () {
      state.spectralLoading = false;
      state.spectralError = '光谱数据加载失败，请刷新页面重试';
      setSpectralStatus('光谱数据加载失败 · 请刷新页面重试');
      paintCurrentFilm();
      toast('光谱数据加载失败，请检查网络后刷新');
    });
  }
  function cycleSpectralFilm(step) {
    if (!S.Spektra) return;
    var list = S.Spektra.films();
    if (!list.length) return;
    var i = spectralFilmIndex(state.spectralPendingFilm || state.spectralFilmId);
    setFilm(i + step);
  }

  /* ---------- 元素 ---------- */
  var el = {
    video: $('#cam'),
    preview: $('#preview'),
    still: $('#still'),
    frameBox: $('#frameBox'),
    canister: $('#canister'),
    canSwatch: $('#canSwatch'),
    canCode: $('#canCode'),
    canName: $('#canName'),
    canMeta: $('#canMeta'),
    canBars: $('#canBars'),
    rollKnob: $('#rollKnob'),
    counterDigits: $('#counterDigits'),
    rollNo: $('#rollNo'),
    roCode: $('#roCode'),
    roIso: $('#roIso'),
    roEv: $('#roEv'),
    roLeft: $('#roLeft'),
    evValue: $('#evValue'),
    evWheel: $('#evWheel'),
    evDrum: $('#evDrum'),
    timerVal: $('#timerVal'),
    flashVal: $('#flashVal'),
    flashFx: $('#flashFx'),
    notice: $('#vfNotice'),
    noticeText: $('#vfNoticeText'),
    countdown: $('#countdown'),
    lab: $('#lab'),
    scrim: $('#scrim'),
    frames: $('#frames'),
    filmList: $('#filmList'),
    negatives: $('#negatives'),
    albumStat: $('#albumStat'),
    albumManage: $('#albumManage'),
    albumImport: $('#albumImport'),
    albumBatch: $('#albumBatch'),
    batchCount: $('#batchCount'),
    batchAll: $('#batchAll'),
    batchSave: $('#batchSave'),
    batchDelete: $('#batchDelete'),
    lightbox: $('#lightbox'),
    lbImage: $('#lbImage'),
    lbCode: $('#lbCode'),
    lbName: $('#lbName'),
    lbMeta: $('#lbMeta'),
    spectraStatus: $('#spectraStatus'),
    paperList: $('#paperList'),
    processing: $('#processing'),
    procBar: $('#procBar'),
    procTitle: $('#procTitle'),
    procNote: $('#procNote'),
    toast: $('#toast'),
    toastText: $('#toastText'),
    toastUndo: $('#toastUndo'),
    liveAnnounce: $('#liveAnnounce'),
    fileInput: $('#fileInput'),
    peekImg: $('#peekImg'),
    peekEmpty: $('#peekEmpty'),
    shutter: $('#shutter')
  };

  /* ======================================================================
     取景
     ====================================================================== */
  var ctx = null;                    /* Canvas2D 兜底 */
  var gl = null, glReady = false;    /* WebGL 预览 */
  var glProg = null, glBuf = null, glVideoTex = null, glSpecTex = null, glU = null;
  var lutKey = '';
  var videoTexW = 0, videoTexH = 0;   /* 预览视频纹理已分配的尺寸，用于复用存储 */
  var uploadCanvas = null;            /* 源图超过 GPU 纹理上限时的预缩放画布 */
  var glMaxTex = 4096;
  var pw = 320, ph = 213;

  var GL_VS = [
    'attribute vec2 aPos;',
    'varying vec2 vUv;',
    'void main() {',
    '  vUv = (aPos + 1.0) * 0.5;',
    '  gl_Position = vec4(aPos, 0.0, 1.0);',
    '}'
  ].join('\n');

  var GL_FS = [
    '#ifdef GL_FRAGMENT_PRECISION_HIGH',
    'precision highp float;',
    '#else',
    'precision mediump float;',
    '#endif',
    'varying vec2 vUv;',
    'uniform sampler2D uVideo;',
    'uniform sampler2D uSpec;',
    'uniform vec4 uCrop;',
    'uniform float uMirror, uSpecExp, uSpecSize, uSpecTiles, uSpecRows;',
    'float s2l(float x) { return x <= 0.04045 ? x / 12.92 : pow((x + 0.055) / 1.055, 2.4); }',
    'float l2s(float x) { return x <= 0.0031308 ? 12.92 * x : 1.055 * pow(x, 1.0 / 2.4) - 0.055; }',
    'vec3 specSlice(float z, vec2 p) {',
    '  float tx = mod(z, uSpecTiles) * uSpecSize;',
    '  float ty = floor(z / uSpecTiles) * uSpecSize;',
    '  return texture2D(uSpec, vec2((tx + 0.5 + p.x) / (uSpecTiles * uSpecSize),',
    '                               (ty + 0.5 + p.y) / (uSpecRows * uSpecSize))).rgb;',
    '}',
    'vec3 specSample(vec3 c) {',
    '  vec3 t;',
    '  if (uSpecExp == 1.0) {',
    '    /* EV=0 时 s2l/l2s 互为反函数，直接省掉每像素 6 次 pow */',
    '    t = c;',
    '  } else {',
    '    vec3 lin = vec3(s2l(c.r), s2l(c.g), s2l(c.b)) * uSpecExp;',
    '    lin = clamp(lin, 0.0, 1.0);',
    '    t = vec3(l2s(lin.r), l2s(lin.g), l2s(lin.b));',
    '  }',
    '  float S = uSpecSize;',
    '  vec2 p = t.rg * (S - 1.0);',
    '  float z = t.b * (S - 1.0);',
    '  float z0 = floor(z);',
    '  if (z0 > S - 2.0) z0 = S - 2.0;',
    '  vec3 a = specSlice(z0, p);',
    '  vec3 b = specSlice(z0 + 1.0, p);',
    '  return mix(a, b, z - z0);',
    '}',
    'void main() {',
    '  vec2 uv = vUv;',
    '  if (uMirror > 0.5) uv.x = 1.0 - uv.x;',
    '  vec2 suv = vec2(mix(uCrop.x, uCrop.z, uv.x), mix(uCrop.y, uCrop.w, uv.y));',
    '  vec3 c = texture2D(uVideo, suv).rgb;',
    '  gl_FragColor = vec4(clamp(specSample(c), 0.0, 1.0), 1.0);',
    '}'
  ].join('\n');

  function compileGlShader(g, type, src) {
    var s = g.createShader(type);
    g.shaderSource(s, src);
    g.compileShader(s);
    if (!g.getShaderParameter(s, g.COMPILE_STATUS)) {
      if (window.console) console.warn('SPOOLO shader:', g.getShaderInfoLog(s));
      g.deleteShader(s);
      return null;
    }
    return s;
  }

  function initWebGLPreview() {
    try {
      var g = el.preview.getContext('webgl', {
        alpha: false, antialias: false, depth: false, stencil: false,
        premultipliedAlpha: false, preserveDrawingBuffer: false, powerPreference: 'low-power'
      });
      if (!g) return false;
      /* 软件渲染下预览走 Canvas2D 兜底，避免多 WebGL 上下文互相拖垮 */
      try {
        var dbg = g.getExtension('WEBGL_debug_renderer_info');
        var renderer = String(dbg ? g.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : g.getParameter(g.RENDERER));
        if (/swiftshader|llvmpipe|lavapipe|softpipe|software/i.test(renderer)) return false;
      } catch (e) { /* 检测失败按硬件处理 */ }
      var vs = compileGlShader(g, g.VERTEX_SHADER, GL_VS);
      var fs = compileGlShader(g, g.FRAGMENT_SHADER, GL_FS);
      if (!vs || !fs) return false;
      var p = g.createProgram();
      g.attachShader(p, vs);
      g.attachShader(p, fs);
      g.linkProgram(p);
      if (!g.getProgramParameter(p, g.LINK_STATUS)) {
        if (window.console) console.warn('SPOOLO program:', g.getProgramInfoLog(p));
        return false;
      }
      g.deleteShader(vs);
      g.deleteShader(fs);
      g.useProgram(p);

      glBuf = g.createBuffer();
      g.bindBuffer(g.ARRAY_BUFFER, glBuf);
      g.bufferData(g.ARRAY_BUFFER, new Float32Array([
        -1, -1, 1, -1, -1, 1,
        -1, 1, 1, -1, 1, 1
      ]), g.STATIC_DRAW);
      var aPos = g.getAttribLocation(p, 'aPos');
      g.enableVertexAttribArray(aPos);
      g.vertexAttribPointer(aPos, 2, g.FLOAT, false, 0, 0);

      glVideoTex = g.createTexture();
      g.bindTexture(g.TEXTURE_2D, glVideoTex);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.LINEAR);
      g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, true);

      /* 光谱 3D LUT 的 2D 图集；线性过滤负责每层内的双线性，两层之间手动插值 */
      glSpecTex = g.createTexture();
      g.bindTexture(g.TEXTURE_2D, glSpecTex);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.LINEAR);
      g.texImage2D(g.TEXTURE_2D, 0, g.RGBA, 1, 1, 0, g.RGBA, g.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));

      glU = {
        video: g.getUniformLocation(p, 'uVideo'),
        spec: g.getUniformLocation(p, 'uSpec'),
        specExp: g.getUniformLocation(p, 'uSpecExp'),
        specSize: g.getUniformLocation(p, 'uSpecSize'),
        specTiles: g.getUniformLocation(p, 'uSpecTiles'),
        specRows: g.getUniformLocation(p, 'uSpecRows'),
        crop: g.getUniformLocation(p, 'uCrop'),
        mirror: g.getUniformLocation(p, 'uMirror')
      };
      g.uniform1i(glU.video, 0);
      g.uniform1i(glU.spec, 2);

      glMaxTex = g.getParameter(g.MAX_TEXTURE_SIZE) || 4096;
      gl = g;
      glProg = p;
      glReady = true;
      g.viewport(0, 0, el.preview.width || 1, el.preview.height || 1);
      return true;
    } catch (e) {
      return false;
    }
  }

  function fallback2DPreview() {
    var c = document.createElement('canvas');
    c.id = 'preview';
    c.setAttribute('aria-hidden', 'true');
    el.preview.parentNode.replaceChild(c, el.preview);
    el.preview = c;
    ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
  }

  if (!initWebGLPreview()) {
    fallback2DPreview();
  } else {
    /* GPU 上下文丢失时退回 Canvas2D，避免取景直接黑掉 */
    el.preview.addEventListener('webglcontextlost', function (e) {
      e.preventDefault();
      if (!glReady) return;
      glReady = false;
      fallback2DPreview();
      layoutPreview();
    }, false);
  }

  function uploadLut() {
    var spec = activeSpectralLut();
    if (!spec) return;
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, glSpecTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, spec.atlasW, spec.atlasH, 0,
      gl.RGBA, gl.UNSIGNED_BYTE, spec.atlas);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.uniform1f(glU.specSize, spec.size);
    gl.uniform1f(glU.specTiles, spec.tiles);
    gl.uniform1f(glU.specRows, spec.rows);
  }

  function layoutPreview() {
    var r = el.frameBox.getBoundingClientRect();
    if (!r.width || !r.height) return;
    var resized = false;

    if (glReady) {
      /* GPU 上屏：按设备像素全分辨率渲染，不再受像素预算限制 */
      var dpr = Math.min(window.devicePixelRatio || 1, 3);
      var w = Math.round(r.width * dpr);
      var h = Math.round(w * r.height / r.width);
      /* 桌面指针设备上限更高；清晰模式允许更高，省电模式主动收紧 */
      var maxPx = qualityGpuMax();
      if (w * h > maxPx) {
        var shrink = Math.sqrt(maxPx / (w * h));
        w = Math.round(w * shrink);
        h = Math.round(h * shrink);
      }
      pw = Math.max(160, w);
      ph = Math.max(100, h);
      if (el.preview.width !== pw || el.preview.height !== ph) {
        el.preview.width = pw;
        el.preview.height = ph;
        resized = true;
      }
      gl.viewport(0, 0, pw, ph);
    } else {
      /* 无 WebGL 时的 Canvas2D 兜底：继续按像素预算自适应 */
      var dpr2 = Math.min(window.devicePixelRatio || 1, 1.5);
      var target = state.previewPixels;
      var scale = Math.min(2, Math.sqrt(target / (r.width * r.height * dpr2 * dpr2)));
      pw = Math.max(160, Math.round(r.width * dpr2 * scale));
      ph = Math.max(100, Math.round(pw * r.height / r.width));
      if (el.preview.width !== pw || el.preview.height !== ph) {
        el.preview.width = pw;
        el.preview.height = ph;
        resized = true;
      }
    }

    state.dirty = true;
    /* 改画布尺寸会把画布清空：无论静态底片还是实时取景都立刻补画一张，
       否则 Canvas2D 兜底自适应尺寸时会出现 1～2 帧黑屏 */
    if (resized || state.source !== 'camera') drawPreview();
  }

  function activeSource() {
    if (state.source === 'camera') return el.video;
    if (state.source === 'file') return el.still;
    return null;
  }

  function sourceSize(src) {
    if (!src) return { w: 0, h: 0 };
    /* <video> 必须看 videoWidth/Height：流刚接入时它们为 0，
       不能回退到元素的 width/height 属性（默认 0 或 300），
       否则会拿空视频帧去 texSubImage2D，触发 GL_INVALID_VALUE。 */
    if (src.tagName === 'VIDEO') return { w: src.videoWidth || 0, h: src.videoHeight || 0 };
    return {
      w: src.naturalWidth || src.width || 0,
      h: src.naturalHeight || src.height || 0
    };
  }

  /* 3:2 取景裁切：所见即所得 */
  function coverRect(sw, sh, outRatio) {
    var ratio = outRatio || 1.5;
    var w = sw, h = sw / ratio;
    if (h > sh) { h = sh; w = sh * ratio; }
    return { x: (sw - w) / 2, y: (sh - h) / 2, w: w, h: h };
  }

  function drawPreview(now) {
    var src = activeSource();
    if (!src) return;
    var size = sourceSize(src);
    if (!size.w || !size.h) return;
    /* iOS 在系统弹窗/分享后可能静默丢 WebGL 上下文，事件不一定及时到；
       每帧确认一次，丢了就立刻退回 Canvas2D，画面不会永久冻住 */
    if (glReady && gl && gl.isContextLost && gl.isContextLost()) {
      glReady = false;
      fallback2DPreview();
      layoutPreview();
    }
    if (glReady) drawPreviewGL(src, size);
    else drawPreview2D(src, size);
  }

  function drawPreviewGL(src, size) {
    var spec = activeSpectralLut();
    if (!spec) return;
    var crop = coverRect(size.w, size.h, pw / ph);
    /* 源图超过 GPU 纹理上限（多为导入的大图）时，先按取景比例缩放到预览尺寸：
       直接 texImage2D 会静默失败并留下黑屏。普通摄像头源不进入这条路径。 */
    /* 高像素视频（尤其清晰模式 3840×2880）直接上传可能触发 GL_INVALID_VALUE
       或占满纹理内存；超过约 8M 像素就先预缩放到预览尺寸，避免取景黑屏。 */
    var useUpload = size.w > glMaxTex || size.h > glMaxTex || size.w * size.h > 8000000;
    var upload = src;
    var uploadW = size.w, uploadH = size.h;
    if (useUpload) {
      /* 预缩放画布本身也不能超过 MAX_TEXTURE_SIZE，否则部分 GPU 仍会黑屏。 */
      var uploadScale = Math.min(1, glMaxTex / pw, glMaxTex / ph);
      if (uploadScale < 1) {
        uploadW = Math.max(1, Math.round(pw * uploadScale));
        uploadH = Math.max(1, Math.round(ph * uploadScale));
      } else {
        uploadW = pw;
        uploadH = ph;
      }
      if (!uploadCanvas) uploadCanvas = document.createElement('canvas');
      if (uploadCanvas.width !== uploadW || uploadCanvas.height !== uploadH) {
        uploadCanvas.width = uploadW;
        uploadCanvas.height = uploadH;
      }
      var uctx = uploadCanvas.getContext('2d');
      if (!uctx) return;
      uctx.imageSmoothingQuality = 'high';
      uctx.drawImage(src, crop.x, crop.y, crop.w, crop.h, 0, 0, uploadW, uploadH);
      upload = uploadCanvas;
    }
    gl.useProgram(glProg);
    /* 光谱 LUT 不把 EV 烘进去（shader 在线性光上缩放），所以 key 不含 EV */
    if (spec.key !== lutKey) {
      uploadLut();
      lutKey = spec.key;
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, glVideoTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    /* 尺寸不变时复用纹理存储，避免每帧 texImage2D 重新分配 */
    if (videoTexW !== uploadW || videoTexH !== uploadH) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, uploadW, uploadH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      videoTexW = uploadW;
      videoTexH = uploadH;
    }
    try {
      if (videoTexW !== uploadW || videoTexH !== uploadH) {
        /* 首次 / 尺寸变化时用 texImage2D(源) 一次分配+上传；同尺寸再走 texSubImage2D
           复用存储。不能先 texImage2D(null) 再 texSubImage2D(video)：部分驱动
           （尤其软件 WebGL）会对 video 源的分步上传报 GL_INVALID_VALUE。 */
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, upload);
        videoTexW = uploadW;
        videoTexH = uploadH;
      } else {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, upload);
      }
    } catch (e) {
      return;
    }
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, glSpecTex);

    if (useUpload) {
      /* 预缩放画布已经按 crop 裁好，shader 直接取全幅 */
      gl.uniform4f(glU.crop, 0, 0, 1, 1);
    } else {
      gl.uniform4f(glU.crop,
        crop.x / size.w,
        1 - (crop.y + crop.h) / size.h,
        (crop.x + crop.w) / size.w,
        1 - crop.y / size.h);
    }
    gl.uniform1f(glU.mirror, state.mirror ? 1 : 0);
    gl.uniform1f(glU.specExp, Math.pow(2, state.ev / 3));
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  function drawPreview2D(src, size) {
    var crop = coverRect(size.w, size.h, pw / ph);
    /* 先清屏：透明 PNG/GIF 的透明区域不能残留上一张的像素 */
    ctx.clearRect(0, 0, pw, ph);
    ctx.save();
    if (state.mirror) { ctx.translate(pw, 0); ctx.scale(-1, 1); }
    ctx.drawImage(src, crop.x, crop.y, crop.w, crop.h, 0, 0, pw, ph);
    ctx.restore();

    var spec = activeSpectralLut();
    if (!spec) return;
    var d = ctx.getImageData(0, 0, pw, ph);
    S.render(d.data, pw, ph, currentFilm(), {
      ev: state.ev / 3, halation: false, grain: false, vignette: false, leak: false, seed: 11,
      spectralLut: spec
    });
    ctx.putImageData(d, 0, 0);
  }

  /* 非实时源（导入的底片）：换卷或调曝光时立即重冲，不等 rAF。
     手机在省电等场景会冻结 requestAnimationFrame，仅靠 loop 会显得「不实时」 */
  function refreshPreview() {
    state.dirty = true;
    if (state.source !== 'camera') drawPreview();
  }

  var lastFrame = 0, frameTimes = [], lastAdapt = 0, lastResumeTry = 0;
  function loop(now) {
    requestAnimationFrame(loop);
    if (!state.running) {
      /* visibilitychange 偶尔会漏掉一次；页面其实可见时把循环自己救回来 */
      if (document.hidden) return;
      state.running = true;
    }

    var liveSrc = state.source === 'camera';
    /* iOS 系统弹窗/确认框回来后 video 可能被暂停：低频补一次 play() */
    if (liveSrc && el.video.paused && now - lastResumeTry > 1500) {
      lastResumeTry = now;
      resumeVideo();
    }

    /* 冲印遮罩后的取景完全不可见：暂停上传摄像头帧和 LUT 绘制，
       把 CPU/GPU 带宽留给同分辨率的成片；关闭遮罩后下一帧立即恢复。 */
    if (processingInert) return;

    if (now - lastFrame < 1000 / 30) return;
    lastFrame = now;
    if (!liveSrc && !state.dirty) return;
    if (!liveSrc) state.dirty = false;

    var t0 = performance.now();
    drawPreview(now);
    var dt = performance.now() - t0;

    frameTimes.push(dt);
    if (frameTimes.length > 10) frameTimes.shift();
    if (!glReady && liveSrc && now - lastAdapt > 700 && frameTimes.length === 10) {
      lastAdapt = now;
      var avg = frameTimes.reduce(function (a, b) { return a + b; }, 0) / frameTimes.length;
      var range = qualityPreviewRange();
      if (avg > 22 && state.previewPixels > range.min) {
        state.previewPixels = Math.max(range.min, state.previewPixels - 18000);
        layoutPreview();
      } else if (avg < 9 && state.previewPixels < range.max) {
        state.previewPixels = Math.min(range.max, state.previewPixels + 18000);
        layoutPreview();
      }
      frameTimes.length = 0;
    }
  }

  /* ---------- 镜头 ---------- */
  var camStart = null;    /* 同一时刻只允许一次镜头启动请求（手势重试与「重试」按钮可能同时触发） */
  var camRetryOff = null; /* 已挂上的「碰一下页面就重试」监听；导入底片时立即摘掉 */

  function stopStream(stream) {
    if (!stream) return;
    var tracks = stream.getTracks ? stream.getTracks() : [];
    tracks.forEach(function (t) { t.stop(); });
  }

  function startCamera(facing) {
    if (camStart) return camStart;
    stopCamera();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      /* 手机浏览器只在安全上下文（HTTPS / localhost）放行镜头 */
      failCamera(window.isSecureContext ? '浏览器不支持镜头调用' : '手机只允许 HTTPS 调用镜头');
      return Promise.resolve(false);
    }
    var requestCamera = function (high) {
      return navigator.mediaDevices.getUserMedia({
        audio: false,
        /* 所有画质共用同一条高分辨流，切画质不再重启摄像头，避免焦段/视场变化。
           高分辨不可用时退回标准 4:3 流；设备实际返回的宽高比由 coverRect 居中裁切。 */
        video: {
          facingMode: { ideal: facing },
          aspectRatio: { ideal: high ? 16 / 9 : 4 / 3 },
          width: { ideal: high ? 3840 : 1920 },
          height: { ideal: high ? 2160 : 1440 }
        }
      });
    };
    camStart = Promise.resolve().then(function () {
      /* 同步抛错（非规范实现/老 WebView）也要进入 catch，不能让未捕获异常逃逸 */
      return requestCamera(true).catch(function () { return requestCamera(false); });
    }).then(function (stream) {
      /* 等到结果时用户已经导入了底片：这条流不能再顶掉他选好的画面 */
      if (state.sourceLock) {
        stopStream(stream);
        return false;
      }
      state.stream = stream;
      state.facing = facing;
      state.mirror = facing === 'user';
      state.source = 'camera';
      state.importHint = false;
      state.live = true;
      state.cameraLost = false;
      el.video.srcObject = stream;
      el.video.style.display = 'block';
      el.still.hidden = true;
      /* 切回镜头后释放导入图的 blob URL，避免长期占内存 */
      el.still.onload = el.still.onerror = null;
      if (state.sourceUrl) {
        try { URL.revokeObjectURL(state.sourceUrl); } catch (e) { /* 忽略 */ }
        state.sourceUrl = null;
      }
      el.still.removeAttribute('src');
      setPressed('flip', state.facing === 'user');
      bindTrackEnded(stream);
      hideNotice();
      layoutPreview();
      startVideo();
      /* 拿到流就是连上了。画面出得慢不能反过来判定成「未连接」 */
      return true;
    }).catch(function (err) {
      var why = err && err.name === 'NotAllowedError' ? '镜头权限被拒绝'
        : err && err.name === 'NotFoundError' ? '没有找到摄像头'
        : err && err.name === 'NotReadableError' ? '镜头被其他应用占用'
        : '无法访问镜头';
      if (!state.sourceLock) failCamera(why);
      return false;
    }).then(function (v) { camStart = null; return v; },
            function (e) { camStart = null; throw e; });
    return camStart;
  }

  /* 轨道被系统掐断（切走、权限回收、硬件异常）时给明确提示 */
  var trackEnded = null;
  function bindTrackEnded(stream) {
    unbindTrackEnded();
    trackEnded = function () {
      trackEnded = null;
      if (state.source !== 'camera') return;
      state.stream = null;
      state.live = false;
      state.source = 'none';
      state.cameraLost = true;
      el.video.srcObject = null;
      showNotice('镜头连接已断开 · 点「重试」重新连接', 'empty');
    };
    var tracks = stream.getVideoTracks ? stream.getVideoTracks() : [];
    tracks.forEach(function (t) { t.addEventListener('ended', trackEnded); });
  }
  function unbindTrackEnded() {
    if (!trackEnded) return;
    if (state.stream && state.stream.getVideoTracks) {
      state.stream.getVideoTracks().forEach(function (t) {
        t.removeEventListener('ended', trackEnded);
      });
    }
    trackEnded = null;
  }

  /* 连上镜头后画面可能还要缓一会儿（iPhone 上尤其明显）。出画了就把提示收干净；
     迟迟不出画只给一句准确的说明，不再反过来报「未连接」——那正是误报的来源 */
  var videoTimer = null, videoReady = null;
  function startVideo() {
    var v = el.video;
    clearTimeout(videoTimer);
    if (videoReady) {
      v.removeEventListener('loadedmetadata', videoReady);
      v.removeEventListener('playing', videoReady);
      videoReady = null;
    }
    resumeVideo();

    var painted = function () {
      if (state.source !== 'camera') return true;
      if (v.videoWidth > 0) { clearTimeout(videoTimer); hideNotice(); return true; }
      return false;
    };
    var onReady = function () {
      if (!painted()) return;
      v.removeEventListener('loadedmetadata', onReady);
      v.removeEventListener('playing', onReady);
      if (videoReady === onReady) videoReady = null;
    };
    videoReady = onReady;
    v.addEventListener('loadedmetadata', onReady);
    v.addEventListener('playing', onReady);
    videoTimer = setTimeout(function () {
      if (painted()) return;
      showNotice('镜头已连接，画面还在缓冲…一直黑屏就点「重试」或切一下前后摄', 'info');
    }, 6000);
  }

  /* 切后台/来电后视频可能被系统暂停：回前台再播一次，不重复挂提示定时器 */
  function resumeVideo() {
    if (state.source !== 'camera' || !state.stream) return;
    var v = el.video;
    try {
      var p = v.play();
      if (p && p.catch) p.catch(function () { /* 自动播放被拦下也无妨 */ });
    } catch (e) { /* 个别内核对 play() 同步抛错，忽略 */ }
  }

  /* iOS 在 confirm / 分享 / 抽屉遮挡后可能暂停 video，甚至不派发 ended。
     这里做一次健康检查：暂停就 play，轨道真的断了就重连镜头。 */
  function ensureCameraLive() {
    if (state.source !== 'camera') {
      /* 系统掐断轨道后 iOS 不一定自动恢复：关闭影集/切回前台时补一次重连；
         只自动试一次，失败交给取景窗里的「重试」按钮 */
      if (state.cameraLost && !state.sourceLock) {
        state.cameraLost = false;
        startCamera(state.facing);
      }
      return;
    }
    var track = state.stream && state.stream.getVideoTracks ? state.stream.getVideoTracks()[0] : null;
    if (!track || track.readyState === 'ended') {
      startCamera(state.facing);
      return;
    }
    /* 少数 iOS 版本从系统弹窗回来会把 srcObject 清掉，重新挂上再播放 */
    if (el.video.srcObject !== state.stream) {
      el.video.srcObject = state.stream;
      el.video.style.display = 'block';
    }
    if (el.video.paused) resumeVideo();
  }

  /* 从影集/灯箱/系统弹窗回到相机时，把预览循环、画布尺寸和视频一起唤醒 */
  function wakePreview() {
    state.running = !document.hidden;
    state.dirty = true;
    layoutPreview();
    ensureCameraLive();
    refreshPreview();
  }

  /* 手机浏览器（尤其 iOS Safari）要求摄像头调用发生在「用户手势」里，页面加载时的自动启动
     会被静默拒绝。各家的错误名还不统一（NotAllowedError / NotFoundError / SecurityError 都见
     过），所以任何失败都保留监听：用户一碰页面就立刻重试，最多补试 3 次；一旦连上镜头、或
     用户自己导入了底片，就摘掉监听——绝不顶掉他已经选好的画面 */
  function armCameraRetry() {
    disarmCameraRetry();
    var left = 3;
    var detach = function () {
      document.removeEventListener('pointerdown', onGesture);
      document.removeEventListener('keydown', onGesture);
      if (camRetryOff === detach) camRetryOff = null;
    };
    var onGesture = function () {
      if (state.source === 'camera' || state.source === 'file' || state.sourceLock) { detach(); return; }
      if (state.busy) return;
      if (left-- <= 0) { detach(); return; }
      /* 用户主动点空白重试，导入错误提示让位给相机错误 */
      state.importHint = false;
      startCamera(state.facing).then(function (ok) { if (ok) detach(); });
    };
    camRetryOff = detach;
    document.addEventListener('pointerdown', onGesture);
    /* 不绑定 keydown：键盘 Tab/回车导航不应意外触发镜头重试或权限弹窗；
       键盘用户用取景窗上的「重试」按钮。 */
  }

  function disarmCameraRetry() {
    if (camRetryOff) camRetryOff();
  }

  function stopCamera() {
    clearTimeout(videoTimer);
    if (videoReady) {
      el.video.removeEventListener('loadedmetadata', videoReady);
      el.video.removeEventListener('playing', videoReady);
      videoReady = null;
    }
    if (state.stream) {
      unbindTrackEnded();
      stopStream(state.stream);
      state.stream = null;
      if (state.source === 'camera') state.source = 'none';
    }
    state.live = false;
  }

  /* 镜头打不开时：取景窗上写明原因，并给出「重试 / 导入底片」两个出口。
     已经在冲洗导入的底片时不打扰 */
  function failCamera(why) {
    /* 刚给出导入错误提示时，晚到的相机失败不要把它覆盖掉 */
    if (!state.importHint && !activeSource()) showNotice(why, 'empty');
  }

  /* 解码失败时给出可操作的提示，而不是只说“读不出来” */
  function importHint(file) {
    var name = (file && file.name || '').toLowerCase();
    var type = (file && file.type || '').toLowerCase();
    if (/heic|heif/.test(type) || /\.(heic|heif)$/.test(name)) {
      return 'HEIC/HEIF 照片在当前浏览器无法解码。请在相册里导出为 JPEG（iPhone 可在分享时选「兼容性最佳」，' +
        '或设置 → 相机 → 格式 → 兼容性最佳），也可以重试镜头。';
    }
    if (/tiff?/.test(type) || /\.(tif|tiff)$/.test(name)) {
      return '浏览器不支持 TIFF。请先导出为 JPEG 或 PNG，也可以重试镜头。';
    }
    if (/avif/.test(type) || /\.avif$/.test(name)) {
      return '当前浏览器可能不支持 AVIF。请导出为 JPEG 或 PNG 后重试，也可以重试镜头。';
    }
    if (/(raw|dng|cr2|cr3|nef|arw|raf|orf|rw2)/.test(type) || /\.(raw|dng|cr2|cr3|nef|arw|raf|orf|rw2)$/.test(name)) {
      return '浏览器不支持相机 RAW。请先在相机或修图软件里导出 JPEG，也可以重试镜头。';
    }
    if (/jxl/.test(type) || /\.jxl$/.test(name)) {
      return '当前浏览器不支持 JPEG XL。请导出为 JPEG 或 PNG，也可以重试镜头。';
    }
    var sizeText = '大小未知';
    if (file && file.size) {
      sizeText = file.size < 1048576
        ? Math.max(1, Math.round(file.size / 1024)) + ' KB'
        : (file.size / 1048576).toFixed(1) + ' MB';
    }
    return '底片读取失败（' + (type || '未知格式') + ' · ' + sizeText + '）。请换一张 JPEG 或 PNG；' +
      '如果照片在云端，请先下载到本机，也可以重试镜头。';
  }

  /* 把一张图片装进取景窗当底片用（画面始终由画布输出）。
     一旦导入就锁住图源并摘掉镜头重试，晚到的 getUserMedia 结果会被丢弃。
     优先用 blob URL：大图不必先转成几十 MB 的 base64，手机上更不容易失败。 */
  function loadSource(src, file) {
    disarmCameraRetry();
    state.sourceLock = true;
    state.cameraLost = false;
    stopCamera();
    state.mirror = false;
    el.video.style.display = 'none';
    el.still.hidden = true;
    if (state.sourceUrl && state.sourceUrl !== src) {
      try { URL.revokeObjectURL(state.sourceUrl); } catch (e) { /* 忽略 */ }
    }
    state.sourceUrl = src.indexOf('blob:') === 0 ? src : null;
    state.importHint = false;
    showNotice('正在读取…', 'info');
    el.still.onload = function () {
      /* 用户自己已经切回镜头时，不要用图片顶掉镜头画面 */
      if (state.source === 'camera') return;
      /* 超高分辨率解码会占用数百 MB 内存；提示缩小后导入并立即释放 */
      var px = (el.still.naturalWidth || 0) * (el.still.naturalHeight || 0);
      if (px > 60 * 1000 * 1000) {
        try { URL.revokeObjectURL(src); } catch (e) { /* 忽略 */ }
        if (state.sourceUrl === src) state.sourceUrl = null;
        el.still.removeAttribute('src');
        state.source = 'none';
        state.sourceLock = false;
        state.importHint = true;
        showNotice('这张图片分辨率过高，请缩小到 6000 万像素以内再导入', 'empty');
        toast('图片分辨率过高 · 请缩小后再导入');
        return;
      }
      state.source = 'file';
      state.importHint = false;
      state.dirty = true;
      hideNotice();
      layoutPreview();
    };
    el.still.onerror = function () {
      if (state.sourceUrl === src) {
        try { URL.revokeObjectURL(src); } catch (e) { /* 忽略 */ }
        state.sourceUrl = null;
      }
      state.source = 'none';
      state.sourceLock = false;
      state.importHint = true;
      showNotice(importHint(file), 'empty');
      toast('这张底片读不出来 · 请换 JPEG 或 PNG');
    };
    el.still.src = src;
  }

  function showNotice(text, kind) {
    state.noticeText = text;
    el.noticeText.textContent = t(text);
    el.notice.dataset.kind = kind || 'info';
    el.notice.hidden = false;
  }
  function hideNotice() {
    el.notice.hidden = true;
    state.noticeText = '';
    delete el.notice.dataset.kind;
  }

  /* ======================================================================
     影调取景器变量（暗角 / 漏光）
     颗粒不参与取景：只在成片冲印时由像素管线加入
     ====================================================================== */
  function applyFilmVars(f) {
    var st = el.frameBox.style;
    st.setProperty('--vig', (f.vignette || 0).toFixed(2));
    st.setProperty('--leak', (f.leak || 0).toFixed(2));
  }

  /* ======================================================================
     胶卷切换
     ====================================================================== */
  function paintCurrentFilm() {
    var f = currentFilm();
    var n = S.Spektra ? S.Spektra.films().length : 0;
    var i = spectralFilmIndex(state.spectralFilmId);
    if (n < 1) n = 1;

    el.canCode.textContent = f.code;
    el.canName.textContent = t(!f.process && state.spectralError ? '光谱数据未就绪' : f.name);
    if (f.process) {
      el.canMeta.textContent = f.process + ' · ' + t(f.positive ? '直接扫描' : spectralPaperShort(state.spectralPaperId));
      el.canMeta.title = f.process + ' · ISO ' + f.iso + ' · ' +
        t(f.positive ? '反转片直接扫描，不经过相纸' : spectralPaperName(state.spectralPaperId));
    } else {
      el.canMeta.textContent = t(state.spectralError || '光谱数据载入中');
      el.canMeta.title = t(state.spectralError || '');
    }
    el.canSwatch.style.setProperty('--tone', f.tone);
    el.roCode.textContent = f.code;
    el.roIso.textContent = f.iso || '—';
    el.rollKnob.setAttribute('aria-valuenow', i + 1);
    el.rollKnob.setAttribute('aria-valuemax', n);
    el.rollKnob.setAttribute('aria-valuetext', f.code + ' ' + t(f.name));
    el.rollKnob.style.setProperty('--rot', (i * 360 / n) + 'deg');
    applyFilmVars(f);
    updateEdgeCode();

    var gm = f.grain ? Math.max(1, Math.min(5, Math.round((f.grain.amount / 0.13) * 4) + 1)) : 0;
    var hm = f.halation ? Math.max(1, Math.min(5, Math.round((f.halation.amount / 0.44) * 4) + 1)) : 0;
    el.canBars.innerHTML = meter('颗粒', gm) + meter('光晕', hm);
  }

  function setFilm(index, opts) {
    if (!S.Spektra) return;
    var list = S.Spektra.films();
    var n = list.length;
    if (!n) return;
    var i = ((index % n) + n) % n;
    var id = list[i].id;
    var prev = state.spectralPendingFilm || state.spectralFilmId;
    var changed = id !== prev;
    if (!changed && activeSpectral()) return;

    prefs.spectralFilm = id;
    savePrefs();
    queueSpectralBake(id, state.spectralPendingPaper || state.spectralPaperId || prefs.spectralPaper);
    updateFilmListActive();

    if (changed && !(opts && opts.silent)) {
      el.canister.classList.remove('swapping');
      void el.canister.offsetWidth;
      el.canister.classList.add('swapping');
      if (state.live || state.source !== 'none') Sound.play('tick');
    }
  }

  function meter(label, v) {
    return '<span class="meter"><b>' + t(label) + '</b><i style="--v:' + v + '"></i></span>';
  }

  function renderFilmList() {
    if (!S.Spektra) {
      el.filmList.innerHTML = '<li class="panel-note">' + t('正在载入光谱胶卷…') + '</li>';
      $('#filmCount').textContent = '0';
      return;
    }
    var list = S.Spektra.films();
    var activeId = state.spectralPendingFilm || state.spectralFilmId;
    var html = '';
    list.forEach(function (f, i) {
      var e = S.Spektra.effectsFor(f.id);
      if (!e) return;
      var on = f.id === activeId;
      var gm = Math.max(1, Math.min(5, Math.round((e.grain.amount / 0.13) * 4) + 1));
      var hm = e.halation ? Math.max(1, Math.min(5, Math.round((e.halation.amount / 0.44) * 4) + 1)) : 1;
      var typeLabel = f.type === 'positive' ? '反转片' : '负片';
      var speedLabel = f.iso >= 800 ? '高感乳剂' : f.iso <= 100 ? '细粒乳剂' : '中速乳剂';
      var chainLabel = f.type === 'positive' ? '光谱显影 + 直接扫描' : '光谱显影 + 相纸扩印';
      var note = t(typeLabel) + ' · ' + t(speedLabel) + ' · ' + t(chainLabel);
      html +=
        '<li class="film-card' + (on ? ' is-active' : '') + '" data-index="' + i + '">' +
        '<button class="film-load" type="button" aria-pressed="' + on + '">' +
        '<span class="fc-swatch" style="--tone:' + e.tone + '"></span>' +
        '<span class="fc-head"><span class="fc-code">' + e.code + '</span><span class="fc-badge">' + t('使用中') + '</span></span>' +
        '<span class="fc-name">' + e.name + '</span>' +
        '<span class="fc-en">' + (e.en ? e.en + ' · ' : '') + e.process + ' · ISO ' + e.iso + '</span>' +
        '<span class="fc-bars" aria-hidden="true">' + meter('颗粒', gm) + meter('光晕', hm) + '</span>' +
        '<span class="fc-note">' + note + '</span>' +
        '</button></li>';
    });
    replaceCardsHtml(el.filmList, html);
    el.filmList.classList.remove('is-dim');
    $('#filmCount').textContent = list.length;
    el.rollKnob.setAttribute('aria-valuemax', Math.max(1, list.length));
  }

  /* 转动旋钮时每档只切高亮，避免 20 张卡片反复 innerHTML 重建 */
  function updateFilmListActive() {
    if (!el.filmList || !S.Spektra) return;
    var list = S.Spektra.films();
    var activeId = state.spectralPendingFilm || state.spectralFilmId;
    var idx = -1;
    for (var i = 0; i < list.length; i++) if (list[i].id === activeId) { idx = i; break; }
    $$('.film-card', el.filmList).forEach(function (li) {
      var on = Number(li.dataset.index) === idx;
      li.classList.toggle('is-active', on);
      var b = li.querySelector('.film-load');
      if (b) b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  /* ======================================================================
     快门
     ====================================================================== */
  var countdownTimer = null;

  function shoot() {
    if (state.busy) return;
    if (!activeSpectral()) { toast(state.spectralError || '光谱数据还在载入，请稍等'); return; }
    if (state.rewinding) { toast('正在回卷，等新卷上好再拍'); return; }
    if (!activeSource()) {
      toast('还没有画面：先允许镜头，或导入一张底片');
      return;
    }
    if (prefs.timer > 0) runCountdown(prefs.timer, captureShot);
    else captureShot();
  }

  /* 回卷、打开灯箱等用户操作会取消还没触发的定时拍摄 */
  function cancelCountdown() {
    if (countdownTimer === null) return false;
    clearInterval(countdownTimer);
    countdownTimer = null;
    el.countdown.hidden = true;
    state.busy = false;
    el.shutter.disabled = state.rewinding;
    return true;
  }

  function runCountdown(sec, done) {
    cancelCountdown();
    state.busy = true;
    el.shutter.disabled = true;
    var n = sec;
    el.countdown.hidden = false;
    el.countdown.textContent = n;
    Sound.play('tick');
    countdownTimer = setInterval(function () {
      n--;
      if (n <= 0) {
        cancelCountdown();
        done();
      } else {
        el.countdown.textContent = n;
        Sound.play('tick');
      }
    }, 1000);
  }

  function fireShutter() {
    el.frameBox.classList.remove('firing');
    void el.frameBox.offsetWidth;
    el.frameBox.classList.add('firing');
    Sound.play('shutter');
    setTimeout(function () { el.frameBox.classList.remove('firing'); }, 320);
  }

  var flashTimer = null;
  function fireFlash() {
    clearTimeout(flashTimer);
    el.flashFx.classList.remove('firing');
    void el.flashFx.offsetWidth;
    el.flashFx.classList.add('firing');
    /* 和 CSS 的 720ms 动画对齐：让屏幕白屏持续足够久，给摄像头 AE 反应时间 */
    flashTimer = setTimeout(function () { el.flashFx.classList.remove('firing'); }, 760);
  }

  /* 自动闪光/闪光补救共用的小样本亮度计，不依赖预览上下文 */
  var lumaCanvas = document.createElement('canvas');
  lumaCanvas.width = 48;
  lumaCanvas.height = 36;
  var flashHintShown = false;
  function sampleLuma(src, centerOnly) {
    if (!src) return 0.5;
    try {
      var lc = lumaCanvas.getContext('2d', { willReadFrequently: true });
      var sw = src.videoWidth || src.naturalWidth || src.width || 0;
      var sh = src.videoHeight || src.naturalHeight || src.height || 0;
      if (centerOnly && sw && sh) {
        /* 闪光补救只看画面中心，避免“暗背景 + 亮主体”被整体拉爆 */
        lc.drawImage(src, sw * 0.25, sh * 0.25, sw * 0.5, sh * 0.5, 0, 0, 48, 36);
      } else {
        lc.drawImage(src, 0, 0, 48, 36);
      }
      var d = lc.getImageData(0, 0, 48, 36).data;
      var sum = 0, n = 0;
      for (var i = 0; i < d.length; i += 4) {
        sum += d[i] * 0.2126 + d[i + 1] * 0.7152 + d[i + 2] * 0.0722;
        n++;
      }
      return n ? sum / n / 255 : 0.5;
    } catch (e) {
      return 0.5;
    }
  }
  function sceneLuma() { return sampleLuma(activeSource()); }

  function flashShouldFire() {
    if (prefs.flash === 2) return true;
    if (prefs.flash !== 1) return false;
    return sceneLuma() < 0.42;
  }

  /* 只有部分浏览器（多为 Android Chrome）开放 torch；iOS Safari 不支持 */
  function torchTrack() {
    if (!state.stream) return null;
    var tracks = state.stream.getVideoTracks ? state.stream.getVideoTracks() : [];
    var track = tracks && tracks[0];
    if (!track || !track.getCapabilities) return null;
    try {
      var caps = track.getCapabilities();
      return caps && caps.torch ? track : null;
    } catch (e) {
      return null;
    }
  }

  function setTorch(track, on) {
    if (!track || !track.applyConstraints) return Promise.resolve(false);
    return track.applyConstraints({ advanced: [{ torch: !!on }] })
      .then(function () { return true; })
      .catch(function () { return false; });
  }

  /* 两个标签页同时按快门时，各自内存里的 prefs 可能都是同一格。
     用 Web Locks 把「读编号→抓帧→写编号」串行化；拿锁后再从 localStorage
     同步 roll/frame，第二页自然会拿到下一格。 */
  var captureLockName = 'spoolo-capture';

  function syncFrameFromStorage() {
    try {
      var raw = localStorage.getItem(PREFS_KEY);
      if (!raw) return;
      var p = JSON.parse(raw);
      var roll = clampInt(p.roll, 1, 9999, prefs.roll);
      var frame = clampInt(p.frame, 1, FRAMES_PER_ROLL, prefs.frame);
      if (roll > prefs.roll || (roll === prefs.roll && frame > prefs.frame)) {
        prefs.roll = roll;
        prefs.frame = frame;
        updateCounter();
      }
    } catch (e) { /* 另一个标签可能正在写，读失败就保持本页状态 */ }
  }

  function releaseCaptureLock(release) {
    if (!release) return;
    var fn = release;
    release = null;
    try { fn(); } catch (e) { /* 锁已释放 */ }
  }

  function captureShot() {
    if (state.busy) return;
    if (state.rewinding) { toast('正在回卷，等新卷上好再拍'); return; }
    state.busy = true;

    var start = function (release) {
      try { runCapture(release); }
      catch (e) {
        releaseCaptureLock(release);
        state.busy = false;
        toast('这一帧没能拍下来，请重试');
      }
    };

    if (navigator.locks && navigator.locks.request) {
      navigator.locks.request(captureLockName, function () {
        syncFrameFromStorage();
        return new Promise(function (release) { start(release); });
      }).catch(function () {
        state.busy = false;
        toast('这一帧没能拍下来，请重试');
      });
    } else {
      syncFrameFromStorage();
      start(null);
    }
  }

  function runCapture(release) {
    /* 等锁期间用户可能已经回卷/打开灯箱/换图源，拿锁后重新确认 */
    if (!state.busy) { releaseCaptureLock(release); return; }
    if (state.rewinding) {
      releaseCaptureLock(release);
      state.busy = false;
      toast('正在回卷，等新卷上好再拍');
      return;
    }
    if (el.lightbox.open) {
      releaseCaptureLock(release);
      state.busy = false;
      return;
    }
    if (!activeSource()) {
      releaseCaptureLock(release);
      state.busy = false;
      toast('还没有画面：先允许镜头，或导入一张底片');
      return;
    }
    if (!activeSpectral()) {
      releaseCaptureLock(release);
      state.busy = false;
      toast('光谱数据还在载入，请稍等');
      return;
    }

    /* 快门按下的一刻就把这一格定下来：之后的冲印动画、换卷、日期开关
       都不能再改写它的卷号 / 张号 / 乳剂 / EV / 日期打印 */
    var capture = {
      film: currentFilm(),
      roll: prefs.roll,
      frameNo: prefs.frame,
      date: prefs.date,
      ev: state.ev / 3,
      spectralLut: activeSpectralLut(),
      spectralFilm: state.spectralFilmId,
      spectralPaper: state.spectralPaperId
    };
    var flash = flashShouldFire();

    if (!flash) { takeShot(capture, '', null, release); return; }

    var track = torchTrack();
    if (track) {
      setTorch(track, true).then(function (ok) {
        if (ok) {
          /* 给 LED 和摄像头 AE 更多时间适应 */
          setTimeout(function () { takeShot(capture, 'torch', track, release); }, 200);
        } else {
          fireFlash();
          setTimeout(function () { takeShot(capture, 'screen', null, release); }, 160);
        }
      });
      return;
    }

    /* 没有硬件 torch：整屏闪白补光；保持更久，让摄像头 AE 有时间适应 */
    fireFlash();
    setTimeout(function () { takeShot(capture, 'screen', null, release); }, 160);
  }

  function takeShot(capture, flashKind, torch, release) {
    var film = capture.film;
    var best = null, bestLuma = -1, tries = 0;

    fireShutter();

    function finish() {
      if (torch) setTorch(torch, false);
      if (!best) {
        releaseCaptureLock(release);
        state.busy = false;
        toast('这一帧没能拍下来，请重试');
        return;
      }

      /* 画面已经抓到手，立刻落盘编号：即使随后刷新 / 关页，下一次也不会
         重复使用同一个 ROLL / # 号；若期间用户已经回卷，则只记录旧卷，不动新卷 */
      advanceFrame(capture);
      announce(t('已拍摄第 ' + pad2(capture.frameNo) + ' 张，正在冲印'));
      /* 编号已经写进 localStorage，可以让下一个标签页/下一次快门拿锁了 */
      releaseCaptureLock(release);

      var seed = (Math.random() * 100000) | 0;
      /* 硬件 LED 已经补过光，成片里只留一点暖调；屏幕补光保留完整模拟 */
      var flashAmt = flashKind === 'torch' ? 0.35 : flashKind === 'screen' ? 1 : 0;
      /* 闪光后仍然很暗：按平均亮度补回曝光，避免整张死黑。
         这是软件补救，不能替代真正的补光；后摄屏幕补光无法照亮前方。 */
      var rescueEv = 0;
      if (flashKind && bestLuma < 0.12) {
        rescueEv = Math.min(4, Math.max(0, Math.log2(0.18 / Math.max(bestLuma, 0.01))));
      }
      var hint = flashKind === 'screen' && state.source === 'camera' &&
        state.facing === 'environment' && bestLuma < 0.12 && !flashHintShown;
      if (hint) flashHintShown = true;

      openProcessing(film, function () {
        var developed = null;
        return develop(best.canvas, best.W, best.H, film, {
          ev: capture.ev + rescueEv, lens: true, halation: true, bloom: true, grain: prefs.grain, vignette: true, leak: true,
          seed: seed, dateStamp: capture.date, flash: flashAmt, spectralLut: capture.spectralLut
        }).then(function (out) {
          developed = out;
          /* 完整图与同源缩略图只读同一画布，可并行编码；不改变颗粒图案或 JPEG 质量。 */
          return Promise.all([
            toBlob(developed.canvas, 0.92),
            scaledThumb(developed.canvas).catch(function () { return null; })
          ]);
        }).then(function (encoded) {
          var blob = encoded[0], thumb = encoded[1];
          if (!blob) throw new Error('jpeg-encode-failed');
          var frame = {
            id: String(Date.now()) + '-' + Math.random().toString(36).slice(2, 6),
            roll: capture.roll,
            frameNo: capture.frameNo,
            code: film.code,
            name: film.name,
            en: film.en,
            iso: film.iso,
            ev: capture.ev,
            spectral: 1,
            spectralFilm: capture.spectralFilm || '',
            spectralPaper: capture.spectralPaper || '',
            spectralFilmName: film.name,
            spectralPaperName: film.positive ? '直接扫描' : spectralPaperName(capture.spectralPaper),
            flash: flashKind ? 1 : 0,
            flashKind: flashKind,
            w: developed.W,
            h: developed.H,
            date: capture.date,
            ts: Date.now(),
            blob: blob,
            thumb: thumb || blob,
            /* 记录缩略图实际宽度；旧底片没有这个字段，打开影集时会按需重建 */
            thumbW: thumb ? Math.min(THUMB_W, developed.W) : developed.W
          };
          return Store.add(frame).then(function () {
            frame.persisted = Store.lastAddPersisted !== false;
            return frame;
          });
        });
      }).then(function (frame) {
        state.busy = false;
        if (!frame) return;
        if (frame.persisted === false) toast('存储不可用 · 这张只在本次会话');
        if (hint) toast('后摄无法用屏幕补光 · 夜拍请靠近光源或用前摄');
        if (!state.shots.some(function (r) { return r.id === frame.id; })) state.shots.unshift(frame);
        paintAlbum(state.shots);
        refreshAlbum();
        /* 软件 WebGL 下预览可能因上一张冲印降过像素预算；成片完成后恢复到
           当前画质的起始预算，避免拍完后取景持续变软。 */
        applyQuality();
      }).catch(function () {
        state.busy = false;
        toast('冲印失败，请再试一次');
      });
    }

    function grab() {
      var shot;
      try {
        shot = grabFrame();
      } catch (e) {
        finish();
        return;
      }
      var lum = sampleLuma(shot.canvas, true);
      if (!best || lum > bestLuma) {
        best = shot;
        bestLuma = lum;
      }
      /* 闪光已亮但画面仍然暗：再取一帧更晚的（AE 可能还在调整） */
      if (flashKind && bestLuma < 0.12 && tries < 1) {
        tries++;
        setTimeout(grab, 300);
        return;
      }
      finish();
    }

    grab();
  }

  /* 从当前源裁出与取景窗同比例的一帧 */
  function grabFrame() {
    var src = activeSource();
    var size = sourceSize(src);
    /* 以取景框声明的 CSS 长宽比为准：预览画布和首屏 rect 都可能在布局稳定前
       被量过一次，不能再拿它们当作构图比例，否则成片会被裁成错误的长宽。
       竖屏是 3:4，横屏 / 桌面是 3:2，这正是用户看到的取景框。 */
    var ratio = 0;
    try {
      var ar = getComputedStyle(el.frameBox).aspectRatio || '';
      var parts = ar.split('/');
      if (parts.length === 2) {
        var aw = parseFloat(parts[0]), ah = parseFloat(parts[1]);
        if (aw > 0 && ah > 0) ratio = aw / ah;
      }
    } catch (e) { ratio = 0; }
    if (!ratio) {
      var fr = el.frameBox.getBoundingClientRect();
      ratio = fr.width > 0 && fr.height > 0 ? fr.width / fr.height : pw / ph;
    }
    var crop = coverRect(size.w, size.h, ratio);
    var W, H, outMax = qualityOutputMax();
    if (ratio >= 1) {
      W = Math.min(outMax, Math.round(crop.w));
      H = Math.max(1, Math.round(W / ratio));
    } else {
      H = Math.min(outMax, Math.round(crop.h));
      W = Math.max(1, Math.round(H * ratio));
    }
    var c = document.createElement('canvas');
    c.width = W; c.height = H;
    var cc = c.getContext('2d');
    cc.imageSmoothingQuality = 'high';
    if (state.mirror) { cc.translate(W, 0); cc.scale(-1, 1); }
    cc.drawImage(src, crop.x, crop.y, crop.w, crop.h, 0, 0, W, H);
    return { canvas: c, W: W, H: H, ctx: cc };
  }

  function develop(canvas, W, H, film, opts) {
    var cc = canvas.getContext('2d');
    var gpuOk = false;
    var gpu = getGpuDevelop();
    if (gpu) {
      try { gpuOk = gpu.render(canvas, W, H, film, opts); } catch (e) { gpuOk = false; }
      /* 离屏上下文可能在拍几张后被系统回收；重建一次，避免后续全部退化成
         较慢的 CPU 兜底。重建成功后再拍才允许下一次重试。 */
      if (!gpuOk && !gpuDevelopRetry) {
        gpuDevelopRetry = true;
        gpu = rebuildGpuDevelop();
        if (gpu) {
          try { gpuOk = gpu.render(canvas, W, H, film, opts); } catch (e) { gpuOk = false; }
        }
      }
    }
    if (gpuOk) {
      gpuDevelopRetry = false;
      cc.drawImage(gpu.canvas, 0, 0, W, H);
      if (opts && opts.dateStamp) stampDate(cc, W, H);
      return Promise.resolve({ canvas: canvas, W: W, H: H });
    }

    /* CPU 兜底降采样：GPU 路径不受影响；成片、缩略图、尺寸元数据一起用
       降采样后的画布，避免出现“文件是 1280、元数据写 1920”的错位。 */
    var outW = W, outH = H, renderCanvas = canvas;
    var scale = Math.min(1, cpuMaxLongEdge() / Math.max(W, H));
    if (scale < 1) {
      outW = Math.max(1, Math.round(W * scale));
      outH = Math.max(1, Math.round(H * scale));
      renderCanvas = document.createElement('canvas');
      renderCanvas.width = outW;
      renderCanvas.height = outH;
      var rctx = renderCanvas.getContext('2d');
      rctx.imageSmoothingQuality = 'high';
      rctx.drawImage(canvas, 0, 0, outW, outH);
    }
    var rc = renderCanvas.getContext('2d');
    var d = rc.getImageData(0, 0, outW, outH);
    return renderCpu(d.data, outW, outH, film, opts).then(function (out) {
      rc.putImageData(new ImageData(new Uint8ClampedArray(out), outW, outH), 0, 0);
      if (opts && opts.dateStamp) stampDate(rc, outW, outH);
      return { canvas: renderCanvas, W: outW, H: outH };
    });
  }

  /* 日期打印：老式小型机的橙红 LED 印记 */
  function stampDate(cc, W, H) {
    var d = new Date();
    var txt = String(d.getFullYear()).slice(2) + ' ' + pad2(d.getMonth() + 1) + ' ' + pad2(d.getDate());
    var size = Math.max(14, Math.round(W * 0.03));
    cc.save();
    cc.font = '600 ' + size + 'px "IBM Plex Mono", Consolas, monospace';
    cc.textAlign = 'right';
    cc.textBaseline = 'alphabetic';
    cc.shadowColor = 'rgba(255,140,30,.95)';
    cc.shadowBlur = size * 0.8;
    cc.fillStyle = 'rgba(255,158,52,.95)';
    cc.fillText(txt, W - size * 0.8, H - size * 0.7);
    cc.restore();
  }

  function toBlob(canvas, q) {
    return new Promise(function (resolve) {
      canvas.toBlob(function (b) { resolve(b); }, 'image/jpeg', q);
    });
  }

  /* 直接缩放冲印完成的原图；导入的小图不会被放大 */
  function scaledThumb(full) {
    var c = document.createElement('canvas');
    c.width = Math.min(THUMB_W, full.width);
    c.height = Math.max(1, Math.round(c.width * full.height / full.width));
    var cc = c.getContext('2d');
    cc.imageSmoothingQuality = 'high';
    cc.drawImage(full, 0, 0, c.width, c.height);
    return toBlob(c, 0.8);
  }

  function advanceFrame(capture) {
    /* 抓帧期间用户已经手动回卷：这一格属于旧卷，不能再把新卷第 1 张顶掉 */
    if (capture && (prefs.roll !== capture.roll || prefs.frame !== capture.frameNo)) return;
    prefs.frame += 1;
    if (prefs.frame > FRAMES_PER_ROLL) {
      rewind('本卷已拍完 · 回卷换新');
      return;
    }
    savePrefs();
    updateCounter();
  }

  function rewind(msg) {
    if (state.rewinding) return;
    cancelCountdown();
    state.rewinding = true;
    el.shutter.disabled = true;
    /* 先落盘新卷：1.85s 动画期间关页/刷新也不会重复上一张的编号 */
    prefs.roll = Math.min(9999, prefs.roll + 1);
    prefs.frame = 1;
    savePrefs();
    var knob = $('#rewind');
    knob.classList.remove('spinning');
    void knob.offsetWidth;
    knob.classList.add('spinning');
    Sound.play('rewind');
    if (msg) toast(msg);
    el.counterDigits.textContent = '--';
    setTimeout(function () {
      knob.classList.remove('spinning');
      updateCounter();
      state.rewinding = false;
      el.shutter.disabled = false;
    }, 1850);
  }

  /* 齿孔边码跟着当前胶卷与张数走：换卷时也要立刻刷新，不能等下一张 */
  function updateEdgeCode() {
    var left = $$('.edge-code');
    var iso = currentFilm().iso;
    if (left[0]) left[0].textContent = 'SPOOLO 135 · ' + iso + ' · ' + pad2(prefs.frame);
    if (left[1]) left[1].textContent = pad2(prefs.frame) + ' → SPOOLO ' + iso;
  }

  function updateCounter() {
    el.counterDigits.textContent = pad2(prefs.frame);
    el.rollNo.textContent = pad2(prefs.roll);
    el.roLeft.textContent = Math.max(0, FRAMES_PER_ROLL - prefs.frame + 1);
    updateEdgeCode();
  }

  /* ======================================================================
     冲印遮罩
     ====================================================================== */
  var processingInert = null, processingReturnFocus = null;

  /* 冲印遮罩在视觉上盖住全屏；背景若不禁用，键盘仍能 Tab 到被遮住的控件 */
  function setProcessingInert(on) {
    var cam = $('.camera');
    var skip = $('.skip');
    if (on) {
      if (processingInert) return;
      processingReturnFocus = document.activeElement;
      processingInert = {
        cam: cam ? !!cam.inert : false,
        lab: !!el.lab.inert,
        skip: skip ? !!skip.inert : false,
        toast: !!el.toast.inert
      };
      if (cam) cam.inert = true;
      el.lab.inert = true;
      if (skip) skip.inert = true;
      el.toast.inert = true;
    } else if (processingInert) {
      if (cam) cam.inert = processingInert.cam;
      el.lab.inert = processingInert.lab;
      if (skip) skip.inert = processingInert.skip;
      el.toast.inert = processingInert.toast;
      processingInert = null;
      var target = processingReturnFocus;
      processingReturnFocus = null;
      if (target && target.focus && document.documentElement.contains(target) && target.getClientRects().length) {
        try { target.focus({ preventScroll: true }); } catch (e) { target.focus(); }
      }
    }
  }

  function openProcessing(film, work) {
    var bar = el.procBar;
    var steps = $$('.proc-steps li');
    var dur = 700, t0 = performance.now();
    var result = null, error = null, workDone = false, slowNote = false;
    /* workPromise 一开始就存在（工作在下一帧启动），避免首帧前拿到 null 的竞态；
       result/error 先于 finish 注册，收尾时一定已经就绪。 */
    var workPromise = new Promise(function (resolve, reject) {
      requestAnimationFrame(function () {
        Promise.resolve().then(work).then(resolve, reject);
      });
    });

    /* 先取消 hidden，再更新文案：读屏的 live region 才能捕获到这次内容变化 */
    el.processing.hidden = false;
    state.procTitle = film.process + (film.positive ? ' 扫描中' : ' 冲印中');
    state.procNote = '按「' + film.code + '」的光谱曲线还原色彩…';
    el.procTitle.textContent = t(state.procTitle);
    el.procNote.textContent = t(state.procNote);
    bar.style.width = '0';
    var stepLabels = film.positive ? ['曝光', '显影', '定影', '扫描'] : ['曝光', '显影', '定影', '干燥'];
    steps.forEach(function (s, i) {
      s.className = '';
      s.setAttribute('data-i18n', stepLabels[i]);
      s.textContent = t(stepLabels[i]);
    });
    /* 冲印是全局模态：若暗房抽屉还开着，先收起，避免两套 inert/焦点状态互相覆盖 */
    if (el.lab.classList.contains('open')) closeLab();
    setProcessingInert(true);
    try { el.processing.focus({ preventScroll: true }); } catch (e) { el.processing.focus(); }

    return new Promise(function (resolve, reject) {
      var done = false;
      workPromise.then(function (v) { result = v; workDone = true; finish(); },
        function (e) { error = e; workDone = true; finish(); });
      function finish() {
        if (done) return;
        done = true;
        steps.forEach(function (s) { s.className = 'done'; });
        if (error) {
          state.procTitle = '冲印失败';
          state.procNote = '冲印失败，请再试一次';
        } else {
          state.procTitle = film.positive ? '扫描完成' : '冲印完成';
          state.procNote = '照片已存入影集';
        }
        el.procTitle.textContent = t(state.procTitle);
        el.procNote.textContent = t(state.procNote);
        announce(t(state.procTitle));
        setTimeout(function () {
          el.processing.hidden = true;
          bar.style.width = '0';
          setProcessingInert(false);
          if (error) reject(error); else resolve(result);
        }, error ? 500 : 300);
      }
      function tick() {
        var progress = Math.min(1, (performance.now() - t0) / dur);
        bar.style.width = (progress * 100) + '%';
        var si = Math.min(3, Math.floor(progress * 4));
        steps.forEach(function (s, i) {
          s.className = i < si ? 'done' : i === si ? 'on' : '';
        });
        /* 工作先完成就立刻收遮罩；工作还在跑时，动画走完 700ms 后进入最后一步，
           并明确提示是在编码 / 保存，而不是看起来“卡死”。 */
        if (workDone) { finish(); return; }
        if (progress < 1) { requestAnimationFrame(tick); return; }
        if (!slowNote) {
          slowNote = true;
          state.procNote = '正在编码与保存…';
          el.procNote.textContent = t(state.procNote);
        }
        workPromise.then(finish, finish);
      }
      requestAnimationFrame(tick);
    });
  }

  /* ======================================================================
     影集
     ====================================================================== */
  function paintAlbum(rows) {
    state.shots = rows;
    if (!rows.length && state.managing) {
      state.managing = false;
      state.selected = Object.create(null);
    }
    if (state.managing) {
      var ids = Object.create(null);
      rows.forEach(function (r) { ids[r.id] = 1; });
      Object.keys(state.selected).forEach(function (id) {
        if (!ids[id]) delete state.selected[id];
      });
    }
    renderFrames(rows);
    $('#albumBadge').textContent = String(rows.length);
    el.negatives.hidden = rows.length > 0;
    if (!rows.length) {
      el.albumStat.textContent = t('还没有冲洗出照片');
    } else {
      /* 按实际出现过的卷号统计：手动回卷后卷号可能不连续，不能再用 max−min+1 */
      var rolls = 0, seenRolls = {};
      rows.forEach(function (r) {
        if (!seenRolls[r.roll]) { seenRolls[r.roll] = 1; rolls += 1; }
      });
      el.albumStat.textContent = t('共 ' + rows.length + ' 张 · ' + rolls + ' 卷');
    }
    if (rows.length) {
      setPeek(rows[0]);
    } else {
      el.peekImg.hidden = true;
      el.peekEmpty.hidden = false;
    }
    el.albumManage.disabled = rows.length === 0;
    updateBatchUi();
    scheduleThumbUpgrades();
  }

  var albumRefreshSerial = 0;
  function refreshAlbum() {
    var serial = ++albumRefreshSerial;
    return Store.all().then(function (rows) {
      /* 慢存储上的旧读取可能晚于删除/撤销后的新读取返回；只允许最后一次
         请求重绘，避免已删除照片复活或异步结果被旧快照覆盖。 */
      if (serial !== albumRefreshSerial) return state.shots;
      paintAlbum(rows);
      /* 存储整体不可用时已经由 onPersistentChange 给过“存储不可用”提示，
         这里不要再把那条更重要的提示覆盖掉；只在存储本身仍可用、
         但这次列表读取异常时提示。 */
      if (Store.lastListFailed && Store.persistent) {
        if (!rows.length) {
          el.albumStat.textContent = t('存储读取失败 · 刷新重试');
          toast('存储读取失败，请刷新重试');
        } else {
          toast('存储读取异常，已使用备用读取');
        }
      }
      return rows;
    });
  }

  /* 复制成独立的 Blob：撤销时写回副本，不再碰已经被删除的 IndexedDB Blob */
  function copyBlob(blob) {
    if (!blob) return Promise.resolve(null);
    if (blob.arrayBuffer) {
      return blob.arrayBuffer().then(function (buf) {
        return new Blob([buf], { type: blob.type || 'image/jpeg' });
      });
    }
    return new Promise(function (resolve) {
      var r = new FileReader();
      r.onload = function () { resolve(new Blob([r.result], { type: blob.type || 'image/jpeg' })); };
      r.onerror = function () { resolve(blob); };
      r.readAsArrayBuffer(blob);
    });
  }

  function copyFrame(row) {
    return Promise.all([copyBlob(row.blob), copyBlob(row.thumb)]).then(function (blobs) {
      var out = {};
      for (var k in row) out[k] = row[k];
      out.blob = blobs[0] || row.blob;
      out.thumb = blobs[1] || row.thumb;
      return out;
    });
  }

  function releaseUrls() {
    state.urls.forEach(function (u) { URL.revokeObjectURL(u); });
    state.urls = [];
  }

  function url(blob) {
    if (!blob) return '';
    /* 策略/隐私模式可能拦截 createObjectURL；失败时降级为空串，不能抛未捕获异常 */
    try {
      var u = URL.createObjectURL(blob);
      state.urls.push(u);
      return u;
    } catch (e) {
      return '';
    }
  }

  function renderFrames(rows) {
    var active = document.activeElement;
    var activeShot = active && active.closest ? active.closest('.shot') : null;
    var focusId = activeShot && el.frames.contains(activeShot) ? activeShot.getAttribute('data-id') : null;
    releaseUrls();
    el.frames.classList.toggle('is-managing', state.managing);
    var html = '';
    rows.forEach(function (r) {
      var thumb = url(r.thumb);
      var ratio = r.w && r.h ? r.w + '/' + r.h : '3/2';
      var sel = !!state.selected[r.id];
      var label = t((state.managing ? '选择第 ' : '查看第 ') + pad2(r.frameNo || 1) + ' 张，' + r.code);
      html +=
        '<li class="shot' + (sel ? ' is-selected' : '') + '" data-id="' + r.id + '">' +
        '<button class="shot-open" type="button" aria-label="' + label + '"' +
        (state.managing ? ' aria-pressed="' + (sel ? 'true' : 'false') + '"' : '') + '>' +
        '<span class="shot-film">' +
        '<span class="shot-perf top" aria-hidden="true"></span>' +
        (thumb ? '<img src="' + thumb + '" alt="" loading="lazy" style="aspect-ratio:' + ratio + '">' : '') +
        '<span class="shot-perf bottom" aria-hidden="true"></span>' +
        '</span>' +
        '<span class="shot-meta"><b>' + pad2(r.frameNo || 1) + '</b><span>' + r.code + '</span>' +
        '<span>ROLL ' + pad2(r.roll || 1) + '</span></span>' +
        '<span class="shot-check" aria-hidden="true"></span>' +
        '</button></li>';
    });
    el.frames.innerHTML = html;
    /* 异步刷新只替换缩略图列表；仍在列表中的焦点卡片不能被销毁后丢到 body。 */
    if (focusId) {
      var next = el.frames.querySelector('.shot[data-id="' + focusId + '"] .shot-open');
      if (next) {
        try { next.focus({ preventScroll: true }); } catch (e) { next.focus(); }
      }
    }
  }

  /* ---------- 旧缩略图按需重建 ----------
     v1.12.4 之前的底片没有 thumbW 标记，缩略图可能是 240 / 540px 的旧版本。
     打开影集时逐张从原图重做成 720px，既修好老照片，也不阻塞首屏。 */
  var thumbUpgradeRun = false;
  var thumbUpgradeDone = Object.create(null);
  var thumbUpgradeFailed = Object.create(null);

  function albumVisible() {
    var tab = $('#tabAlbum');
    if (!tab || tab.getAttribute('aria-selected') !== 'true') return false;
    return !isMobile() || el.lab.classList.contains('open');
  }

  function decodeImage(blob) {
    return new Promise(function (resolve, reject) {
      var u = URL.createObjectURL(blob);
      var img = new Image();
      img.onload = function () { URL.revokeObjectURL(u); resolve(img); };
      img.onerror = function () { URL.revokeObjectURL(u); reject(new Error('decode-failed')); };
      img.src = u;
    });
  }

  function upgradeOneThumb(metaRow) {
    return Store.get(metaRow.id).then(function (row) {
      if (!row || !row.blob) return null;
      return decodeImage(row.blob).then(function (img) {
        /* 解码期间可能已经被删除：不要把它写回影集 */
        var alive = state.shots.some(function (r) { return r.id === row.id; });
        if (!alive) return null;
        var sw = img.naturalWidth || img.width;
        var sh = img.naturalHeight || img.height;
        if (!sw || !sh) return null;
        var w = Math.min(THUMB_W, sw);
        var h = Math.max(1, Math.round(w * sh / sw));
        var c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        var cc = c.getContext('2d');
        cc.imageSmoothingQuality = 'high';
        cc.drawImage(img, 0, 0, w, h);
        return toBlob(c, 0.8).then(function (thumb) {
          if (!thumb) return null;
          row.thumb = thumb;
          row.thumbW = w;
          return Store.update(row).then(function () {
            metaRow.thumb = thumb;
            metaRow.thumbW = w;
            var imgEl = el.frames.querySelector('.shot[data-id="' + row.id + '"] img');
            if (imgEl) imgEl.src = url(thumb);
            if (state.shots[0] && state.shots[0].id === row.id) setPeek(metaRow);
            return row;
          });
        });
      });
    }).catch(function () { return null; });
  }

  function scheduleThumbUpgrades() {
    if (thumbUpgradeRun || !albumVisible()) return;
    thumbUpgradeRun = true;
    var seen = Object.create(null);
    function next() {
      if (!albumVisible()) { thumbUpgradeRun = false; return; }
      var target = null;
      for (var i = 0; i < state.shots.length; i++) {
        var r = state.shots[i];
        if (typeof r.thumbW === 'number') continue;
        if (thumbUpgradeDone[r.id] || thumbUpgradeFailed[r.id] || seen[r.id]) continue;
        seen[r.id] = 1;
        target = r;
        break;
      }
      if (!target) { thumbUpgradeRun = false; return; }
      upgradeOneThumb(target).then(function (ok) {
        if (ok) thumbUpgradeDone[target.id] = 1;
        else thumbUpgradeFailed[target.id] = 1;
        setTimeout(next, 140);
      });
    }
    next();
  }

  /* ---------- 批量管理 ---------- */
  function selectedIds() {
    var out = [];
    state.shots.forEach(function (r) { if (state.selected[r.id]) out.push(r.id); });
    return out;
  }

  function selectedRows() {
    return state.shots.filter(function (r) { return !!state.selected[r.id]; });
  }

  function updateBatchUi() {
    var n = selectedIds().length;
    var total = state.shots.length;
    if (el.batchCount) el.batchCount.textContent = t('已选 ' + n + ' 张');
    if (el.batchSave) el.batchSave.disabled = n === 0;
    if (el.batchDelete) el.batchDelete.disabled = n === 0;
    if (el.batchAll) {
      el.batchAll.textContent = t(total > 0 && n === total ? '取消全选' : '全选');
      el.batchAll.disabled = total === 0;
    }
    if (el.albumBatch) el.albumBatch.hidden = !state.managing;
    if (el.albumManage) {
      el.albumManage.textContent = t(state.managing ? '完成' : '管理');
      el.albumManage.setAttribute('aria-pressed', state.managing ? 'true' : 'false');
    }
  }

  function setManaging(on) {
    state.managing = !!on;
    state.selected = Object.create(null);
    renderFrames(state.shots);
    updateBatchUi();
  }

  /* 删除会重绘影集、销毁触发删除的按钮；显式把焦点交给下一张底片或管理入口，
     否则浏览器只能把 activeElement 退回 body，键盘/读屏用户会失去上下文 */
  function focusAlbumFallback() {
    var target = el.albumManage && !el.albumManage.disabled ? el.albumManage :
      (el.albumImport && !el.albumImport.disabled ? el.albumImport : null);
    if (target) {
      try { target.focus({ preventScroll: true }); } catch (e) { target.focus(); }
    }
  }

  function focusShotAfterDelete(index) {
    requestAnimationFrame(function () {
      var row = state.shots[index] || state.shots[index - 1] || state.shots[0];
      var btn = row ? el.frames.querySelector('.shot[data-id="' + row.id + '"] .shot-open') : null;
      if (btn) {
        try { btn.focus({ preventScroll: true }); } catch (e) { btn.focus(); }
        return;
      }
      focusAlbumFallback();
    });
  }

  function focusAfterBatchDelete() {
    requestAnimationFrame(function () {
      var target = state.managing && el.albumManage && !el.albumManage.disabled ? el.albumManage : null;
      if (!target) target = el.albumImport && !el.albumImport.disabled ? el.albumImport : null;
      if (!target) target = el.albumManage && !el.albumManage.disabled ? el.albumManage : null;
      if (target) {
        try { target.focus({ preventScroll: true }); } catch (e) { target.focus(); }
      }
    });
  }

  function toggleSelect(id) {
    if (!state.managing) return;
    if (state.selected[id]) delete state.selected[id];
    else state.selected[id] = 1;
    var li = el.frames.querySelector('.shot[data-id="' + id + '"]');
    if (li) {
      var sel = !!state.selected[id];
      li.classList.toggle('is-selected', sel);
      var b = li.querySelector('.shot-open');
      if (b) b.setAttribute('aria-pressed', sel ? 'true' : 'false');
    }
    updateBatchUi();
  }

  function toggleAll() {
    var total = state.shots.length;
    var n = selectedIds().length;
    var all = total > 0 && n === total;
    state.selected = Object.create(null);
    if (!all) state.shots.forEach(function (r) { state.selected[r.id] = 1; });
    renderFrames(state.shots);
    updateBatchUi();
  }

  function frameFileName(row) {
    return 'SPOOLO_' + row.code + '_ROLL' + pad2(row.roll || 1) + '_' + pad2(row.frameNo || 1) + '.jpg';
  }

  function mobileShare() {
    return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  function downloadBlob(blob, name) {
    var u = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = u;
    a.download = name;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { a.remove(); URL.revokeObjectURL(u); }, 60000);
  }

  function zipAndSave(files) {
    if (!S.zipFiles) {
      files.forEach(function (f, i) {
        setTimeout(function () { downloadBlob(f.blob, f.name); }, i * 350);
      });
      toast('已开始保存 ' + files.length + ' 张');
      return;
    }
    toast('正在打包 ' + files.length + ' 张…');
    S.zipFiles(files).then(function (zip) {
      var name = 'SPOOLO_selected_' + Date.now() + '.zip';
      var zf = null;
      try { zf = new File([zip], name, { type: 'application/zip' }); } catch (e) { zf = null; }
      var can = false;
      if (mobileShare() && zf && navigator.share && navigator.canShare) {
        try { can = navigator.canShare({ files: [zf] }); } catch (e) { can = false; }
      }
      if (can) {
        navigator.share({ files: [zf], title: 'SPOOLO' }).then(function () {
          toast('已打开保存菜单');
        }).catch(function (err) {
          if (err && err.name === 'AbortError') return;
          downloadBlob(zip, name);
          toast('已打包 ' + files.length + ' 张');
        });
        return;
      }
      downloadBlob(zip, name);
      toast('已打包 ' + files.length + ' 张');
    }).catch(function () {
      toast('打包失败，请分批保存');
    });
  }

  function tryShare(files, shareFiles) {
    navigator.share({ files: shareFiles, title: 'SPOOLO' }).then(function () {
      toast('已打开保存菜单');
    }).catch(function (err) {
      if (err && err.name === 'AbortError') return;
      if (err && err.name === 'NotAllowedError') {
        /* 异步读库后手势可能失效：给一个可再次点击的保存入口 */
        toast('已准备好 ' + files.length + ' 张', '保存', function () {
          tryShare(files, shareFiles);
        });
        return;
      }
      zipAndSave(files);
    });
  }

  function batchSave() {
    var rows = selectedRows();
    if (!rows.length) return;
    toast('正在准备 ' + rows.length + ' 张…');
    Promise.all(rows.map(function (r) {
      return Store.get(r.id).then(function (full) {
        return full && full.blob ? { name: frameFileName(full), blob: full.blob } : null;
      }).catch(function () { return null; });
    })).then(function (list) {
      var files = list.filter(Boolean);
      if (!files.length) { toast('所选底片读不出来'); return; }
      var shareFiles = [];
      try {
        files.forEach(function (f) { shareFiles.push(new File([f.blob], f.name, { type: 'image/jpeg' })); });
      } catch (e) { shareFiles = []; }
      var can = false;
      if (mobileShare() && shareFiles.length && navigator.share && navigator.canShare) {
        try { can = navigator.canShare({ files: shareFiles }); } catch (e) { can = false; }
      }
      if (can) tryShare(files, shareFiles);
      else zipAndSave(files);
    });
  }

  function batchDelete() {
    var rows = selectedRows();
    if (!rows.length) return;
    var ok = window.confirm(t('删除所选的 ' + rows.length + ' 张底片？'));
    /* confirm 可能让 iOS 暂停 video，取消或确认后都要把相机唤醒 */
    wakePreview();
    if (!ok) return;

    var ids = Object.create(null);
    rows.forEach(function (r) { ids[r.id] = 1; });
    state.selected = Object.create(null);
    paintAlbum(state.shots.filter(function (r) { return !ids[r.id]; }));
    focusAfterBatchDelete();

    /* 和单张删除一样：先复制独立 Blob，再删库；只把真正删掉的行纳入撤销。
       读取或删除失败的行必须通过 refreshAlbum 回到列表，不能误报全部成功。 */
    var copiesP = Promise.all(rows.map(function (r) {
      return Store.get(r.id).then(function (full) {
        return full ? copyFrame(full) : null;
      }).catch(function () { return null; });
    })).then(function (list) {
      var copies = list.filter(Boolean);
      return Promise.all(copies.map(function (c) {
        return Store.remove(c.id).then(function () { return c; }).catch(function () { return null; });
      })).then(function (deleted) { return deleted.filter(Boolean); });
    });
    copiesP.then(function (copies) {
      return refreshAlbum().then(function () {
        if (!copies.length) { toast('删除失败，请重试'); return; }
        var failed = rows.length - copies.length;
        toast('已删除 ' + copies.length + ' 张' + (failed ? ' · ' + failed + ' 张失败' : ''), '撤销', function () {
          copiesP.then(function (deleted) {
            return Promise.all(deleted.map(function (c) { return Store.add(c); }));
          }).then(refreshAlbum).catch(function () { toast('撤销失败，请重试'); });
        });
      });
    }).catch(function () {
      refreshAlbum();
      toast('删除失败，请重试');
    });
  }

  function setPeek(row) {
    if (!row || !row.thumb) {
      el.peekImg.hidden = true;
      el.peekEmpty.hidden = false;
      return;
    }
    el.peekImg.src = url(row.thumb);
    el.peekImg.hidden = false;
    el.peekEmpty.hidden = true;
  }

  var lbToken = 0;
  var lbUrl = null;   /* 灯箱原图 URL 独立管理：换图/关闭即释放，不进 state.urls 长期累积 */
  function paintLightbox(row) {
    if (lbUrl) {
      try { URL.revokeObjectURL(lbUrl); } catch (e) { /* 忽略 */ }
      lbUrl = null;
    }
    lbUrl = row && row.blob ? URL.createObjectURL(row.blob) : '';
    el.lbImage.src = lbUrl;
    /* 读屏需要图片内容描述：乳剂代号 + 卷号 + 名称 */
    el.lbImage.alt = row
      ? row.code + ' #' + pad2(row.frameNo || 1) + (row.name ? ' ' + t(row.name) : '')
      : '';
    el.lbCode.textContent = row.code;
    var lbEn = row.en ? String(row.en) : '';
    var lbName = String(row.name || '');
    if (lbEn) {
      var nLower = lbName.toLowerCase(), eLower = lbEn.toLowerCase();
      if (eLower === nLower || nLower.indexOf(eLower) >= 0 || eLower.indexOf(nLower) >= 0) lbEn = '';
    }
    el.lbName.textContent = t(lbName) + (lbEn ? ' · ' + t(lbEn) : '');
    var d = new Date(row.ts || Date.now());
    var evText = typeof row.ev === 'number' ? fmtEv(row.ev) : '0.0';
    var spectralName = row.spectralFilmName || row.code;
    var spectralPaper = row.spectralPaperName || '';
    el.lbMeta.innerHTML =
      '<dt>' + t('卷 / 张') + '</dt><dd>ROLL ' + pad2(row.roll || 1) + ' · #' + pad2(row.frameNo || 1) + '</dd>' +
      '<dt>' + t('乳剂') + '</dt><dd>' + row.code + ' · ISO ' + row.iso + '</dd>' +
      (row.spectral
        ? '<dt>' + t('光谱模拟') + '</dt><dd>' + t(spectralName) +
          (spectralPaper ? ' · ' + t(spectralPaper) : '') + '</dd>'
        : '') +
      '<dt>' + t('曝光补偿') + '</dt><dd>' + evText + ' EV</dd>' +
      '<dt>' + t('闪光') + '</dt><dd>' + t(row.flash ? (row.flashKind === 'torch' ? '已触发（LED）' : '已触发（屏幕）') : '未触发') + '</dd>' +
      '<dt>' + t('冲印时间') + '</dt><dd>' + d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
      ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + '</dd>' +
      '<dt>' + t('尺寸') + '</dt><dd>' + row.w + ' × ' + row.h + '</dd>' +
      '<dt>' + t('日期打印') + '</dt><dd>' + t(row.date ? '已开启' : '未开启') + '</dd>';
  }

  function openLightbox(id) {
    if (el.lightbox.open) return;
    var found = null;
    for (var i = 0; i < state.shots.length; i++) if (state.shots[i].id === id) found = state.shots[i];
    if (!found) return;
    cancelCountdown();
    /* 列表里只有缩略图，原图在打开灯箱时再按 id 取 */
    var token = ++lbToken;
    Store.get(id).then(function (row) {
      if (token !== lbToken || el.lightbox.open) return;
      if (!row || !row.blob) { toast('这张底片读不出来，请刷新影集'); return; }
      state.current = row;
      paintLightbox(row);
      /* 灯箱是原生 modal：先撤掉抽屉的 aria-modal，避免两个 modal 叠加 */
      if (isMobile() && el.lab.classList.contains('open')) setLabDialog(false);
      el.lightbox.showModal();
      /* 原生 dialog 会聚焦第一个可操作项并把它滚进视口；这里统一回到顶部，
         让小屏 / 横屏打开时先看到照片，而不是直接落在保存按钮上 */
      el.lightbox.scrollTop = 0;
      var side = $('.lb-side', el.lightbox);
      if (side) side.scrollTop = 0;
      /* 焦点放在 dialog 本身，避免浏览器把保存按钮滚进视口；也不至于一按
         空格 / 回车就误触某个操作（Tab 再进入关闭、保存、删除） */
      try { el.lightbox.focus({ preventScroll: true }); } catch (e) { el.lightbox.focus(); }
      if (!el.toast.hidden) placeToast();
    }).catch(function () {
      toast('这张底片读不出来，请刷新影集');
    });
  }

  function saveCurrent() {
    var row = state.current;
    if (!row || !row.blob) { toast('这张底片读不出来，请刷新影集'); return; }
    var name = 'SPOOLO_' + row.code + '_ROLL' + pad2(row.roll) + '_' + pad2(row.frameNo) + '.jpg';
    var isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

    /* iOS Safari 的 blob 下载经常卡在最后；优先走系统分享 / 存储菜单 */
    if (isIOS) {
      var file = null;
      try { file = new File([row.blob], name, { type: 'image/jpeg' }); } catch (e) { /* 老浏览器 */ }
      var canShare = false;
      try {
        canShare = !!(file && navigator.share && navigator.canShare && navigator.canShare({ files: [file] }));
      } catch (e) { canShare = false; }

      if (canShare) {
        navigator.share({ files: [file], title: 'SPOOLO ' + row.code }).then(function () {
          toast('已打开保存菜单');
        }).catch(function (err) {
          if (err && err.name === 'AbortError') return;
          toast('请长按图片保存到相册');
        });
        return;
      }
      /* 不支持文件分享的 Safari：直接打开原图，让用户长按保存 */
      var openUrl = URL.createObjectURL(row.blob);
      window.open(openUrl, '_blank');
      setTimeout(function () { URL.revokeObjectURL(openUrl); }, 60000);
      toast('长按图片可保存到相册');
      return;
    }

    var href = URL.createObjectURL(row.blob);
    var a = document.createElement('a');
    a.href = href;
    a.download = name;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    /* 不要立刻移除，避免个别浏览器把下载中断；下载结束后再释放 URL */
    setTimeout(function () { a.remove(); URL.revokeObjectURL(href); }, 60000);
    toast('已保存到本地：' + row.code + ' #' + pad2(row.frameNo));
  }

  function deleteCurrent() {
    var row = state.current;
    if (!row) return;
    var index = -1;
    for (var i = 0; i < state.shots.length; i++) if (state.shots[i].id === row.id) index = i;
    el.lightbox.close();

    paintAlbum(state.shots.filter(function (r) { return r.id !== row.id; }));
    focusShotAfterDelete(index);

    /* 先复制独立 Blob，再从 IndexedDB 删除。只有数据库删除真的成功，
       才显示“已删除 / 撤销”；失败时恢复列表，不留下一个必然失败的撤销入口。 */
    var undoCopy = copyFrame(row).then(function (copy) {
      return Store.remove(row.id).then(function () { return copy; });
    });
    undoCopy.then(function () {
      /* 与并发拍摄/其他撤销共用带序号的刷新，落库结果确定后再显示撤销。 */
      refreshAlbum().then(function () {
        toast('已删除 ' + row.code + ' #' + pad2(row.frameNo), '撤销', function () {
          undoCopy.then(function (copy) {
            return Store.add(copy);
          }).then(refreshAlbum).catch(function () {
            toast('撤销失败，请重试');
          });
        });
      });
    }, function () {
      /* 不手工把 row 塞回列表：并发刷新可能已经包含它，以数据库实际结果为准。 */
      refreshAlbum().then(function () {
        toast('删除失败，请重试');
      });
    });
  }

  /* ---------- 导入 ---------- */
  function pickFile() {
    /* 打开文件选择器前暂停自动镜头重试，避免和权限弹窗并发 */
    disarmCameraRetry();
    el.fileInput.value = '';
    el.fileInput.click();
  }

  function onFile(file) {
    var name = file && typeof file.name === 'string' ? file.name.toLowerCase() : '';
    var type = file && typeof file.type === 'string' ? file.type.toLowerCase() : '';
    /* 部分手机、拖拽和云盘会给空 MIME / application/octet-stream；用明确的图片扩展名
       补识别，让有效图片继续解码，也让 HEIC/RAW 等进入已有的专属错误提示。 */
    var imageExtension = /\.(jpe?g|png|webp|gif|avif|heic|heif|tiff?|raw|dng|cr2|cr3|nef|arw|raf|orf|rw2|jxl)$/.test(name);
    if (!file || (type.indexOf('image/') !== 0 && !imageExtension)) {
      toast('请选择一张图片');
      return;
    }
    if (!file.size) {
      toast('这张图片是空文件，或还没有从云端下载');
      return;
    }
    /* 超大文件直接解码会占用数百 MB～1GB 内存，移动端低内存设备可能崩溃 */
    if (file.size > 40 * 1024 * 1024) {
      toast('这张图片过大，请缩小到 40MB 以内再导入');
      return;
    }
    /* 优先 blob URL：大图少一次 base64 编解码，也不占几十 MB 的字符串 */
    var src = null;
    try { src = URL.createObjectURL(file); } catch (e) { src = null; }
    if (src) {
      loadSource(src, file);
      closeLab();
      return;
    }
    var r = new FileReader();
    r.onload = function () {
      if (!r.result) {
        showNotice(importHint(file), 'empty');
        toast('这张底片读不出来 · 请换 JPEG 或 PNG');
        return;
      }
      loadSource(r.result, file);
      closeLab();
    };
    r.onerror = function () {
      showNotice(importHint(file), 'empty');
      toast('这张底片读不出来 · 请换 JPEG 或 PNG');
    };
    try {
      r.readAsDataURL(file);
    } catch (e) {
      showNotice(importHint(file), 'empty');
      toast('这张底片读不出来 · 请换 JPEG 或 PNG');
    }
  }

  /* ======================================================================
     暗房抽屉 / 标签页
     ====================================================================== */
  var isMobile = function () { return window.matchMedia('(max-width: 999px)').matches; };
  var labReturnFocus = null;

  /* 抽屉打开时把机身与跳转链接设为 inert：键盘/读屏都不会跑到背景 */
  function setLabInert(on) {
    var cam = $('.camera');
    if (cam) cam.inert = !!on;
    var skip = $('.skip');
    if (skip) skip.inert = !!on;
  }

  function labFocusables() {
    return $$('#lab button, #lab a[href], #lab [tabindex="0"]').filter(function (n) {
      return !n.disabled && n.getClientRects().length > 0;
    });
  }

  /* 移动抽屉行为上已是模态（inert + 焦点陷阱 + Esc），语义同步成 dialog；
     桌面侧栏仍是普通 aside。 */
  function setLabDialog(on) {
    if (on) {
      el.lab.setAttribute('role', 'dialog');
      el.lab.setAttribute('aria-modal', 'true');
    } else {
      el.lab.removeAttribute('role');
      el.lab.removeAttribute('aria-modal');
    }
  }

  /* 桌面侧栏只是切 tab，不是弹出对话框；aria-haspopup 按断点动态设置 */
  function updateOpenFilmsPopup() {
    var b = $('#openFilms');
    if (!b) return;
    if (isMobile()) b.setAttribute('aria-haspopup', 'dialog');
    else b.removeAttribute('aria-haspopup');
    var c = $('#canister');
    if (c) {
      if (isMobile()) c.setAttribute('aria-haspopup', 'dialog');
      else c.removeAttribute('aria-haspopup');
    }
  }

  /* 断点切回桌面时收起移动端抽屉，恢复页面滚动（否则 overflow:hidden 会一直留着） */
  function syncViewportMode() {
    updateOpenFilmsPopup();
    if (isMobile()) return;
    if (el.lab.classList.contains('open')) {
      closeLab();
    } else if (document.documentElement.style.overflow === 'hidden') {
      document.documentElement.style.overflow = '';
    }
  }

  function openLab(tab) {
    updateOpenFilmsPopup();
    if (tab) setTab(tab);
    if (!isMobile()) return;
    var wasOpen = el.lab.classList.contains('open');
    if (!wasOpen) labReturnFocus = document.activeElement;
    el.lab.classList.add('open');
    setLabDialog(true);
    el.scrim.hidden = false;
    requestAnimationFrame(function () { el.scrim.classList.add('show'); });
    document.documentElement.style.overflow = 'hidden';
    var target = tab === 'album' ? $('#tabAlbum') : tab === 'paper' ? $('#tabPaper') : $('#tabFilms');
    if (target) {
      /* 抽屉有滑入过渡，未完成前 focus 会被拒绝；反复尝试直到焦点进入抽屉 */
      var tries = 0;
      (function focusTarget() {
        if (!el.lab.classList.contains('open')) return;
        try { target.focus({ preventScroll: true }); } catch (e) { target.focus(); }
        if (el.lab.contains(document.activeElement) || ++tries > 25) return;
        setTimeout(focusTarget, 40);
      })();
    }
    if (!wasOpen) setLabInert(true);
    if (tab === 'album') scheduleThumbUpgrades();
  }

  function closeLab() {
    if (!el.lab.classList.contains('open')) {
      setLabDialog(false);
      /* 冲印期间背景 inert 由 setProcessingInert 管理，不能被 Esc 提前清掉 */
      if (!processingInert) {
        setLabInert(false);
        wakePreview();
      }
      return;
    }
    el.lab.classList.remove('open');
    setLabDialog(false);
    el.scrim.classList.remove('show');
    document.documentElement.style.overflow = '';
    setLabInert(false);
    var target = labReturnFocus;
    labReturnFocus = null;
    if (target && target.focus) {
      try { target.focus({ preventScroll: true }); } catch (e) { target.focus(); }
    }
    setTimeout(function () {
      if (!el.lab.classList.contains('open')) el.scrim.hidden = true;
    }, 340);
    /* iOS 在 confirm / 抽屉 / 分享后可能把 video 或 WebGL 预览挂起 */
    wakePreview();
  }

  function setTab(tab) {
    var isFilms = tab === 'films';
    var isPaper = tab === 'paper';
    var isAlbum = tab === 'album';
    var tabs = [
      ['#tabFilms', isFilms], ['#tabPaper', isPaper], ['#tabAlbum', isAlbum]
    ];
    tabs.forEach(function (t) {
      var node = $(t[0]);
      node.setAttribute('aria-selected', t[1] ? 'true' : 'false');
      node.tabIndex = t[1] ? 0 : -1;
    });
    $('#panelFilms').hidden = !isFilms;
    $('#panelPaper').hidden = !isPaper;
    $('#panelAlbum').hidden = !isAlbum;
    if (isAlbum) scheduleThumbUpgrades();
  }

  /* ======================================================================
     Toast
     ====================================================================== */
  var announceQueue = [], announceBusy = false;
  function pumpAnnounce() {
    var node = el.liveAnnounce;
    if (!node) { announceQueue = []; announceBusy = false; return; }
    var text = announceQueue.shift();
    if (!text) {
      announceBusy = false;
      node.textContent = '';
      return;
    }
    announceBusy = true;
    node.textContent = t(text);
    /* 拍摄播报与冲印完成不能互相覆盖：至少停留 1.4s，再播下一条。 */
    setTimeout(function () {
      node.textContent = '';
      setTimeout(pumpAnnounce, 80);
    }, 1400);
  }
  function announce(text) {
    if (!el.liveAnnounce) return;
    announceQueue.push(text);
    if (!announceBusy) pumpAnnounce();
  }

  var toastTimer = null, toastHideTimer = null, toastAction = null;
  var toastMessage = '', toastActionLabel = '';
  var toastReturnFocus = null;

  /* 原生 dialog 位于 top layer，普通 fixed 元素会被它整体盖住；
     灯箱打开时把 Toast 临时挂到 dialog 内部，关闭时再搬回 body */
  function placeToast() {
    var host = el.lightbox.open ? el.lightbox : document.body;
    if (el.toast.parentNode !== host) host.appendChild(el.toast);
  }

  function toastHasFocus() {
    return !!(el.toast && el.toast.contains(document.activeElement));
  }

  /* Toast 消失时不能把焦点丢回 body：优先回到触发它的控件，否则回到
     当前模态（灯箱 / 快门）。 */
  function restoreToastFocus() {
    var target = toastReturnFocus;
    toastReturnFocus = null;
    if (target && target !== document.body && target !== document.documentElement &&
        target.focus && document.documentElement.contains(target) && target.getClientRects().length) {
      try { target.focus({ preventScroll: true }); } catch (e) { target.focus(); }
      return;
    }
    if (el.lightbox.open) {
      try { el.lightbox.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
    } else if (el.albumImport && el.albumImport.getClientRects().length) {
      try { el.albumImport.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
    } else if (el.shutter) {
      try { el.shutter.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
    }
  }

  function hideToast() {
    if (el.toast.hidden) return;
    if (toastHasFocus()) {
      return;
    }
    el.toast.classList.remove('show');
    clearTimeout(toastTimer);
    clearTimeout(toastHideTimer);
    toastHideTimer = setTimeout(function () {
      el.toast.hidden = true;
      toastAction = null;
      toastHideTimer = null;
      toastMessage = '';
      toastActionLabel = '';
      var active = document.activeElement;
      /* 焦点离开 Toast 后若停在 body/html，说明它没有落到任何真实控件，
         此时恢复触发点；若用户已经点进别的控件，就不要抢焦点。 */
      if (!active || active === document.body || active === document.documentElement) restoreToastFocus();
    }, 240);
  }

  function scheduleToastHide() {
    clearTimeout(toastTimer);
    clearTimeout(toastHideTimer);
    toastHideTimer = null;
    if (toastHasFocus()) return;
    toastTimer = setTimeout(hideToast, toastAction ? 6000 : 2600);
  }

  function toast(msg, actionLabel, action) {
    placeToast();
    if (!toastHasFocus()) toastReturnFocus = document.activeElement;
    toastMessage = msg;
    toastActionLabel = actionLabel || '';
    /* 先取消 hidden 再改文案：live region 在隐藏状态下写内容，读屏可能不播报 */
    el.toast.hidden = false;
    el.toastText.textContent = t(msg);
    toastAction = action || null;
    if (actionLabel && action) {
      el.toastUndo.hidden = false;
      el.toastUndo.textContent = t(actionLabel);
    } else {
      el.toastUndo.hidden = true;
    }
    /* 显示与淡入分两帧：.toast 现在由 [hidden] 控制 display，先渲染出来再加 .show 才看得到过渡 */
    requestAnimationFrame(function () {
      requestAnimationFrame(function () { el.toast.classList.add('show'); });
    });
    scheduleToastHide();
  }

  /* ======================================================================
     声音（合成，无音频文件）
     ====================================================================== */
  var Sound = {
    ctx: null,
    noiseBuf: null,
    ensure: function () {
      if (!prefs.sound) return null;
      if (!this.ctx) {
        var AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return null;
        try { this.ctx = new AC(); } catch (e) { return null; }
      }
      if (this.ctx.state === 'suspended') this.ctx.resume();
      return this.ctx;
    },
    noise: function () {
      if (this.noiseBuf) return this.noiseBuf;
      var ctx = this.ctx, len = Math.floor(ctx.sampleRate * 1.6);
      var buf = ctx.createBuffer(1, len, ctx.sampleRate);
      var d = buf.getChannelData(0);
      for (var i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
      this.noiseBuf = buf;
      return buf;
    },
    tone: function (at, freq, dur, gain, type, slideTo) {
      var ctx = this.ctx;
      var o = ctx.createOscillator();
      var g = ctx.createGain();
      o.type = type || 'sine';
      o.frequency.setValueAtTime(freq, at);
      if (slideTo) o.frequency.exponentialRampToValueAtTime(slideTo, at + dur);
      g.gain.setValueAtTime(0.0001, at);
      g.gain.exponentialRampToValueAtTime(gain, at + 0.006);
      g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
      o.connect(g).connect(ctx.destination);
      o.start(at);
      o.stop(at + dur + 0.02);
    },
    burst: function (at, dur, gain, freq, q) {
      var ctx = this.ctx;
      var s = ctx.createBufferSource();
      s.buffer = this.noise();
      s.playbackRate.value = 0.85;
      var f = ctx.createBiquadFilter();
      f.type = 'bandpass';
      f.frequency.value = freq;
      f.Q.value = q || 1.2;
      var g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, at);
      g.gain.exponentialRampToValueAtTime(gain, at + 0.004);
      g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
      s.connect(f).connect(g).connect(ctx.destination);
      s.start(at);
      s.stop(at + dur + 0.02);
    },
    play: function (kind) {
      var ctx = this.ensure();
      if (!ctx) return;
      var t = ctx.currentTime + 0.01;
      if (kind === 'shutter') {
        this.burst(t, 0.09, 0.34, 2600, 1.1);
        this.burst(t + 0.052, 0.07, 0.26, 1500, 1.4);
        this.tone(t, 88, 0.17, 0.22, 'sine', 62);
        this.burst(t + 0.03, 0.05, 0.10, 5200, 0.9);
      } else if (kind === 'tick') {
        this.tone(t, 1250, 0.035, 0.055, 'square', 900);
      } else if (kind === 'rewind') {
        this.tone(t, 74, 1.5, 0.10, 'sawtooth', 58);
        this.burst(t + 0.05, 1.4, 0.07, 900, 0.7);
      }
    }
  };

  /* ======================================================================
     交互绑定
     ====================================================================== */
  function setPressed(act, on) {
    var b = $('.fn[data-act="' + act + '"]');
    if (b) b.setAttribute('aria-pressed', on ? 'true' : 'false');
  }

  var FLASH_CHARS = ['关', '自', '强'];
  function updateFlashUi() {
    setPressed('flash', prefs.flash > 0);
    el.flashVal.textContent = t(FLASH_CHARS[prefs.flash] || '关');
    var b = $('.fn[data-act="flash"]');
    if (b) b.setAttribute('aria-label', t('闪光灯：' + ['关闭', '自动', '强制'][prefs.flash]));
  }
  function updateTimerUi() {
    el.timerVal.textContent = prefs.timer === 0 ? t('关') : prefs.timer + 's';
  }
  function updateGrainUi() {
    var b = $('.fn[data-act="grain"]');
    if (b) b.setAttribute('aria-label', t('颗粒：' + (prefs.grain ? '开' : '关')));
  }

  function syncEvWheel() {
    /* 每 1/3 档让滚轮纹理移动 3px；负号让向上拨动时纹理向上走 */
    el.evDrum.style.setProperty('--ev-spin', (-state.ev * 3).toFixed(0));
    el.evWheel.setAttribute('aria-valuenow', (state.ev / 3).toFixed(1));
    el.evWheel.setAttribute('aria-valuetext', fmtEv(state.ev / 3) + ' EV');
  }

  function updateEv() {
    el.evValue.textContent = fmtEv(state.ev / 3);
    el.roEv.textContent = fmtEv(state.ev / 3);
    syncEvWheel();
    prefs.ev = state.ev;
    savePrefs();
    refreshPreview();
  }

  function bindControls() {
    /* 顶盖回卷旁的金属语言按钮，桌面与手机共用 */
    $$('[data-lang-switch]').forEach(function (button) {
      button.addEventListener('click', toggleLanguage);
    });
    $$('[data-quality-toggle]').forEach(function (button) {
      button.addEventListener('click', cycleQuality);
    });

    /* 快门 */
    el.shutter.addEventListener('click', shoot);

    /* 功能键 */
    $('#fnRow').addEventListener('click', function (e) {
      var b = e.target.closest('.fn');
      if (!b) return;
      var act = b.dataset.act;
      if (act === 'flip') {
        /* 用户主动要镜头：解除导入锁定，这次的 getUserMedia 结果可以生效 */
        state.sourceLock = false;
        if (state.live) startCamera(state.facing === 'user' ? 'environment' : 'user');
        else startCamera(state.facing).then(function (ok) {
          if (!ok) toast('镜头没能启动 · 可以导入一张底片来冲洗');
        });
      } else if (act === 'timer') {
        prefs.timer = prefs.timer === 0 ? 3 : prefs.timer === 3 ? 10 : 0;
        savePrefs();
        b.setAttribute('aria-pressed', prefs.timer > 0 ? 'true' : 'false');
        updateTimerUi();
        /* 倒计时已经跑起来时把定时切回「关」，应当取消这次拍摄 */
        if (prefs.timer === 0) cancelCountdown();
      } else if (act === 'flash') {
        prefs.flash = (prefs.flash + 1) % 3;
        savePrefs();
        updateFlashUi();
      } else if (act === 'grid') {
        prefs.grid = !prefs.grid;
        savePrefs();
        b.setAttribute('aria-pressed', prefs.grid ? 'true' : 'false');
        el.frameBox.classList.toggle('show-grid', prefs.grid);
      } else if (act === 'date') {
        prefs.date = !prefs.date;
        savePrefs();
        b.setAttribute('aria-pressed', prefs.date ? 'true' : 'false');
      } else if (act === 'sound') {
        prefs.sound = !prefs.sound;
        savePrefs();
        b.setAttribute('aria-pressed', prefs.sound ? 'true' : 'false');
        if (prefs.sound) Sound.play('tick');
      } else if (act === 'grain') {
        prefs.grain = !prefs.grain;
        savePrefs();
        b.setAttribute('aria-pressed', prefs.grain ? 'true' : 'false');
        updateGrainUi();
        if (prefs.sound) Sound.play('tick');
      } else if (act === 'import') {
        pickFile();
      }
    });

    /* 单字符快捷键只在对应控件聚焦时生效（WCAG 2.1.4），不再劫持整个 document */
    var shortcutMap = { flip: 'f', timer: 't', grid: 'g', date: 'd', sound: 'm' };
    Object.keys(shortcutMap).forEach(function (act) {
      var b = $('.fn[data-act="' + act + '"]');
      if (!b) return;
      b.addEventListener('keydown', function (e) {
        if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
        if (e.key && e.key.toLowerCase() === shortcutMap[act]) {
          e.preventDefault();
          b.click();
        }
      });
    });

    /* EV 垂直滚轮：上下拖动 / 鼠标滚轮持续拨动，按 1/3 档吸附 */
    var evDragging = false;
    var evStartY = 0;
    var evStartEv = 0;
    var evLastTick = 0;
    var evTick = function () {
      var now = performance.now();
      if (now - evLastTick > 55) { evLastTick = now; Sound.play('tick'); }
    };
    var setEv = function (v) {
      v = Math.max(-6, Math.min(6, v));
      if (v === state.ev) return;
      state.ev = v;
      updateEv();
      evTick();
    };
    el.evWheel.addEventListener('pointerdown', function (e) {
      e.preventDefault();
      evDragging = true;
      evStartY = e.clientY;
      evStartEv = state.ev;
      el.evWheel.classList.add('is-dragging');
      if (el.evWheel.setPointerCapture) el.evWheel.setPointerCapture(e.pointerId);
      el.evWheel.focus({ preventScroll: true });
    });
    el.evWheel.addEventListener('pointermove', function (e) {
      if (!evDragging) return;
      var steps = Math.round((evStartY - e.clientY) / 12);
      setEv(evStartEv + steps);
    });
    var endEvDrag = function () {
      evDragging = false;
      el.evWheel.classList.remove('is-dragging');
    };
    el.evWheel.addEventListener('pointerup', endEvDrag);
    el.evWheel.addEventListener('pointercancel', endEvDrag);
    el.evWheel.addEventListener('lostpointercapture', endEvDrag);
    el.evWheel.addEventListener('wheel', function (e) {
      e.preventDefault();
      setEv(state.ev + (e.deltaY < 0 ? 1 : -1));
    }, { passive: false });
    el.evWheel.addEventListener('keydown', function (e) {
      var k = e.key, v = state.ev;
      if (k === 'ArrowUp' || k === 'ArrowRight') v += 1;
      else if (k === 'ArrowDown' || k === 'ArrowLeft') v -= 1;
      else if (k === 'PageUp') v += 3;
      else if (k === 'PageDown') v -= 3;
      else if (k === 'Home') v = -6;
      else if (k === 'End') v = 6;
      else return;
      e.preventDefault();
      setEv(v);
    });

    /* 胶卷旋钮 */
    var drag = null;
    function knobCount() {
      return S.Spektra ? S.Spektra.films().length : 0;
    }
    function cycleFilm(step) {
      cycleSpectralFilm(step);
    }
    function jumpFilm(index) {
      if (!S.Spektra) return;
      var list = S.Spektra.films();
      if (!list.length) return;
      var i = ((index % list.length) + list.length) % list.length;
      setFilm(i, { silent: true });
    }
    el.rollKnob.addEventListener('pointerdown', function (e) {
      el.rollKnob.setPointerCapture(e.pointerId);
      /* 每档角度必须跟视觉刻度一致：n 卷时每档 360/n 度 */
      drag = {
        a: angleOf(e), acc: 0, moved: 0, x: e.clientX, y: e.clientY,
        step: Math.PI * 2 / Math.max(1, knobCount())
      };
    });
    el.rollKnob.addEventListener('pointermove', function (e) {
      if (!drag) return;
      var a = angleOf(e);
      var d = a - drag.a;
      while (d > Math.PI) d -= Math.PI * 2;
      while (d < -Math.PI) d += Math.PI * 2;
      drag.a = a;
      drag.acc += d;
      drag.moved += Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y);
      drag.x = e.clientX; drag.y = e.clientY;
      var step = Math.trunc(drag.acc / drag.step);
      if (step) {
        drag.acc -= step * drag.step;
        cycleFilm(step);
      }
    });
    var endDrag = function () {
      if (drag && drag.moved < 6) openLab('films');
      drag = null;
    };
    el.rollKnob.addEventListener('pointerup', endDrag);
    el.rollKnob.addEventListener('pointercancel', function () { drag = null; });
    el.rollKnob.addEventListener('wheel', function (e) {
      e.preventDefault();
      cycleFilm(e.deltaY > 0 || e.deltaX > 0 ? 1 : -1);
    }, { passive: false });
    el.rollKnob.addEventListener('keydown', function (e) {
      var k = e.key;
      if (k === 'ArrowRight' || k === 'ArrowUp') { e.preventDefault(); cycleFilm(1); }
      else if (k === 'ArrowLeft' || k === 'ArrowDown') { e.preventDefault(); cycleFilm(-1); }
      else if (k === 'Home') { e.preventDefault(); jumpFilm(0); }
      else if (k === 'End') { e.preventDefault(); jumpFilm(knobCount() - 1); }
      else if (k === 'Enter' || k === ' ') { e.preventDefault(); openLab('films'); }
    });

    el.canister.addEventListener('click', function () { openLab('films'); });
    el.canister.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openLab('films');
      }
    });

    /* 回卷 */
    $('#rewind').addEventListener('click', function () {
      rewind();
    });

    /* 图库 */
    el.filmList.addEventListener('click', function (e) {
      var b = e.target.closest('.film-load');
      if (!b) return;
      var li = b.closest('.film-card');
      setFilm(Number(li.dataset.index));
      closeLab();
    });

    /* 相纸选择 */
    if (el.paperList) {
      el.paperList.addEventListener('click', function (e) {
        var b = e.target.closest('.film-load');
        if (!b) return;
        var li = b.closest('.film-card');
        setPaper(Number(li.dataset.index));
      });
    }

    el.frames.addEventListener('click', function (e) {
      var b = e.target.closest('.shot-open');
      if (!b) return;
      var id = b.closest('.shot').dataset.id;
      if (state.managing) { toggleSelect(id); return; }
      openLightbox(id);
    });

    $('#peek').addEventListener('click', function () { openLab('album'); });
    $('#openFilms').addEventListener('click', function () { openLab('films'); });
    $('#sheetClose').addEventListener('click', closeLab);
    /* 用 pointerdown 而不是 click：触摸 tap 旋钮时，抽屉在 pointerup 才打开，
       随后同一手势合成的 click 会命中刚出现的 scrim；click 关闭会把抽屉瞬间关掉。
       只有真正从 scrim 上按下（pointerdown）才关闭，天然过滤掉这种合成 click。 */
    el.scrim.addEventListener('pointerdown', closeLab);
    $('#tabFilms').addEventListener('click', function () { setTab('films'); });
    $('#tabPaper').addEventListener('click', function () { setTab('paper'); });
    $('#tabAlbum').addEventListener('click', function () { setTab('album'); });

    /* 标签页键盘：左右 / Home / End 切换，焦点跟随（ARIA tabs 模式） */
    $('.lab-tabs').addEventListener('keydown', function (e) {
      var k = e.key;
      if (k !== 'ArrowLeft' && k !== 'ArrowRight' && k !== 'Home' && k !== 'End') return;
      e.preventDefault();
      var tabs = [$('#tabFilms'), $('#tabPaper'), $('#tabAlbum')];
      var names = ['films', 'paper', 'album'];
      var cur = tabs.indexOf(document.activeElement);
      if (cur < 0) cur = 0;
      var next = k === 'Home' ? 0 : k === 'End' ? tabs.length - 1 :
        k === 'ArrowRight' ? (cur + 1) % tabs.length : (cur - 1 + tabs.length) % tabs.length;
      setTab(names[next]);
      tabs[next].focus();
    });
    $('#albumImport').addEventListener('click', pickFile);
    el.albumManage.addEventListener('click', function () { setManaging(!state.managing); });
    el.batchAll.addEventListener('click', toggleAll);
    el.batchSave.addEventListener('click', batchSave);
    el.batchDelete.addEventListener('click', batchDelete);
    el.fileInput.addEventListener('change', function () {
      if (el.fileInput.files && el.fileInput.files[0]) onFile(el.fileInput.files[0]);
    });
    /* 桌面拖拽导入：阻止浏览器直接打开文件，走同一套导入流程 */
    document.addEventListener('dragover', function (e) {
      e.preventDefault();
    });
    document.addEventListener('drop', function (e) {
      e.preventDefault();
      var file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) onFile(file);
    });
    $('#vfRetry').addEventListener('click', function () {
      state.importHint = false;
      state.sourceLock = false;
      startCamera(state.facing);
    });
    $('#vfImport').addEventListener('click', function () {
      state.importHint = false;
      pickFile();
    });

    /* 灯箱 */
    el.lightbox.addEventListener('click', function (e) {
      var b = e.target.closest('[data-act]');
      if (!b) {
        /* 点灯箱外的遮罩也能关闭；小屏上不必先滚到底部找“关闭” */
        if (e.target === el.lightbox) el.lightbox.close();
        return;
      }
      var act = b.dataset.act;
      if (act === 'save') saveCurrent();
      else if (act === 'del') deleteCurrent();
      else if (act === 'close') el.lightbox.close();
    });

    /* 原生 dialog 的 Tab 陷阱在部分 WebView 上会把焦点放到 body；
       显式首尾循环，保证灯箱内键盘焦点不逃逸。 */
    el.lightbox.addEventListener('keydown', function (e) {
      if (e.key !== 'Tab' || !el.lightbox.open) return;
      var nodes = $$('button, [href], input, select, textarea, [tabindex]', el.lightbox).filter(function (n) {
        return n !== el.lightbox && !n.disabled && n.getClientRects().length > 0;
      });
      if (!nodes.length) {
        e.preventDefault();
        el.lightbox.focus({ preventScroll: true });
        return;
      }
      var first = nodes[0], last = nodes[nodes.length - 1], a = document.activeElement;
      if (a === el.lightbox) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && (a === first || !el.lightbox.contains(a))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (a === last || !el.lightbox.contains(a))) {
        e.preventDefault();
        first.focus();
      }
    });

    /* Toast 在灯箱打开时被搬进 dialog（原生 dialog 在 top layer，会盖住普通 z-index）；
       关闭后搬回 body，避免它跟着隐藏的 dialog 一起消失 */
    el.lightbox.addEventListener('close', function () {
      lbToken++;
      state.current = null;
      if (lbUrl) {
        try { URL.revokeObjectURL(lbUrl); } catch (e) { /* 忽略 */ }
        lbUrl = null;
      }
      /* 灯箱关闭后恢复抽屉的 modal 语义（抽屉可能仍开着） */
      if (isMobile() && el.lab.classList.contains('open')) setLabDialog(true);
      if (el.toast.parentNode === el.lightbox) document.body.appendChild(el.toast);
      /* 分享面板 / 原生 dialog 关闭后，取景视频也可能被 iOS 挂起 */
      wakePreview();
    });

    el.toast.addEventListener('focusin', function () {
      clearTimeout(toastTimer);
      clearTimeout(toastHideTimer);
      toastHideTimer = null;
      if (!el.toast.hidden) el.toast.classList.add('show');
    });
    el.toast.addEventListener('focusout', function () {
      if (!toastHasFocus()) {
        scheduleToastHide();
      }
    });

    /* 冲印遮罩是全局模态且没有内部控件：Tab 不应逃到 body，结束后再归还焦点 */
    el.processing.addEventListener('keydown', function (e) {
      if (e.key !== 'Tab') return;
      e.preventDefault();
      try { el.processing.focus({ preventScroll: true }); } catch (err) { el.processing.focus(); }
    });

    el.toastUndo.addEventListener('click', function () {
      if (!toastAction) return;
      var fn = toastAction;
      toastAction = null;
      clearTimeout(toastTimer);
      clearTimeout(toastHideTimer);
      toastHideTimer = null;
      el.toast.classList.remove('show');
      el.toast.hidden = true;
      toastMessage = '';
      toastActionLabel = '';
      fn();
      restoreToastFocus();
    });

    /* 移动端抽屉打开时：Tab 焦点在抽屉内循环，配合背景 inert 不逃逸 */
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Tab') return;
      if (!isMobile() || !el.lab.classList.contains('open')) return;
      /* 灯箱是原生 modal dialog，Tab 交给它，不能被抽屉焦点陷阱劫持 */
      if (el.lightbox.open) return;
      var nodes = labFocusables();
      if (!nodes.length) return;
      var first = nodes[0], last = nodes[nodes.length - 1], a = document.activeElement;
      if (e.shiftKey) {
        if (a === first || !el.lab.contains(a)) {
          e.preventDefault();
          last.focus();
        }
      } else if (a === last || !el.lab.contains(a)) {
        e.preventDefault();
        first.focus();
      }
    });

    /* 全局只保留 Esc；单字符快捷键绑定到对应控件，避免劫持整个 document */
    document.addEventListener('keydown', function (e) {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.repeat) return;
      if (e.target && e.target.matches && e.target.matches('input, select, textarea')) return;
      if (el.lightbox.open) return;
      /* 冲印遮罩和手机抽屉都是模态状态：里面的按键不应改到背后的相机设置 */
      if (!el.processing.hidden) return;
      if (isMobile() && el.lab.classList.contains('open')) {
        if (e.key === 'Escape') { e.preventDefault(); closeLab(); }
        return;
      }
      if (e.key === 'Escape') closeLab();
    });

    /* 尺寸变化 */
    var rt = null;
    window.addEventListener('resize', function () {
      clearTimeout(rt);
      rt = setTimeout(function () {
        syncViewportMode();
        layoutPreview();
      }, 180);
    });
    window.addEventListener('orientationchange', function () {
      setTimeout(function () {
        syncViewportMode();
        layoutPreview();
      }, 300);
    });

    document.addEventListener('visibilitychange', function () {
      state.running = !document.hidden;
      if (!document.hidden) wakePreview();
    });
    window.addEventListener('pageshow', wakePreview);
    window.addEventListener('focus', function () {
      if (!document.hidden) wakePreview();
    });
  }

  function angleOf(e) {
    var r = el.rollKnob.getBoundingClientRect();
    return Math.atan2(e.clientY - (r.top + r.height / 2), e.clientX - (r.left + r.width / 2));
  }

  /* 切换语言不重载页面：保留照片、撤销回调、焦点和正在进行的异步操作。 */
  function applyLocalizedState() {
    paintCurrentFilm();
    renderFilmList();
    renderPaperList();
    setSpectralStatus(state.spectralStatus || '正在载入…');
    paintAlbum(state.shots);
    updateFlashUi();
    updateTimerUi();
    updateGrainUi();
    if (!el.notice.hidden) el.noticeText.textContent = t(state.noticeText);
    if (!el.processing.hidden) {
      el.procTitle.textContent = t(state.procTitle);
      el.procNote.textContent = t(state.procNote);
    }
    if (!el.toast.hidden) {
      el.toastText.textContent = t(toastMessage);
      if (toastActionLabel) el.toastUndo.textContent = t(toastActionLabel);
    }
    if (el.lightbox.open && state.current) paintLightbox(state.current);
    updateQualityUi();
    state.dirty = true;
    layoutPreview();
    refreshPreview();
  }

  function toggleLanguage() {
    prefs.lang = prefs.lang === 'en' ? 'zh-CN' : 'en';
    savePrefs();
    I18N.setLanguage(prefs.lang);
    applyLocalizedState();
  }

  /* ======================================================================
     启动
     ====================================================================== */
  function init() {
    I18N.setLanguage(prefs.lang);
    applyQuality();
    updateOpenFilmsPopup();
    renderFilmList();
    renderPaperList();
    el.frameBox.classList.toggle('show-grid', prefs.grid);
    setPressed('grid', prefs.grid);
    setPressed('date', prefs.date);
    setPressed('sound', prefs.sound);
    setPressed('grain', prefs.grain);
    updateGrainUi();
    setPressed('timer', prefs.timer > 0);
    updateFlashUi();
    updateTimerUi();
    updateEv();
    updateCounter();
    setTab('films');

    bindControls();
    /* 光谱模拟是唯一的色彩引擎：等首屏稳定后开始载入，避免阻塞取景 */
    setTimeout(loadSpectral, 0);
    var storageWarned = false;
    function warnNoStorage() {
      if (storageWarned) return;
      storageWarned = true;
      toast('存储不可用：拍摄的照片只在本次会话');
    }
    Store.onPersistentChange = warnNoStorage;
    if (!Store.persistent) setTimeout(warnNoStorage, 1200);
    refreshAlbum();
    layoutPreview();
    /* 字体或首屏布局可能晚于 DOMContentLoaded 稳定，再量两次取景框 */
    window.addEventListener('load', layoutPreview);
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(layoutPreview).catch(function () {});
    }
    /* 滚动条出现/抽屉/侧栏等布局变化不一定触发 resize；监听取景框自身，
       避免预览画布尺寸停留在旧布局上导致拉伸/发虚 */
    if (window.ResizeObserver) {
      new ResizeObserver(function () { layoutPreview(); }).observe(el.frameBox);
    }
    requestAnimationFrame(loop);
    /* 空闲时预热成片管线：首屏已少创建一次 WebGL 上下文，首次拍照不必现场编译 5 个 shader */
    if (window.requestIdleCallback) {
      window.requestIdleCallback(function () { getGpuDevelop(); }, { timeout: 2500 });
    } else {
      setTimeout(function () { getGpuDevelop(); }, 1500);
    }

    startCamera('environment').then(function (ok) {
      if (ok) return;
      /* 用户已经在导入底片（或已有画面）时不弹失败提示，也不再挂重试 */
      if (state.source !== 'none' || state.sourceLock) return;
      toast(window.isSecureContext
        ? '镜头没能启动 · 点取景窗上的「导入底片」'
        : '手机浏览器只允许 HTTPS 调用镜头 · 也可以导入一张底片');
      armCameraRetry();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
