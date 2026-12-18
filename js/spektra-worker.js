/* SPOOLO · 光谱 LUT / CPU 成片 Worker
 * ---------------------------------------------------------------------------
 * 只搬运两件重活，不引入任何构建步骤：
 *   - 33³ 光谱 LUT 烘焙（spektra.js）
 *   - CPU 成片逐像素循环（films.js 的 render）
 * Worker 不可用或被 file:// 安全策略拦截时，主线程会自动回退，功能不丢。
 * ---------------------------------------------------------------------------
 */
(function () {
  'use strict';
  /* spektra.js / films.js 的 IIFE 依赖 window；Worker 里先把 window 指向 self。
     个别引擎不允许写 window，下面的脚本 IIFE 也支持回退到 self。 */
  try { self.window = self; } catch (e) { /* 忽略 */ }
  importScripts('spektra.js?v=1.29.3', 'films.js?v=1.29.3');

  var S = self.SPOOLO;

  self.onmessage = function (e) {
    var m = e.data || {};
    try {
      if (m.type === 'init') {
        S.Spektra.setData(m.data);
        self.postMessage({ type: 'ready', ok: true });
        return;
      }
      if (m.type === 'bake') {
        var lut = S.Spektra.bake(m.filmId, m.paperId, m.size || 33);
        self.postMessage({ type: 'result', id: m.id, lut: lut }, [lut.data.buffer, lut.atlas.buffer]);
        return;
      }
      if (m.type === 'render') {
        var data = new Uint8ClampedArray(m.data);
        S.render(data, m.w, m.h, m.film, m.opts);
        self.postMessage({ type: 'result', id: m.id, data: data.buffer }, [data.buffer]);
        return;
      }
    } catch (err) {
      if (m.type === 'init') {
        self.postMessage({ type: 'ready', ok: false });
      } else {
        self.postMessage({ type: 'error', id: m.id, message: String(err && err.message || err) });
      }
    }
  };
})();
