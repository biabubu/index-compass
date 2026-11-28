/**
 * 镜面高光跟随
 *
 * 对应 SpecularButton 的 aim()：高光点落在「边缘离光标最近的那一段」。
 * 这里只算一个圆心角交给 CSS 的 conic-gradient，不涉及 WebGL。
 *
 * 只点亮光标所在的那一个元素——不做邻近泛光。
 * 按钮成排摆放时，邻近泛光会让相邻按钮的边缘一起亮，边界上串成一排光弧。
 */
(function () {
  'use strict';

  var SELECTOR = [
    '.icon-btn',
    '.text-btn',
    '.btn',
    '.tool-group button',
    '.group-tabs button',
    '.zoom-reset',
    '.chip',
    '.chip-x',
    '.row-x',
    '.pk-item',
    '.sr-item',
    '.switch',
    '.clear-search',
  ].join(',');

  var active = null;
  var raf = 0;
  var lastEvent = null;

  function dim(el) {
    if (el) el.style.setProperty('--sb-l', '0');
  }

  function tick() {
    raf = 0;
    var e = lastEvent;
    if (!e) return;

    var el = e.target instanceof Element ? e.target.closest(SELECTOR) : null;
    if (el !== active) {
      dim(active);
      active = el;
    }
    if (!el) return;

    var r = el.getBoundingClientRect();
    if (!r.width || !r.height) return;
    var cx = r.left + r.width / 2;
    var cy = r.top + r.height / 2;
    // conic-gradient 的 0deg 在正上方、顺时针增大
    var deg = (Math.atan2(e.clientX - cx, cy - e.clientY) * 180) / Math.PI;
    if (deg < 0) deg += 360;
    el.style.setProperty('--sb-a', deg.toFixed(1));
    el.style.setProperty('--sb-l', '1');
  }

  document.addEventListener(
    'pointermove',
    function (e) {
      lastEvent = e;
      if (!raf) raf = requestAnimationFrame(tick);
    },
    { passive: true }
  );

  function reset() {
    dim(active);
    active = null;
    lastEvent = null;
  }

  document.documentElement.addEventListener('mouseleave', reset);
  window.addEventListener('blur', reset);
})();
