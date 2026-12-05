'use strict';

/* ============================================================
   指数罗盘 · 多指数走势叠加对比
   ============================================================ */

const COLORS = [
  '#6c8cff', '#ff6b81', '#3ddc97', '#ffb547', '#b18cff',
  '#35d0e0', '#ff7ac6', '#b6e64a', '#ff8a4c', '#8b9cff',
  '#2ee6c5', '#ff5fa2', '#c9a6ff', '#4fc3f7', '#e0c068',
  '#ff9e9e', '#4dd0b0', '#c08a5e', '#a9a9ff', '#9ccc65',
];

const STORAGE_KEY = 'indexcompass.v1';
const RANGE_LABEL = {
  '1m': '近1月', '3m': '近3月', '6m': '近6月', ytd: '今年以来',
  '1y': '近1年', '3y': '近3年', '5y': '近5年', '10y': '近10年', '20y': '近20年', max: '全部历史',
};

const state = {
  groups: [],
  presetMap: new Map(),
  defaults: [],
  maxSeries: 20,
  selected: [],
  meta: {},
  colors: {},
  hidden: new Set(),
  range: 'ytd',
  mode: 'norm',
  view: 'trend',
  gran: 'day',
  loadDays: null,   // 当前已加载的自然日跨度，0 = 全量
  hasMore: false,   // 上游是否还有更早的数据
  earliest: null,   // 已加载数据的最早一天
  latest: null,
  log: false,
  win: { i0: 0, i1: 0 },
  winStats: new Map(),
  winBase: new Map(),
  winCorr: new Map(),
  sortKey: null,
  sortDir: -1,
  data: null,
  activeGroup: 'all',
  searchResults: [],
  searchHl: -1,
};

let chart = null;
let reqSeq = 0;
let loadingEl = null;

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

/* ---------- 持久化 ---------- */
function writeUrlState() {
  const p = new URLSearchParams();
  p.set('ids', state.selected.join(','));
  p.set('range', state.range);
  p.set('mode', state.mode);
  if (state.view !== 'trend') p.set('view', state.view);
  if (state.gran !== 'day') p.set('gran', state.gran);
  if (state.log) p.set('log', '1');
  try {
    history.replaceState(null, '', '?' + p.toString());
  } catch (e) {
    /* 忽略 */
  }
}

function readUrlState() {
  const p = new URLSearchParams(location.search);
  let touched = false;
  const ids = p.get('ids');
  if (ids) {
    state.selected = ids.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 20);
    touched = true;
  }
  const r = p.get('range');
  if (r && RANGE_LABEL[r]) {
    state.range = r;
    touched = true;
  }
  const m = p.get('mode');
  if (m && ['norm', 'pct', 'raw', 'rel'].includes(m)) {
    state.mode = m;
    touched = true;
  }
  if (p.get('gran') === 'month') {
    state.gran = 'month';
    touched = true;
  }
  const vw = p.get('view');
  if (vw === 'scatter') {
    state.view = 'scatter';
    touched = true;
  }
  if (p.get('log') === '1') {
    state.log = true;
    touched = true;
  }
  return touched;
}

function saveState() {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        selected: state.selected,
        meta: state.meta,
        colors: state.colors,
        range: state.range,
        mode: state.mode,
        view: state.view,
        gran: state.gran,
        log: state.log,
      })
    );
  } catch (e) {
    /* 忽略存储失败 */
  }
  writeUrlState();
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return false;
    const s = JSON.parse(raw);
    if (!Array.isArray(s.selected)) return false;
    state.selected = s.selected.slice(0, 20);
    state.meta = s.meta || {};
    state.colors = s.colors || {};
    if (RANGE_LABEL[s.range]) state.range = s.range;
    if (['norm', 'pct', 'raw', 'rel'].includes(s.mode)) state.mode = s.mode;
    if (['trend', 'scatter'].includes(s.view)) state.view = s.view;
    if (['day', 'month'].includes(s.gran)) state.gran = s.gran;
    state.log = !!s.log;
    return true;
  } catch (e) {
    return false;
  }
}

/* ---------- 颜色 ---------- */
function assignColor(id) {
  if (state.colors[id] !== undefined) return state.colors[id];
  const used = new Set(Object.values(state.colors));
  let slot = 0;
  while (used.has(slot) && slot < COLORS.length) slot++;
  state.colors[id] = slot % COLORS.length;
  return state.colors[id];
}

function colorOf(id) {
  const slot = state.colors[id];
  return COLORS[slot === undefined ? 0 : slot % COLORS.length];
}

/* ---------- 工具 ---------- */
function fmt(v, digits = 2) {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  return Number(v).toLocaleString('zh-CN', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function fmtPct(v, digits = 2) {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  const s = (v * 100).toFixed(digits);
  return (v > 0 ? '+' : '') + s + '%';
}

function signClass(v) {
  if (v === null || v === undefined || Number.isNaN(v)) return 'flat';
  if (v > 0.00005) return 'up';
  if (v < -0.00005) return 'down';
  return 'flat';
}

function nameOf(id) {
  const p = state.presetMap.get(id);
  if (p) return { name: p.name, code: p.code };
  return state.meta[id] || { name: id, code: id };
}

let toastTimer = null;
function toast(msg) {
  let el = $('#toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.className = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
}

/* ---------- 数据请求 ---------- */
async function fetchJson(url) {
  const res = await fetch(url);
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `请求失败 (${res.status})`);
  return json;
}

function showLoading() {
  if (loadingEl) return;
  loadingEl = document.createElement('div');
  loadingEl.className = 'loading-mask';
  loadingEl.innerHTML = '<div><div class="spinner"></div>加载行情数据…</div>';
  $('.chart-card').appendChild(loadingEl);
}

function hideLoading() {
  if (loadingEl) {
    loadingEl.remove();
    loadingEl = null;
  }
}

/** 日期轴里第一个 >= target 的索引 */
function indexOfDate(dates, target) {
  let lo = 0;
  let hi = dates.length - 1;
  let idx = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (dates[mid] >= target) {
      idx = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return idx;
}

/**
 * 换标的之后按「日期」还原窗口，而不是按索引。
 * 日期轴是所有标的交易日的并集，增删标的会让轴变长，旧索引就指到别的日期了。
 */
function restoreWindow(prev) {
  const d = state.data;
  const n = d.dates.length;
  if (!n || !prev) return false;
  const last = n - 1;
  const i0 = indexOfDate(d.dates, prev.from);
  const i1 = Math.min(last, indexOfDate(d.dates, prev.to));
  if (i1 <= i0) return false;
  const span = i1 - i0;
  const pad = Math.min(span, Math.max(0, prev.pad));
  state.win = { i0, i1: Math.min(last + span, i1 + pad) };
  return true;
}

async function refresh(force = false, quiet = false, resetWindow = false) {
  if (!state.selected.length) {
    state.data = null;
    renderChart();
    renderTable();
    renderChips();
    return;
  }
  // 记住当前窗口（按日期 + 右侧留白槽数）
  const prev = state.data && state.data.dates.length
    ? {
        from: state.data.dates[state.win.i0],
        to: state.data.dates[Math.min(state.win.i1, state.data.dates.length - 1)],
        pad: Math.max(0, state.win.i1 - (state.data.dates.length - 1)),
      }
    : null;

  const days = state.loadDays != null ? state.loadDays : loadDaysFor(state.range);

  const seq = ++reqSeq;
  if (!quiet) showLoading();
  $('#refreshBtn').classList.add('spinning');
  try {
    // 浏览器直连东方财富（接口允许跨域），不再经过后端
    const json = await MarketAPI.fetchChart(state.selected.slice(), days, { force });
    if (seq !== reqSeq) return;

    // 剔除服务端返回失败的标的
    const removable = (json.failed || []).filter((f) => f.removable !== false);
    if (removable.length) {
      const failedIds = removable.map((f) => f.id);
      state.selected = state.selected.filter((id) => !failedIds.includes(id));
      saveState();
      toast(`${failedIds.length} 个标的无数据，已自动移除`);
    } else if (Array.isArray(json.failed) && json.failed.length) {
      // 网络/风控导致的失败：保留选择，只提示本次没取到
      toast(`${json.failed.length} 个标的本轮取数失败，已保留在自选中`);
    }
    // 预计算前值填充，绘图时按窗口切片
    for (const s of json.series) {
      s.filled = ChartStats.fillForward(s.values);
      if (!state.presetMap.has(s.id)) state.meta[s.id] = { name: s.name, code: s.code };
    }
    state.data = json;
    if (json.stale) toast('数据源暂时不可用，当前显示的是本地缓存');
    state.hasMore = !!json.hasMore;
    state.earliest = json.earliest || (json.dates.length ? json.dates[0] : null);
    state.latest = json.latest || (json.dates.length ? json.dates[json.dates.length - 1] : null);
    state.loadDays = days;
    if (resetWindow || !restoreWindow(prev)) {
      // 首次加载（或窗口失效）：按默认区间铺开，再在右侧留白
      applyRangeWindow();
      const span = state.win.i1 - state.win.i0 + 1;
      // 桌面上留白与数据等宽（末端落在正中）；手机屏窄，留白会浪费半屏，只留一小段
      const ratio = window.innerWidth <= 640 ? 0.1 : 1;
      state.win = { i0: state.win.i0, i1: state.win.i1 + Math.round(span * ratio) };
    }
    computeWindow();
    state.hidden = new Set(
      Array.from(state.hidden).filter((id) =>
        json.series.some((s) => s.id === id)
      )
    );
    renderAll();
  } catch (err) {
    if (seq !== reqSeq) return;
    toast(err.message || '加载失败');
    renderChart();
  } finally {
    if (seq === reqSeq) {
      if (!quiet) hideLoading();
      $('#refreshBtn').classList.remove('spinning');
    }
  }
}

/* ---------- 动态背景 ---------- */
const BG_KEY = 'indexcompass.bg';
let bgInstance = null;

// 暗色星空：白色微粒、慢速漂浮，鼠标悬停时整体视差偏移
const BG_OPTIONS = {
  particleColors: ['#dbe5ff'],
  particleCount: 620,
  particleSpread: 15,
  speed: 0.045,
  particleBaseSize: 85,
  cameraDistance: 34,
  glow: 0.4,
  twinkle: 0.3,
  moveParticlesOnHover: true,
  hoverEffect: 'parallax',
  intro: true,
};

function initBackground() {
  const host = $('#bgLayer');
  const btn = $('#bgToggle');
  if (!host || !btn) return;

  // 模块没加载成功（例如不支持 WebGL2）就不显示开关
  if (!window.Particles) {
    btn.hidden = true;
    return;
  }

  const setBtn = (on) => btn.classList.toggle('off', !on);

  const start = () => {
    if (bgInstance) return;
    try {
      bgInstance = window.Particles.create(host, BG_OPTIONS);
    } catch (e) {
      console.warn('动态背景启动失败：', e);
      btn.hidden = true;
    }
  };

  const stop = () => {
    if (!bgInstance) return;
    bgInstance.destroy();
    bgInstance = null;
    host.innerHTML = '';
  };

  const enabled = localStorage.getItem(BG_KEY) !== '0';
  setBtn(enabled);
  if (enabled) start();

  btn.addEventListener('click', () => {
    if (bgInstance) {
      stop();
      localStorage.setItem(BG_KEY, '0');
      setBtn(false);
    } else {
      start();
      if (bgInstance) {
        localStorage.setItem(BG_KEY, '1');
        setBtn(true);
      }
    }
  });

  // 切到后台就暂停，别白烧 GPU
  document.addEventListener('visibilitychange', () => {
    if (!bgInstance) return;
    if (document.hidden) bgInstance.pause();
    else bgInstance.resume();
  });
}

/* ---------- 上下分栏拖动 ---------- */
const SPLIT_KEY = 'indexcompass.tableH';
const MIN_CHART_H = 200;
const MIN_TABLE_H = 120;

/** 图表 + 表格能用的总高度（扣掉工具栏、分隔条、脚注与内边距） */
function splitAvailable() {
  const main = $('.main');
  if (!main) return 0;
  const cs = getComputedStyle(main);
  const padT = parseFloat(cs.paddingTop) || 0;
  const padB = parseFloat(cs.paddingBottom) || 0;
  const toolbar = $('.toolbar');
  const toolbarH = toolbar
    ? toolbar.offsetHeight + (parseFloat(getComputedStyle(toolbar).marginBottom) || 0)
    : 0;
  const splitterH = $('#splitter') ? $('#splitter').offsetHeight : 0;
  const foot = $('.disclaimer');
  const footH = foot ? foot.offsetHeight + (parseFloat(getComputedStyle(foot).marginTop) || 0) : 0;
  return main.clientHeight - padT - padB - toolbarH - splitterH - footH;
}

function setTableHeight(h, persist) {
  const card = $('#tableCard');
  if (!card) return;
  const available = splitAvailable();
  const max = Math.max(MIN_TABLE_H, available - MIN_CHART_H);
  const value = Math.round(Math.max(MIN_TABLE_H, Math.min(max, h)));
  document.documentElement.style.setProperty('--table-h', value + 'px');
  if (persist) {
    try {
      localStorage.setItem(SPLIT_KEY, String(value));
    } catch (e) {
      /* 忽略 */
    }
  }
}

function initSplitter() {
  const splitter = $('#splitter');
  const card = $('#tableCard');
  if (!splitter || !card) return;

  // 恢复上次的表格高度
  const saved = Number(localStorage.getItem(SPLIT_KEY));
  if (saved > 0) setTableHeight(saved, false);

  let drag = null;

  const finish = () => {
    if (!drag) return;
    drag = null;
    splitter.classList.remove('dragging');
    document.body.style.userSelect = '';
    setTableHeight(card.offsetHeight, true);
  };

  splitter.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    splitter.setPointerCapture(e.pointerId);
    drag = { y: e.clientY, h: card.offsetHeight };
    splitter.classList.add('dragging');
    document.body.style.userSelect = 'none';
  });

  splitter.addEventListener('pointermove', (e) => {
    if (!drag) return;
    // 往上拖 = 表格变高
    setTableHeight(drag.h + (drag.y - e.clientY), false);
  });

  splitter.addEventListener('pointerup', finish);
  splitter.addEventListener('pointercancel', finish);

  // 键盘微调
  splitter.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 40 : 12;
    const cur = card.offsetHeight;
    if (e.key === 'ArrowUp') {
      setTableHeight(cur + step, true);
      e.preventDefault();
    } else if (e.key === 'ArrowDown') {
      setTableHeight(cur - step, true);
      e.preventDefault();
    } else if (e.key === 'Home') {
      setTableHeight(MIN_TABLE_H, true);
      e.preventDefault();
    }
  });

  // 窗口变化后重新收口，避免表格把图表挤没
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => setTableHeight(card.offsetHeight, false), 120);
  });
}

/* ---------- 手机端侧栏抽屉 ---------- */
function initSideDrawer() {
  const btn = $('#sideToggle');
  const mask = $('#sideMask');
  const sidebar = $('.sidebar');
  if (!btn || !sidebar) return;

  const close = () => document.body.classList.remove('side-open');
  btn.addEventListener('click', () => document.body.classList.toggle('side-open'));
  if (mask) mask.addEventListener('click', close);
  // 点选标的后自动收起，把屏幕还给图表
  sidebar.addEventListener('click', (e) => {
    if (e.target.closest('.pk-item')) close();
  });
  window.addEventListener('resize', () => {
    if (window.innerWidth > 640) close();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close();
  });
}

/* ---------- 图标指针拖尾 ---------- */
/** 生成一串逐渐变细、变淡的圆弧，跟着指针一起转 */
function initBrandMark() {
  const group = document.querySelector('.brand-mark .bm-sweep');
  if (!group) return;
  const NS = 'http://www.w3.org/2000/svg';
  const R = 17;
  const SEGMENTS = 22;
  const SPAN = 215; // 拖尾覆盖的角度
  const step = SPAN / SEGMENTS;
  const polar = (deg) => {
    const rad = (deg * Math.PI) / 180;
    return { x: 24 + R * Math.sin(rad), y: 24 - R * Math.cos(rad) };
  };

  const frag = document.createDocumentFragment();
  for (let i = SEGMENTS - 1; i >= 0; i--) {
    const p1 = polar(-(i + 1) * step);
    const p2 = polar(-i * step);
    const t = 1 - i / SEGMENTS; // 1 = 紧贴指针，0 = 尾端
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('class', 'bm-tail');
    path.setAttribute(
      'd',
      `M${p1.x.toFixed(2)} ${p1.y.toFixed(2)}A${R} ${R} 0 0 1 ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`
    );
    path.setAttribute('stroke-width', (3.4 * Math.pow(t, 0.55) + 0.6).toFixed(2));
    path.setAttribute('stroke-opacity', (0.92 * Math.pow(t, 1.5)).toFixed(3));
    frag.appendChild(path);
  }
  group.insertBefore(frag, group.firstChild);
}

/* ---------- 渲染：分组标签 ---------- */
function renderGroupTabs() {
  const wrap = $('#groupTabs');
  const tabs = [{ key: 'all', label: '全部' }].concat(
    state.groups.map((g) => ({ key: g.key, label: g.label }))
  );
  wrap.innerHTML = tabs
    .map(
      (t) =>
        `<button data-group="${t.key}" class="${t.key === state.activeGroup ? 'active' : ''}">${t.label}</button>`
    )
    .join('');
  wrap.querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeGroup = btn.dataset.group;
      renderGroupTabs();
      renderPicker();
    });
  });
}

/* ---------- 渲染：指数库 ---------- */
function renderPicker() {
  const wrap = $('#picker');
  let items = [];
  for (const g of state.groups) {
    if (state.activeGroup !== 'all' && g.key !== state.activeGroup) continue;
    for (const it of g.items) items.push({ ...it, group: g.label });
  }

  if (!items.length) {
    wrap.innerHTML = '<div class="empty-state">该分类暂无标的</div>';
    return;
  }

  wrap.innerHTML = items
    .map((it) => {
      const on = state.selected.includes(it.id);
      return `<div class="pk-item ${on ? 'on' : ''}" data-id="${it.id}" data-name="${it.name}" data-code="${it.code}">
        <span class="pk-dot" style="${on ? `background:${colorOf(it.id)};border-color:${colorOf(it.id)}` : ''}"></span>
        <span class="pk-name">${it.name}</span>
        <span class="pk-code">${it.code}</span>
        <span class="pk-add">${on ? '✓' : '+'}</span>
      </div>`;
    })
    .join('');

  wrap.querySelectorAll('.pk-item').forEach((el) => {
    el.addEventListener('click', () => {
      toggleSymbol(el.dataset.id, el.dataset.name, el.dataset.code);
    });
  });

  updateCount();
}

function updateCount() {
  const el = $('#selCount');
  el.textContent = `${state.selected.length} / ${state.maxSeries}`;
  el.classList.toggle('full', state.selected.length >= state.maxSeries);
}

/* ---------- 增删标的 ---------- */
function toggleSymbol(id, name, code) {
  const idx = state.selected.indexOf(id);
  if (idx >= 0) {
    state.selected.splice(idx, 1);
    state.hidden.delete(id);
    saveState();
    renderPicker();
    renderChips();
    refresh();
    return;
  }
  if (state.selected.length >= state.maxSeries) {
    toast(`最多同时叠加 ${state.maxSeries} 个标的，请先移除一个`);
    return;
  }
  state.selected.push(id);
  state.meta[id] = { name, code };
  assignColor(id);
  state.hidden.delete(id);
  saveState();
  renderPicker();
  renderChips();
  refresh();
}

function removeSymbol(id) {
  const idx = state.selected.indexOf(id);
  if (idx < 0) return;
  state.selected.splice(idx, 1);
  state.hidden.delete(id);
  saveState();
  renderPicker();
  renderChips();
  refresh();
}

/* ---------- 渲染：标签条 ---------- */
function renderChips() {
  const wrap = $('#chipBar');
  if (!state.selected.length) {
    wrap.innerHTML = '';
    return;
  }
  const statMap = state.winStats || new Map();

  wrap.innerHTML = state.selected
    .map((id) => {
      const info = nameOf(id);
      const color = colorOf(id);
      const st = statMap.get(id);
      const hidden = state.hidden.has(id);
      const pct = st ? fmtPct(st.ret) : '…';
      return `<div class="chip ${hidden ? 'hidden-series' : ''}" data-id="${id}" title="点击隐藏 / 显示">
        <span class="chip-dot" style="background:${color}"></span>
        <span class="chip-name">${info.name}</span>
        <span class="chip-pct ${st ? signClass(st.ret) : 'flat'}">${pct}</span>
        <button class="chip-x" data-remove="${id}" title="移除">×</button>
      </div>`;
    })
    .join('');

  wrap.querySelectorAll('.chip').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('[data-remove]')) return;
      const id = el.dataset.id;
      if (state.hidden.has(id)) state.hidden.delete(id);
      else state.hidden.add(id);
      renderChips();
      renderChart();
      renderTable();
    });
  });
  wrap.querySelectorAll('[data-remove]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      removeSymbol(btn.dataset.remove);
    });
  });
}

/* ---------- 对数轴取整 ---------- */
// 把数值吸附到 1/2/5 × 10^n 档位，让对数轴的刻度落在整数上
function snapLog(v, dir) {
  const e = Math.floor(Math.log10(v));
  const base = Math.pow(10, e);
  const m = v / base;
  const steps = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
  if (dir < 0) {
    let pick = 1;
    for (const s of steps) if (s <= m) pick = s;
    return pick * base;
  }
  for (const s of steps) if (s >= m) return s * base;
  return 10 * base;
}

/* ---------- 渲染：风险收益散点 ---------- */
function renderScatter() {
  const d = state.data;
  const visible = d.series.filter((s) => !state.hidden.has(s.id));

  const points = visible
    .map((s) => ({ s, st: state.winStats.get(s.id) }))
    .filter((x) => x.st && x.st.vol !== null && x.st.vol !== undefined)
    .map(({ s, st }) => ({
      name: s.name,
      value: [st.vol * 100, st.ret * 100],
      stats: st,
      itemStyle: { color: colorOf(s.id) },
    }));

  if (!points.length) {
    chart.clear();
    chart.setOption({
      graphic: {
        type: 'text',
        left: 'center',
        top: 'middle',
        style: { text: '暂无可绘制的统计数据', fill: '#7c8698', fontSize: 13 },
      },
    });
    return;
  }

  const ys = points.map((p) => p.value[1]);
  // 全为正收益时把纵轴拉到 0，保留盈亏分界线的意义
  const yMin = Math.min(...ys) > 0 ? 0 : null;

  const option = {
    animation: true,
    animationDuration: 380,
    grid: { left: 14, right: 104, top: 24, bottom: 40, containLabel: true },
    xAxis: {
      type: 'value',
      name: '年化波动率',
      nameLocation: 'middle',
      nameGap: 28,
      nameTextStyle: { color: '#7c8698', fontSize: 11 },
      scale: true,
      axisLine: { lineStyle: { color: '#252b3a' } },
      axisTick: { show: false },
      axisLabel: { color: '#7c8698', fontSize: 10.5, formatter: '{value}%' },
      splitLine: { lineStyle: { color: '#1a1f2b' } },
    },
    yAxis: {
      type: 'value',
      scale: true,
      min: yMin,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { color: '#7c8698', fontSize: 10.5, formatter: '{value}%' },
      splitLine: { lineStyle: { color: '#1a1f2b' } },
    },
    tooltip: {
      trigger: 'item',
      confine: true,
      backgroundColor: 'rgba(15,19,28,0.97)',
      borderColor: '#252b3a',
      borderWidth: 1,
      padding: 0,
      textStyle: { color: '#e9edf6', fontSize: 12 },
      extraCssText:
        'box-shadow:0 16px 40px -12px rgba(0,0,0,.75);border-radius:10px;',
      formatter: (p) => {
        const st = p.data.stats;
        const rows = [
          ['区间涨跌', fmtPct(st.ret), signClass(st.ret)],
          ['年化波动', (st.vol * 100).toFixed(1) + '%', ''],
          ['最大回撤', fmtPct(st.mdd), 'down'],
          ['夏普比率', st.sharpe === null ? '—' : st.sharpe.toFixed(2), ''],
        ];
        return (
          `<div class="tt-head">${p.data.name}</div>` +
          rows
            .map(
              ([k, v, c]) =>
                `<div class="tt-row"><span class="tt-name">${k}</span><span class="tt-val ${c}">${v}</span></div>`
            )
            .join('')
        );
      },
    },
    series: [
      {
        type: 'scatter',
        data: points,
        symbolSize: 13,
        itemStyle: { borderColor: '#0b0e14', borderWidth: 1.5 },
        label: {
          show: true,
          formatter: (p) => p.data.name,
          position: 'right',
          color: '#a3aec2',
          fontSize: 10.5,
          distance: 5,
        },
        labelLayout: { hideOverlap: true },
        emphasis: { scale: 1.6, label: { fontWeight: 600 } },
        markLine: {
          silent: true,
          symbol: 'none',
          animation: false,
          lineStyle: { color: '#3a4256', width: 1, type: 'dashed' },
          label: { show: false },
          data: [{ yAxis: 0 }],
        },
      },
    ],
  };

  // 先清空画布再重绘：窗口切换/隐藏序列时点数和形状变化大，
  // 增量重绘的脏矩形会漏擦上一帧的折线，留下横穿曲线的直线残影
  chart.clear();
  chart.setOption(option, { notMerge: true });

  const zr = $('#zoomReset');
  if (zr) zr.hidden = true;

  $('#chartTitle').textContent = `风险收益分布 · ${RANGE_LABEL[state.range] || ''}`;
  $('#chartSub').textContent = `${visible.length} 个标的 · ${d.dates[state.win.i0]} → ${d.dates[state.win.i1]} · 横轴年化波动率，纵轴区间涨跌`;
  $('#chartFoot').innerHTML = [
    '左上角＝低波动高收益（性价比高）',
    '右下角＝高波动低收益',
    '虚线为盈亏分界',
  ]
    .map((t) => `<span>${t}</span>`)
    .join('');
}

/* ---------- 图表横向缩放交互 ---------- */
/* ---------- 观察窗口 ---------- */
// 顶部按钮决定窗口有多宽（也就是曲线的精度），窗口本身可以沿全部历史左右拖动。
/**
 * 区间对应的「加载天数」= 区间本身 + 左侧余量。
 * 只取可视区间会一拖就断，留一段余量既能保证拖动顺滑，又不会把二十年历史全推下来。
 */
function loadDaysFor(range) {
  if (range === 'max') return 0; // 0 = 不限制，取全量
  let spanDays;
  if (range === 'ytd') {
    const now = new Date();
    spanDays = Math.ceil((Date.now() - Date.UTC(now.getFullYear(), 0, 1)) / 86400000) + 1;
  } else {
    spanDays = RANGE_DAYS[range] || 366;
  }
  const margin = Math.min(1825, Math.max(365, spanDays));
  return Math.ceil(spanDays + margin);
}

const RANGE_DAYS = {
  '1m': 31, '3m': 92, '6m': 183,
  '1y': 366, '3y': 1096, '5y': 1826,
  '10y': 3653, '20y': 7306,
};
const MAX_RENDER_POINTS = 1400;
const MIN_WINDOW_DAYS = 10; // 滚轮最多缩到 10 个交易日，再细就没有意义了

function isoOf(t) {
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(
    t.getDate()
  ).padStart(2, '0')}`;
}

/** 把区间档位换算成窗口索引范围，右端贴住最新一天 */
function rangeToWindow(range) {
  const d = state.data;
  const n = d.dates.length;
  if (n < 2) return { i0: 0, i1: Math.max(0, n - 1) };
  if (range === 'max') return { i0: 0, i1: n - 1 };

  const lastStr = d.dates[n - 1];
  let targetStr;
  if (range === 'ytd') {
    targetStr = `${lastStr.slice(0, 4)}-01-01`;
  } else {
    const days = RANGE_DAYS[range] || 366;
    targetStr = isoOf(new Date(Date.parse(lastStr) - days * 86400000));
  }

  let lo = 0;
  let hi = n - 1;
  let idx = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (d.dates[mid] >= targetStr) {
      idx = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  if (idx >= n - 1) idx = Math.max(0, n - 2);
  return { i0: idx, i1: n - 1 };
}

/**
 * 按当前精度档位重设窗口。
 * keepRight=true 时保留右端位置：正在看 2015 年，从「1年」切到「3月」
 * 应该停在 2015 年那三个月，而不是跳回今天。
 */
function applyRangeWindow(keepRight) {
  const w = rangeToWindow(state.range);
  if (!keepRight || !state.data) {
    state.win = w;
    return;
  }
  const n = state.data.dates.length;
  const span = w.i1 - w.i0;
  const i1 = Math.min(state.win.i1, n - 1);
  const i0 = Math.max(0, i1 - span);
  state.win = { i0, i1 };
}

/** 拖/缩到已加载区间左端时，翻倍补载更早的历史 */
let extendTimer = null;
function maybeExtend() {
  if (!state.data || !state.data.dates.length) return;
  if (!state.hasMore) return; // 上游已经没有更早的数据
  if (state.win.i0 > 2) return;
  clearTimeout(extendTimer);
  extendTimer = setTimeout(() => {
    const cur = state.loadDays || loadDaysFor(state.range) || 366;
    state.loadDays = Math.min(40000, Math.max(cur * 2, cur + 730));
    refresh(false, true);
  }, 220);
}

/** 按当前窗口重算统计指标与相关性 */
function computeWindow() {
  const d = state.data;
  const stats = new Map();
  const base = new Map();
  const corr = new Map();
  state.winStats = stats;
  state.winBase = base;
  state.winCorr = corr;
  if (!d || !d.dates.length) return;

  const { i0, i1 } = state.win;
  for (const s of d.series) {
    const st = ChartStats.computeStats(d.dates, s.values, i0, i1);
    stats.set(s.id, st);
    base.set(s.id, st ? st.first : null);
  }

  const bench = d.series[0];
  if (bench) {
    const br = ChartStats.windowReturns(bench.values, i0, i1);
    for (const s of d.series) {
      if (s.id === bench.id) {
        corr.set(s.id, 1);
      } else {
        corr.set(s.id, ChartStats.corrOfReturns(br, ChartStats.windowReturns(s.values, i0, i1)));
      }
    }
  }
}

/** 移动窗口（拖动与切换区间都走这里） */
function setWindow(i0, i1, opts = {}) {
  const d = state.data;
  if (!d) return;
  const n = d.dates.length;
  const span = Math.max(1, Math.round(i1 - i0));
  // 右端最多越过最新一天一个窗口宽，数据末端最左可以拖到屏幕正中
  const maxB = n - 1 + span;
  let a = Math.max(0, Math.round(i0));
  let b = Math.min(Math.round(i1), maxB);
  if (b <= a) b = Math.min(maxB, a + 1);
  if (b - a > span) a = b - span;
  state.win = { i0: a, i1: b };
  computeWindow();
  if (opts.defer) return;
  renderChart();
  if (!opts.chartOnly) {
    renderChips();
    renderTable();
  }
}

/** 当前窗口宽度最接近哪个精度档位，差太多就返回 null（自定义） */
function matchedRangeKey() {
  const d = state.data;
  if (!d || !d.dates.length) return state.range;
  // 用「实际有数据的跨度」比对，右侧留白不参与
  const last = d.dates.length - 1;
  const span = Math.min(state.win.i1, last) - state.win.i0;
  let best = null;
  let bestDiff = Infinity;
  for (const key of Object.keys(RANGE_LABEL)) {
    const w = rangeToWindow(key);
    const s2 = w.i1 - w.i0;
    const diff = Math.abs(s2 - span) / Math.max(1, s2);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = key;
    }
  }
  return bestDiff <= 0.12 ? best : null;
}

/** 同步顶部按钮高亮与标题（滚轮缩放到自定义宽度时按钮全部熄灭） */
function syncRangeUI() {
  const key = matchedRangeKey();
  state.matchedRange = key;
  $$('#rangeGroup button').forEach((b) =>
    b.classList.toggle('active', b.dataset.range === key)
  );
  return key;
}

function atLatest() {
  const d = state.data;
  if (!d) return true;
  return state.win.i1 === d.dates.length - 1;
}

function goLatest() {
  const d = state.data;
  if (!d) return;
  const span = state.win.i1 - state.win.i0;
  setWindow(d.dates.length - 1 - span, d.dates.length - 1);
}

/** 窗口索引对应的日期；越过最新一天时取最后一天 */
function dateAt(i) {
  const d = state.data;
  if (!d || !d.dates.length) return '';
  const last = d.dates.length - 1;
  return d.dates[Math.max(0, Math.min(i, last))];
}

function updateChartSub() {
  const el = $('#chartSub');
  const d = state.data;
  if (!el || !d || !d.dates || !d.dates.length) return;
  if (state.view !== 'trend') return;
  const { i0, i1 } = state.win;
  const base = state.chartSubBase || '';
  const padded = i1 > d.dates.length - 1;
  const suffix = padded ? ' · 右侧留白' : atLatest() ? '' : ' · 历史区间';
  el.textContent = `${base} · ${dateAt(i0)} → ${dateAt(i1)}${suffix}`;
}

/** 右下角「回到最新」：窗口不在最右端时才出现 */
function updateLatestBtn() {
  const btn = $('#zoomReset');
  if (!btn) return;
  if (state.view !== 'trend' || !state.data || atLatest()) {
    btn.hidden = true;
    return;
  }
  btn.hidden = false;
  btn.textContent = '↦ 回到最新';
}

/* ---------- 拖动平移 ---------- */
function initPanControls() {
  const el = chart.getDom();
  let drag = null;
  let rafPending = false;
  let wheelTimer = null;

  const scheduleChart = () => {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      renderChart();
    });
  };

  // 滚轮：横向缩放窗口，以光标所在位置为锚点
  el.addEventListener(
    'wheel',
    (e) => {
      if (state.view !== 'trend' || !state.data) return;
      e.preventDefault();
      const d = state.data;
      const n = d.dates.length;
      const { i0, i1 } = state.win;
      const span = i1 - i0;
      const dy = Math.max(-300, Math.min(300, e.deltaY || 0));
      if (!dy) return;

      const factor = Math.exp(dy * 0.0018);
      let newSpan = Math.round(span * factor);
      newSpan = Math.max(MIN_WINDOW_DAYS, Math.min(n - 1, newSpan));
      if (newSpan === span) return;

      const rect = el.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / (rect.width || 1)));
      const anchor = i0 + span * ratio;
      let a = Math.round(anchor - newSpan * ratio);
      const maxA = n - 1 + Math.floor(newSpan / 2) - newSpan;
      a = Math.max(0, Math.min(Math.max(maxA, 0), a));

      state.win = { i0: a, i1: a + newSpan };
      computeWindow();
      syncRangeUI();
      scheduleChart();
      // 标签与表格在缩放停下后再刷，避免每帧重排
      clearTimeout(wheelTimer);
      wheelTimer = setTimeout(() => {
        renderChips();
        renderTable();
        maybeExtend();
      }, 140);
    },
    { passive: false, capture: true }
  );

  // 用 pointer 事件而不是 mouse：触屏拖拽不会触发 mouse 事件
  el.addEventListener(
    'pointerdown',
    (e) => {
      if (state.view !== 'trend' || !state.data) return;
      if (e.button !== 0 && e.button !== 1) return;
      drag = { x: e.clientX, i0: state.win.i0, i1: state.win.i1, w: el.clientWidth || 1 };
      if (e.button === 1) {
        e.preventDefault();
        e.stopPropagation();
      }
      if (e.pointerType === 'touch') el.setPointerCapture(e.pointerId);
      el.style.cursor = 'grabbing';
    },
    true
  );

  // 系统抢走手势（比如判定为滚动）时，干净地结束拖动
  el.addEventListener('pointercancel', () => {
    drag = null;
    el.style.cursor = '';
  });

  window.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (e.pointerType === 'mouse') e.preventDefault();
    const d = state.data;
    const n = d.dates.length;
    const span = drag.i1 - drag.i0;
    if (span >= n - 1) return; // 窗口已经是全部历史，无处可拖
    const dx = e.clientX - drag.x;
    const shift = Math.round((-dx / drag.w) * span);
    // 允许 i0 越过「窗口贴住最新」的位置，最多再往前半个窗口，形成右侧留白
    const maxI0 = n - 1; // i0 最多推到最新一天，此时数据末端落在正中
    let i0 = drag.i0 + shift;
    i0 = Math.max(0, Math.min(maxI0, i0));
    if (i0 === state.win.i0) return;
    setWindow(i0, i0 + span, { defer: true });
    scheduleChart();
  });

  window.addEventListener('pointerup', (e) => {
    if (!drag) return;
    if (e.button !== 0 && e.button !== 1) return;
    drag = null;
    el.style.cursor = '';
    // 拖动结束后统一刷新图表、标签与表格
    renderChart();
    renderChips();
    renderTable();
    updateChartSub();
    updateLatestBtn();
    maybeExtend();
  });

  el.addEventListener(
    'auxclick',
    (e) => {
      if (e.button === 1) e.preventDefault();
    },
    true
  );

  // 双击回到最新
  el.addEventListener(
    'dblclick',
    () => {
      if (state.view === 'trend') goLatest();
    },
    true
  );

  const btn = $('#zoomReset');
  if (btn) btn.addEventListener('click', goLatest);
}

/* ---------- 取值与钉标 ---------- */
function hexToRgba(hex, alpha) {
  const v = String(hex).replace('#', '');
  const full = v.length === 3 ? v.split('').map((c) => c + c).join('') : v;
  const n = parseInt(full, 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

/** 按当前展示模式换算某个全局索引的显示值 */
function displayValueAt(s, gi, bench) {
  const v = s.filled ? s.filled[gi] : s.values[gi];
  if (v === null || v === undefined) return null;
  const base = state.winBase.get(s.id);
  if (!base) return null;
  switch (state.mode) {
    case 'norm':
      return (v / base) * 100;
    case 'pct':
      return (v / base - 1) * 100;
    case 'raw':
      return v;
    case 'rel': {
      if (!bench || s.id === bench.id) return 100;
      const bv = bench.filled ? bench.filled[gi] : bench.values[gi];
      const bb = state.winBase.get(bench.id);
      if (bv === null || bv === undefined || !bb) return null;
      return (v / base) / (bv / bb) * 100;
    }
    default:
      return v;
  }
}

/** 当前视口下一天占多少像素，太窄就按月聚合 */
function pickGranularity() {
  if (state.gran === 'month') return 'month';
  const r = state.lastRender;
  if (!r || !r.n || !chart) return 'day';
  const pxPerPoint = chart.getWidth() / r.n;
  return pxPerPoint < 1.2 ? 'month' : 'day';
}

/** 该标的某个全局索引的上一个有效收盘价 */
function prevClose(s, gi) {
  for (let i = gi - 1; i >= 0 && i > gi - 15; i--) {
    const v = s.values[i];
    if (v !== null && v !== undefined && v > 0) return v;
  }
  return null;
}

/** 月度涨跌：当月最后一个收盘 / 上月最后一个收盘 */
function monthChange(s, dateStr) {
  const key = dateStr.slice(0, 7);
  const dates = state.data.dates;
  let monthLast = null;
  let prevLast = null;
  for (let i = 0; i < dates.length; i++) {
    const v = s.values[i];
    if (v === null || v === undefined) continue;
    const k = dates[i].slice(0, 7);
    if (k < key) prevLast = v;
    else if (k === key) monthLast = v;
    else break;
  }
  if (monthLast === null || prevLast === null || prevLast <= 0) return null;
  return monthLast / prevLast - 1;
}

function clearPin() {
  state.pin = null;
  const layer = $('#pinLayer');
  if (layer) layer.innerHTML = '';
}

/** 把钉标画到当前窗口对应位置；窗口一变就跟着重算 */
function renderPin() {
  const layer = $('#pinLayer');
  const card = $('.chart-card');
  if (!layer || !card) return;
  layer.innerHTML = '';
  const pin = state.pin;
  const r = state.lastRender;
  if (!pin || !r || !r.dates || !chart || state.view !== 'trend') return;

  const local = r.dates.indexOf(pin.date);
  if (local < 0) return;
  const x = chart.convertToPixel({ xAxisIndex: 0 }, local);
  if (x === null || x === undefined || !Number.isFinite(x)) return;

  const gi = r.gIdx ? r.gIdx[local] : r.i0 + local;
  const bench = state.data.series[0];
  const visible = state.data.series.filter((s) => !state.hidden.has(s.id));
  if (!visible.length) return;

  const chartRect = chart.getDom().getBoundingClientRect();
  const cardRect = card.getBoundingClientRect();
  const offX = chartRect.left - cardRect.left;
  const offY = chartRect.top - cardRect.top;
  const chartH = chartRect.height;
  const chartW = chartRect.width;
  const monthMode = pin.gran === 'month';
  const W = 148; // 卡片与日期头同宽

  // 竖线
  const line = document.createElement('div');
  line.className = 'pin-line';
  line.style.left = offX + x + 'px';
  line.style.top = offY + 6 + 'px';
  line.style.height = Math.max(0, chartH - 12) + 'px';
  layer.appendChild(line);

  // 每个可见指数在自己那条曲线上的交点
  const rows = [];
  for (const s of visible) {
    const val = displayValueAt(s, gi, bench);
    if (val === null) continue;
    const py = chart.convertToPixel({ yAxisIndex: 0 }, val);
    if (!Number.isFinite(py)) continue;
    rows.push({ s, py });
  }
  if (!rows.length) return;

  // 交点圆点
  for (const row of rows) {
    const d = document.createElement('div');
    d.className = 'pin-dot';
    d.style.left = offX + x + 'px';
    d.style.top = offY + row.py + 'px';
    const color = colorOf(row.s.id);
    d.style.background = color;
    d.style.boxShadow = `0 0 0 3px ${hexToRgba(color, 0.18)}`;
    layer.appendChild(d);
  }

  // 日期头固定在竖线顶端
  const head = document.createElement('div');
  head.className = 'pin-head';
  const stamp = monthMode
    ? `${pin.date.slice(0, 7).replace('-', ' 年 ')} 月 · 当月`
    : `${pin.date} · 当日`;
  head.innerHTML = `<span>${stamp}</span>`;
  const close = document.createElement('button');
  close.className = 'pin-close';
  close.title = '关闭';
  close.textContent = '×';
  close.addEventListener('click', (e) => {
    e.stopPropagation();
    clearPin();
  });
  head.appendChild(close);
  head.style.width = W + 'px';
  layer.appendChild(head);
  const headH = head.offsetHeight;

  // 每张卡放在自己交点的 y 上，靠太近就错开，整体仍以交点中点为心
  const cards = rows.map((row) => {
    const change = monthMode
      ? monthChange(row.s, pin.date)
      : (() => {
          const prev = prevClose(row.s, gi);
          const cur = row.s.values[gi];
          if (prev === null || cur === null || prev <= 0) return null;
          return cur / prev - 1;
        })();
    const color = colorOf(row.s.id);
    const el = document.createElement('div');
    el.className = 'pin-item';
    el.style.width = W + 'px';
    el.style.borderColor = hexToRgba(color, 0.55);
    el.innerHTML =
      `<span class="pin-dot" style="background:${color}"></span>` +
      `<span class="pin-name">${row.s.name}</span>` +
      `<span class="pin-val ${signClass(change)}">${change === null ? '—' : fmtPct(change)}</span>`;
    layer.appendChild(el);
    return { el, y: row.py };
  });

  const H = cards[0].el.offsetHeight || 22;
  const GAP = 5;
  const top = headH + 12; // 让开顶部日期头
  const bottom = chartH - 6;

  // 按交点高度排序后逐个下推，消除重叠
  const sorted = cards.slice().sort((a, b) => a.y - b.y);
  for (let i = 1; i < sorted.length; i++) {
    const min = sorted[i - 1].y + H + GAP;
    if (sorted[i].y < min) sorted[i].y = min;
  }

  // 错开之后把整组挪回去，使「首尾卡片中心」仍对准「首尾交点中心」
  if (sorted.length > 1) {
    const wantCenter = (sorted[0].y + sorted[sorted.length - 1].y) / 2;
    const originCenter =
      (Math.min(...rows.map((r2) => r2.py)) + Math.max(...rows.map((r2) => r2.py))) / 2;
    const shift = originCenter - wantCenter;
    sorted.forEach((c) => {
      c.y += shift;
    });
  }

  // 夹在图表范围内
  const clampY = (y) => Math.max(top, Math.min(bottom - H, y));
  sorted.forEach((c) => {
    c.y = clampY(c.y);
  });
  // 夹取后可能又贴在一起，再推一次
  for (let i = 1; i < sorted.length; i++) {
    const min = sorted[i - 1].y + H + GAP;
    if (sorted[i].y < min) sorted[i].y = min;
  }
  // 溢出底部就整体上移
  const overflow = sorted[sorted.length - 1].y + H - bottom;
  if (overflow > 0) {
    sorted.forEach((c) => {
      c.y -= overflow;
    });
  }

  const nearRight = offX + x + 14 + W > cardRect.width - 6;
  const colX = offX + x + (nearRight ? -14 - W : 14);
  for (const c of sorted) {
    c.el.style.left = colX + 'px';
    c.el.style.top = offY + c.y - H / 2 + 'px';
  }

  // 日期固定在最上面，与卡片列同宽左对齐
  head.style.left = colX + 'px';
  head.style.top = offY + 6 + 'px';
}

/** 点击图表钉住某一天 */
function placePin(offsetX, offsetY) {
  const r = state.lastRender;
  if (!r || !r.dates || !r.dates.length) return;
  const pt = chart.convertFromPixel({ gridIndex: 0 }, [offsetX, offsetY]);
  if (!pt) return;
  let local = Math.round(pt[0]);
  if (!Number.isFinite(local)) return;
  local = Math.max(0, Math.min(r.dates.length - 1, local));

  // 日期轴是各市场的并集，点到的这天基准标的可能没开市。
  // 就近吸附到最近一个有真实收盘价的交易日，否则涨跌会算不出来。
  const anchor = state.data.series.find((s) => !state.hidden.has(s.id)) || state.data.series[0];
  if (anchor) {
    const giOf = (l) => (r.gIdx ? r.gIdx[l] : r.i0 + l);
    let best = -1;
    for (let d = 0; d <= 4 && best < 0; d++) {
      for (const cand of [local - d, local + d]) {
        if (cand < 0 || cand >= r.dates.length) continue;
        const v = anchor.values[giOf(cand)];
        if (v !== null && v !== undefined && v > 0) {
          best = cand;
          break;
        }
      }
    }
    if (best >= 0) local = best;
  }

  const date = r.dates[local];
  if (!date) return;
  state.pin = {
    date,
    gran: pickGranularity(),
    yFrac: Math.max(0, Math.min(1, offsetY / Math.max(1, chart.getHeight()))),
  };
  renderPin();
}

function initPin() {
  const zr = chart.getZr();
  let down = null;

  zr.on('mousedown', (e) => {
    down = { x: e.offsetX, y: e.offsetY };
  });

  zr.on('click', (e) => {
    if (state.view !== 'trend' || !state.data) return;
    // 拖动过就不算点击
    if (down && Math.hypot(e.offsetX - down.x, e.offsetY - down.y) > 5) {
      down = null;
      return;
    }
    down = null;
    placePin(e.offsetX, e.offsetY);
  });
}

/** 自定义光标：图表内画准星，图表外是同样大小的圆点 + 拖尾 */
function initCursorRing() {
  const ring = $('#cursorRing');
  const dot = $('#cursorDot');
  const trailCanvas = $('#cursorTrail');
  const card = $('.chart-card');
  if (!ring || !dot || !card) return;

  const arms = {
    up: ring.querySelector('.cr-up'),
    down: ring.querySelector('.cr-down'),
    left: ring.querySelector('.cr-left'),
    right: ring.querySelector('.cr-right'),
  };
  const GAP = 11; // 圆点周围的留白半径，需与 CSS 的 --cr-gap 一致
  const TRAIL_MS = 420; // 拖尾存活时长
  const TRAIL_COLOR = '123, 104, 238';

  const tctx = trailCanvas ? trailCanvas.getContext('2d') : null;
  let trail = [];
  let trailRaf = 0;
  let raf = 0;
  let last = null;

  const sizeTrail = () => {
    if (!trailCanvas || !tctx) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = window.innerWidth;
    const h = window.innerHeight;
    trailCanvas.width = Math.round(w * dpr);
    trailCanvas.height = Math.round(h * dpr);
    tctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };

  const clearTrail = () => {
    trail = [];
    if (trailRaf) {
      cancelAnimationFrame(trailRaf);
      trailRaf = 0;
    }
    if (tctx) tctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
  };

  const drawTrail = () => {
    trailRaf = 0;
    if (!tctx) return;
    const now = performance.now();
    trail = trail.filter((p) => now - p.t < TRAIL_MS);
    tctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
    if (!trail.length) return; // 全部过期，停掉循环
    // 整条路径一次描边 + 沿路径方向的渐变，避免分段描边在接点处叠加出颗粒
    const tail = trail[0];
    const head = trail[trail.length - 1];
    const grad = tctx.createLinearGradient(tail.x, tail.y, head.x, head.y);
    grad.addColorStop(0, `rgba(${TRAIL_COLOR},0)`);
    grad.addColorStop(0.5, `rgba(${TRAIL_COLOR},0.16)`);
    grad.addColorStop(0.82, `rgba(${TRAIL_COLOR},0.38)`);
    grad.addColorStop(1, `rgba(${TRAIL_COLOR},0.62)`);

    tctx.lineCap = 'round';
    tctx.lineJoin = 'round';
    tctx.strokeStyle = grad;
    tctx.beginPath();
    tctx.moveTo(trail[0].x, trail[0].y);
    for (let i = 1; i < trail.length; i++) tctx.lineTo(trail[i].x, trail[i].y);
    tctx.lineWidth = 8;
    tctx.stroke();
    tctx.lineWidth = 3.5;
    tctx.stroke();
    // 还有未过期的点就继续重绘，让尾迹自然缩短淡出
    trailRaf = requestAnimationFrame(drawTrail);
  };

  const pushTrail = (x, y) => {
    if (!tctx) return;
    trail.push({ x, y, t: performance.now() });
    if (trail.length > 150) trail.shift();
    if (!trailRaf) trailRaf = requestAnimationFrame(drawTrail);
  };

  const paint = () => {
    raf = 0;
    if (!last) return;
    const { px, py } = last;
    let showRing = false;

    if (chart && state.view === 'trend' && state.lastRender) {
      const rect = chart.getDom().getBoundingClientRect();
      const lx = px - rect.left;
      const ly = py - rect.top;
      if (chart.containPixel({ gridIndex: 0 }, [lx, ly])) {
        const r = state.lastRender;
        const pt = chart.convertFromPixel({ gridIndex: 0 }, [lx, ly]);
        if (pt && Number.isFinite(pt[0])) {
          const local = Math.max(0, Math.min(r.n - 1, Math.round(pt[0])));
          const sx = chart.convertToPixel({ xAxisIndex: 0 }, local);
          if (Number.isFinite(sx)) {
            const grid = chart.getModel().getComponent('grid').coordinateSystem.getRect();
            const cardRect = card.getBoundingClientRect();
            ring.style.left = rect.left - cardRect.left + sx + 'px';
            ring.style.top = rect.top - cardRect.top + ly + 'px';
            // 四条短线都留出 GAP，不在圆点处连成十字
            arms.up.style.height = Math.max(0, ly - grid.y - GAP) + 'px';
            arms.down.style.height = Math.max(0, grid.y + grid.height - ly - GAP) + 'px';
            arms.left.style.width = Math.max(0, sx - grid.x - GAP) + 'px';
            arms.right.style.width = Math.max(0, grid.x + grid.width - sx - GAP) + 'px';
            showRing = true;
          }
        }
      }
    }

    ring.hidden = !showRing;
    dot.hidden = showRing;
    if (showRing) {
      // 图表内不要拖尾
      clearTrail();
    } else {
      dot.style.left = px + 'px';
      dot.style.top = py + 'px';
    }
  };

  document.addEventListener(
    'pointermove',
    (e) => {
      last = { px: e.clientX, py: e.clientY };
      if (!raf) raf = requestAnimationFrame(paint);
    },
    { passive: true }
  );

  // 拖尾单独跟随，节奏比准星更细，轨迹才顺
  document.addEventListener(
    'pointermove',
    (e) => {
      if (!ring.hidden) return; // 图表内不画
      pushTrail(e.clientX, e.clientY);
    },
    { passive: true }
  );

  const hide = () => {
    last = null;
    ring.hidden = true;
    dot.hidden = true;
    clearTrail();
  };
  // 注意：不能用 document 的捕获阶段 pointerleave —— 鼠标每换一个元素都会触发，
  // 会把刚画上的拖尾立刻清掉。只有离开整个窗口时才需要隐藏。
  document.documentElement.addEventListener('mouseleave', hide);
  window.addEventListener('blur', hide);
  window.addEventListener('resize', sizeTrail);

  sizeTrail();
}

/* ---------- 渲染：图表 ---------- */
function renderChart() {
  if (!chart) return;
  const d = state.data;

  if (!d || !d.dates || !d.dates.length) {
    chart.clear();
    chart.setOption({
      graphic: {
        type: 'text',
        left: 'center',
        top: 'middle',
        style: {
          text: state.selected.length ? '暂无数据' : '从左侧指数库选择标的开始对比',
          fill: '#7c8698',
          fontSize: 13,
        },
      },
    });
    $('#chartTitle').textContent = '走势对比';
    $('#chartSub').textContent = '选择标的开始对比';
    $('#chartFoot').innerHTML = '';
    return;
  }

  if (state.view === 'scatter') {
    clearPin();
    return renderScatter();
  }

  const bench = d.series[0];
  const visible = d.series.filter((s) => !state.hidden.has(s.id));
  const lastIdx = d.dates.length - 1;
  const i0 = Math.max(0, Math.min(state.win.i0, lastIdx));
  const i1 = Math.max(i0, state.win.i1); // 可以越过最新一天，右侧留白
  const winLen = i1 - i0 + 1;
  const winDates = new Array(winLen);
  for (let k = 0; k < winLen; k++) {
    const gi = i0 + k;
    winDates[k] = gi <= lastIdx ? d.dates[gi] : '';
  }
  const rawLen = winLen;
  const padded = i1 > lastIdx;

  // 决定要画哪些点：月聚合取每月最后一个交易日，否则过长时抽样
  let idxs = null;
  if (state.gran === 'month') {
    const picks = [];
    let prevKey = '';
    for (let k = 0; k < rawLen; k++) {
      const gi = i0 + k;
      if (gi > lastIdx) continue; // 右侧留白不参与聚合
      const key = d.dates[gi].slice(0, 7);
      if (key !== prevKey) {
        picks.push(k);
        prevKey = key;
      } else {
        picks[picks.length - 1] = k; // 同月覆盖成最后一天
      }
    }
    if (picks.length) idxs = picks;
  } else if (rawLen > MAX_RENDER_POINTS) {
    const stride = Math.ceil(rawLen / MAX_RENDER_POINTS);
    idxs = [];
    for (let k = 0; k < rawLen; k += stride) idxs.push(k);
    if (idxs[idxs.length - 1] !== rawLen - 1) idxs.push(rawLen - 1);
  }
  const gIdx = idxs ? idxs.map((k) => i0 + k) : null;
  const dates = idxs ? idxs.map((k) => winDates[k]) : winDates;
  // 月聚合时横轴用「YYYY-MM」，其余用完整日期
  const axisLabels =
    state.gran === 'month' ? dates.map((x) => (x ? x.slice(0, 7) : '')) : dates;
  // 记录本次渲染的索引映射，方便排查渲染错位
  state.lastRender = { i0, i1, gIdx, n: dates.length, dates, axis: axisLabels };

  const benchBase = state.winBase.get(bench.id);
  const benchFilled = bench.filled;

  // 归一化基准取「窗口内第一天」，窗口一移，基准跟着移
  const valueAt = (s, gi) => displayValueAt(s, gi, bench);

  const series = visible.map((s) => {
    const color = colorOf(s.id);
    const vals = new Array(dates.length);
    for (let j = 0; j < dates.length; j++) {
      vals[j] = valueAt(s, gIdx ? gIdx[j] : i0 + j);
    }
    return {
      name: s.name,
      type: 'line',
      data: vals,
      showSymbol: false,
      symbol: 'circle',
      symbolSize: 5,
      lineStyle: { width: 1.9, color },
      itemStyle: { color },
      emphasis: { focus: 'series', lineStyle: { width: 2.8 }, scale: false },
      blur: { lineStyle: { opacity: 0.1 }, itemStyle: { opacity: 0.1 } },
      connectNulls: false,
      z: 3,
    };
  });

  // 基准线 + 数据末端竖线（右侧留白时才画）
  if (series.length) {
    const baseline =
      state.mode === 'norm' || state.mode === 'rel'
        ? 100
        : state.mode === 'pct'
          ? 0
          : null;
    const marks = [];
    if (baseline !== null) marks.push({ yAxis: baseline });
    if (padded) {
      marks.push({
        xAxis: d.dates[lastIdx],
        lineStyle: { color: '#5b6a8f', width: 1, type: 'dashed' },
      });
    }
    if (marks.length) {
      series[series.length - 1].markLine = {
        silent: true,
        symbol: 'none',
        animation: false,
        lineStyle: { color: '#39415a', width: 1, type: 'dashed' },
        label: { show: false },
        data: marks,
      };
    }
  }

  const isLog = state.log && state.mode !== 'pct';

  const logMin = (v) => {
    if (!(v.min > 0)) return undefined;
    const lo = snapLog(v.min, -1);
    return lo < v.max ? lo : v.min * 0.95;
  };
  const logMax = (v) => {
    if (!(v.max > 0) || v.max <= v.min) return undefined;
    const hi = snapLog(v.max, 1);
    return hi > v.min ? hi : v.max * 1.05;
  };

  const yFormatter = (v) => {
    if (state.mode === 'pct') return v.toFixed(0) + '%';
    if (state.mode === 'raw') {
      if (Math.abs(v) >= 10000) return (v / 1000).toFixed(0) + 'k';
      return v.toFixed(v >= 100 ? 0 : 2);
    }
    return v.toFixed(0);
  };

  const option = {
    // 关掉动画：窗口拖动/缩放时每帧都会重绘，补间按数组下标插值，
    // 前后两帧点数不同就会插出直线畸变
    animation: false,
    grid: { left: 12, right: 20, top: 16, bottom: 30, containLabel: true },
    xAxis: {
      type: 'category',
      data: axisLabels,
      boundaryGap: false,
      axisLine: { lineStyle: { color: '#252b3a' } },
      axisTick: { show: false },
      axisLabel: {
        color: '#7c8698',
        fontSize: 10.5,
        hideOverlap: true,
        margin: 10,
        formatter: (v) => (typeof v === 'string' ? v.slice(2) : v),
      },
      splitLine: { show: false },
    },
    yAxis: {
      type: isLog ? 'log' : 'value',
      logBase: 10,
      scale: true,
      min: isLog ? logMin : undefined,
      max: isLog ? logMax : undefined,
      axisLine: { show: false },
      axisTick: { show: false },
      splitLine: { lineStyle: { color: '#1a1f2b' } },
      axisLabel: {
        color: '#7c8698',
        fontSize: 10.5,
        formatter: yFormatter,
        margin: 8,
      },
    },
    // 只保留十字准星，不要跟随光标的浮层气泡
    tooltip: {
      trigger: 'axis',
      axisPointer: {
        type: 'cross',
        lineStyle: { color: '#4a5570', width: 1, type: 'solid', opacity: 0 },
        crossStyle: { color: '#4a5570', width: 1, type: 'solid', opacity: 0 },
        label: {
          show: true,
          backgroundColor: 'rgba(18,23,34,0.96)',
          borderColor: 'rgba(108,140,255,0.45)',
          borderWidth: 1,
          color: '#e9edf6',
          fontSize: 10.5,
          padding: [4, 6],
        },
      },
      formatter: () => '',
      backgroundColor: 'transparent',
      borderWidth: 0,
      padding: 0,
      extraCssText: 'display:none;',
    },
    series,
  };

  // 先清空画布再重绘：窗口切换/隐藏序列时点数和形状变化大，
  // 增量重绘的脏矩形会漏擦上一帧的折线，留下横穿曲线的直线残影
  chart.clear();
  chart.setOption(option, { notMerge: true });

  const modeText = {
    norm: '归一化（窗口首日 = 100）',
    pct: '窗口累计涨跌幅',
    raw: '指数点位',
    rel: `相对强弱（基准：${bench ? bench.name : '—'}）`,
  }[state.mode];

  state.chartSubBase =
    `${modeText} · ${visible.length} 个标的` + (state.gran === 'month' ? ' · 按月' : '');
  const rk = syncRangeUI();
  $('#chartTitle').textContent = rk
    ? `走势对比 · ${RANGE_LABEL[rk]}`
    : '走势对比 · 自定义窗口';
  updateChartSub();
  updateLatestBtn();
  renderPin();

  // 点位模式下量级差异过大时给出提示
  let scaleHint = '';
  if (state.mode === 'raw' && visible.length > 1) {
    const bases = visible.map((s) => state.winBase.get(s.id)).filter((v) => v);
    if (bases.length > 1) {
      const ratio = Math.max(...bases) / Math.min(...bases);
      if (ratio > 4) {
        scaleHint = '点位量级差异较大，建议改用「归一化」或开启对数坐标';
      }
    }
  }

  $('#chartFoot').innerHTML = [
    `窗口 ${Math.min(i1, lastIdx) - i0 + 1} 个交易日 / 全量 ${d.dates.length} 个`,
    state.gran === 'month' ? `${dates.length} 个月` : '',
    padded ? '右侧留白' : '',
    state.gran === 'month' && dates.length < 3 ? '当前窗口不足 3 个月，往左右拖动可看到更多月份' : '',
    isLog ? '对数坐标' : '',
    '滚轮缩放 · 左右拖动平移 · 双击回到最新',
    '跨市场按各自交易日对齐，非交易日沿用最近收盘价',
    scaleHint,
  ]
    .filter(Boolean)
    .map((t) => `<span${t === scaleHint ? ' class="hint-warn"' : ''}>${t}</span>`)
    .join('');
}

/* ---------- 渲染：表格 ---------- */
function renderTable() {
  const tbody = $('#statBody');
  const d = state.data;
  if (!d || !d.series.length) {
    tbody.innerHTML =
      '<tr><td colspan="8"><div class="empty-state">尚未选择标的</div></td></tr>';
    $('#tableSub').textContent = '—';
    return;
  }

  let rows = d.series.slice();
  const key = state.sortKey;
  if (key) {
    rows.sort((a, b) => {
      const av = key === 'corr' ? state.winCorr.get(a.id) : (state.winStats.get(a.id) || {})[key];
      const bv = key === 'corr' ? state.winCorr.get(b.id) : (state.winStats.get(b.id) || {})[key];
      if (av === null || av === undefined) return 1;
      if (bv === null || bv === undefined) return -1;
      return (av - bv) * state.sortDir;
    });
  }

  tbody.innerHTML = rows
    .map((s) => {
      const st = state.winStats.get(s.id) || {};
      const color = colorOf(s.id);
      const hidden = state.hidden.has(s.id);
      const cagr =
        st.reliableCagr && st.cagr !== null && st.cagr !== undefined
          ? `<span class="${signClass(st.cagr)}">${fmtPct(st.cagr)}</span>`
          : '<span class="flat" title="区间不足3个月，年化收益参考意义有限">—</span>';
      return `<tr class="${hidden ? 'hidden-row' : ''}" data-id="${s.id}">
        <td>
          <div class="cell-name">
            <span class="cell-dot" style="background:${color}"></span>
            <span class="cell-label">${s.name}</span>
            <span class="cell-code">${s.code}</span>
          </div>
        </td>
        <td class="num ${signClass(st.ret)}">${fmtPct(st.ret)}</td>
        <td class="num">${cagr}</td>
        <td class="num">${st.vol !== null && st.vol !== undefined ? (st.vol * 100).toFixed(1) + '%' : '—'}</td>
        <td class="num down">${st.mdd !== null && st.mdd !== undefined ? fmtPct(st.mdd) : '—'}</td>
        <td class="num">${st.sharpe !== null && st.sharpe !== undefined ? st.sharpe.toFixed(2) : '—'}</td>
        <td class="num">${(() => { const c = state.winCorr.get(s.id); return c !== null && c !== undefined ? c.toFixed(2) : '—'; })()}</td>
        <td class="col-act"><button class="row-x" data-remove="${s.id}" title="移除">×</button></td>
      </tr>`;
    })
    .join('');

  tbody.querySelectorAll('[data-remove]').forEach((btn) => {
    btn.addEventListener('click', () => removeSymbol(btn.dataset.remove));
  });

  const { i0, i1 } = state.win;
  const dataSpan = Math.min(i1, d.dates.length - 1) - i0 + 1;
  const span = `${dateAt(i0)} → ${dateAt(i1)} · 窗口 ${dataSpan} 个交易日 · 夏普按无风险利率 2% 计算`;
  $('#tableSub').textContent = span;

  $$('.stat-table th[data-sort]').forEach((th) => {
    th.classList.toggle('sorted', th.dataset.sort === state.sortKey);
    const old = th.querySelector('.arrow');
    if (old) old.remove();
    if (th.dataset.sort === state.sortKey) {
      const a = document.createElement('span');
      a.className = 'arrow';
      a.textContent = state.sortDir > 0 ? '▲' : '▼';
      th.appendChild(a);
    }
  });
}

/* ---------- 渲染：全部 ---------- */
function renderAll() {
  renderChips();
  renderChart();
  renderTable();
  if (state.data && state.data.generatedAt) {
    const t = new Date(state.data.generatedAt);
    $('#updateTime').textContent = t.toLocaleTimeString('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  }
}

/* ---------- 搜索 ---------- */
let searchTimer = null;
function initSearch() {
  const input = $('#searchInput');
  const panel = $('#searchPanel');
  const clearBtn = $('#clearSearch');

  const hide = () => {
    panel.hidden = true;
    state.searchHl = -1;
  };

  const renderResults = () => {
    if (!state.searchResults.length) {
      panel.innerHTML = '<div class="sr-empty">没有找到匹配标的</div>';
      panel.hidden = false;
      return;
    }
    panel.innerHTML = state.searchResults
      .map((r, i) => {
        const on = state.selected.includes(r.id);
        return `<div class="sr-item ${i === state.searchHl ? 'hl' : ''}" data-i="${i}">
          <span class="sr-name">${r.name}${on ? ' <span style="color:#3355ff">·已选</span>' : ''}</span>
          <span class="sr-code">${r.code}</span>
          <span class="sr-type">${r.type || '标的'}</span>
        </div>`;
      })
      .join('');
    panel.hidden = false;
    panel.querySelectorAll('.sr-item').forEach((el) => {
      el.addEventListener('mousedown', (e) => {
        e.preventDefault();
        const r = state.searchResults[Number(el.dataset.i)];
        if (r) {
          toggleSymbol(r.id, r.name, r.code);
          input.value = '';
          clearBtn.hidden = true;
          hide();
        }
      });
    });
  };

  input.addEventListener('input', () => {
    const q = input.value.trim();
    clearBtn.hidden = !q;
    clearTimeout(searchTimer);
    if (!q) {
      hide();
      state.searchResults = [];
      return;
    }
    searchTimer = setTimeout(async () => {
      try {
        const results = await MarketAPI.searchSymbol(q);
        state.searchResults = Array.isArray(results) ? results : [];
        state.searchHl = -1;
        renderResults();
      } catch (e) {
        panel.innerHTML = `<div class="sr-empty">搜索失败：${e.message}</div>`;
        panel.hidden = false;
      }
    }, 260);
  });

  input.addEventListener('keydown', (e) => {
    if (panel.hidden) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      state.searchHl = Math.min(state.searchHl + 1, state.searchResults.length - 1);
      renderResults();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      state.searchHl = Math.max(state.searchHl - 1, 0);
      renderResults();
    } else if (e.key === 'Enter' && state.searchHl >= 0) {
      const r = state.searchResults[state.searchHl];
      if (r) {
        toggleSymbol(r.id, r.name, r.code);
        input.value = '';
        clearBtn.hidden = true;
        hide();
      }
    } else if (e.key === 'Escape') {
      hide();
    }
  });

  input.addEventListener('blur', () => setTimeout(hide, 120));
  clearBtn.addEventListener('click', () => {
    input.value = '';
    clearBtn.hidden = true;
    hide();
    input.focus();
  });
}

/* ---------- 交互绑定 ---------- */
function bindControls() {
  $('#rangeGroup').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-range]');
    if (!btn) return;
    state.range = btn.dataset.range;
    $$('#rangeGroup button').forEach((b) => b.classList.toggle('active', b === btn));
    saveState();
    if (!state.data) return refresh();

    // 已加载的数据够用就本地换窗口，不够再静默补取
    const need = loadDaysFor(state.range);
    const loaded = state.loadDays;
    const fullLoaded = !state.hasMore;
    // loadDays === 0 表示已经加载了全量，任何区间都够用
    const enough = loaded === 0 || (need === 0 ? fullLoaded : loaded != null && need <= loaded);
    if (enough) {
      applyRangeWindow(true);
      // 窗口左端被切片边界卡住 = 更早的历史没加载，需要补取
      if (state.win.i0 === 0 && state.range !== 'max' && !fullLoaded) {
        state.loadDays = null;
        refresh(false, true, true);
        return;
      }
      setWindow(state.win.i0, state.win.i1);
      return;
    }
    state.loadDays = null;
    refresh(false, true, true);
  });

  $('#modeGroup').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-mode]');
    if (!btn) return;
    state.mode = btn.dataset.mode;
    $$('#modeGroup button').forEach((b) => b.classList.toggle('active', b === btn));
    updateLogAvailability();
    saveState();
    renderChart();
    renderChips();
  });

  $('#viewGroup').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-view]');
    if (!btn) return;
    state.view = btn.dataset.view;
    $$('#viewGroup button').forEach((b) => b.classList.toggle('active', b === btn));
    updateLogAvailability();
    saveState();
    renderChart();
  });

  $('#granGroup').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-gran]');
    if (!btn) return;
    state.gran = btn.dataset.gran;
    $$('#granGroup button').forEach((b) => b.classList.toggle('active', b === btn));
    saveState();
    // 只改聚合粒度，窗口和时间线保持不动
    renderChart();
    renderChips();
  });

  $('#logToggle').addEventListener('change', (e) => {
    state.log = e.target.checked;
    saveState();
    renderChart();
  });

  $('#clearBtn').addEventListener('click', () => {
    if (!state.selected.length) return;
    state.selected = [];
    state.hidden.clear();
    saveState();
    renderPicker();
    renderChips();
    refresh();
  });

  $('#refreshBtn').addEventListener('click', () => refresh(true));

  $('#exportBtn').addEventListener('click', () => {
    if (!chart || !state.data) return toast('暂无图表可导出');
    const url = chart.getDataURL({
      type: 'png',
      pixelRatio: 2,
      backgroundColor: '#ffffff',
    });
    const a = document.createElement('a');
    a.href = url;
    a.download = `指数对比_${state.range}_${new Date().toISOString().slice(0, 10)}.png`;
    a.click();
    toast('图片已导出');
  });

  $$('.stat-table th[data-sort]').forEach((th) => {
    th.addEventListener('click', () => {
      const key = th.dataset.sort;
      if (state.sortKey === key) {
        state.sortDir = -state.sortDir;
      } else {
        state.sortKey = key;
        state.sortDir = -1; // 首次点击按降序
      }
      renderTable();
    });
  });
}

function updateLogAvailability() {
  const sw = $('#logSwitch');
  const disabled = state.mode === 'pct' || state.view === 'scatter';
  sw.classList.toggle('disabled', disabled);
  if (disabled && state.log) {
    state.log = false;
    $('#logToggle').checked = false;
  }
  // 散点视图不使用展示模式，置灰
  const modeGroup = $('#modeGroup');
  modeGroup.style.opacity = state.view === 'scatter' ? '0.4' : '';
  modeGroup.style.pointerEvents = state.view === 'scatter' ? 'none' : '';
  $('#legendHint').textContent =
    state.view === 'scatter' ? '悬停查看指标' : '悬停高亮 · 点击标签可隐藏';
}

/* ---------- 启动 ---------- */
async function boot() {
  const hasSaved = loadState();
  const hasUrl = readUrlState();

  try {
    const presets = window.PRESETS || { groups: [], defaults: [], maxSeries: 20 };
    state.groups = presets.groups || [];
    state.defaults = presets.defaults || [];
    state.maxSeries = presets.maxSeries || 20;
    state.presetMap = new Map();
    for (const g of state.groups) {
      for (const it of g.items) state.presetMap.set(it.id, { ...it, group: g.label });
    }
  } catch (e) {
    toast('指数库加载失败：' + e.message);
  }

  if ((!hasSaved && !hasUrl) || !state.selected.length) {
    state.selected = state.defaults.slice(0, state.maxSeries);
  }
  for (const id of state.selected) {
    const p = state.presetMap.get(id);
    if (p) state.meta[id] = { name: p.name, code: p.code };
    assignColor(id);
  }
  saveState();

  // 同步控件状态
  $$('#rangeGroup button').forEach((b) =>
    b.classList.toggle('active', b.dataset.range === state.range)
  );
  $$('#modeGroup button').forEach((b) =>
    b.classList.toggle('active', b.dataset.mode === state.mode)
  );
  $$('#viewGroup button').forEach((b) =>
    b.classList.toggle('active', b.dataset.view === state.view)
  );
  $$('#granGroup button').forEach((b) =>
    b.classList.toggle('active', b.dataset.gran === state.gran)
  );
  $('#logToggle').checked = state.log;
  updateLogAvailability();

  chart = echarts.init($('#chart'), null, { renderer: 'canvas' });
  new ResizeObserver(() => chart && chart.resize()).observe($('#chart'));
  initPanControls();

  renderGroupTabs();
  renderPicker();
  initSearch();
  bindControls();
  initBackground();
  initSplitter();
  initPin();
  initCursorRing();
  initBrandMark();
  initSideDrawer();

  await refresh();

  // 每 90 秒静默刷新（页面可见时）
  setInterval(() => {
    if (document.visibilityState === 'visible' && state.selected.length) {
      refresh();
    }
  }, 90000);
}

document.addEventListener('DOMContentLoaded', boot);
