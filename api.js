/**
 * 浏览器端行情数据层
 *
 * 东方财富这三个接口都允许跨域直连（K 线/报价回显 Origin，搜索支持 JSONP），
 * 所以整个应用可以做成纯静态站点，不再需要 Node 后端中转。
 * 好处：数据由用户浏览器直连国内源，比绕一圈海外服务器快得多；
 *       站点可以放到 GitHub Pages / Cloudflare Pages 这类免费静态托管上。
 */
(function () {
  'use strict';

  const KLINE_BASE = 'https://push2his.eastmoney.com/api/qt/stock/kline/get';
  const QUOTE_BASE = 'https://push2.eastmoney.com/api/qt/ulist.np/get';
  const SEARCH_BASE = 'https://searchapi.eastmoney.com/api/suggest/get';
  const SEARCH_TOKEN = 'D43BF722C8E33BDC906FB84D85E326E8';

  /** 带超时的 fetch */
  async function getJson(url, timeout = 20000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await fetch(url, {
        signal: ctrl.signal,
        mode: 'cors',
        credentials: 'omit',
        cache: 'no-store',
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  /** 搜索接口没有 CORS，只能走 JSONP */
  function getJsonp(url, timeout = 15000) {
    return new Promise((resolve, reject) => {
      const name = '__em_cb_' + Math.random().toString(36).slice(2);
      const script = document.createElement('script');
      let settled = false;
      const finish = (fn, arg) => {
        if (settled) return;
        settled = true;
        script.remove();
        try {
          delete window[name];
        } catch (e) {
          window[name] = undefined;
        }
        fn(arg);
      };
      window[name] = (data) => finish(resolve, data);
      script.onerror = () => finish(reject, new Error('搜索请求失败'));
      script.src = `${url}&cb=${name}`;
      document.head.appendChild(script);
      setTimeout(() => finish(reject, new Error('搜索超时')), timeout);
    });
  }

  /** YYYYMMDD */
  function compactDate(d) {
    return (
      d.getFullYear().toString() +
      String(d.getMonth() + 1).padStart(2, '0') +
      String(d.getDate()).padStart(2, '0')
    );
  }

  /**
   * 拉单个标的的日线。
   * days > 0 时只取最近 N 个自然日，避免一次拖几 MB 下来。
   * 返回 { id, name, code, rows, total }
   */
  async function fetchKline(secid, days) {
    let beg = '0';
    if (days > 0) {
      const from = new Date(Date.now() - (days + 30) * 86400000);
      beg = compactDate(from);
    }
    const url =
      `${KLINE_BASE}?secid=${encodeURIComponent(secid)}` +
      '&fields1=f1,f2,f3,f4,f5,f6' +
      '&fields2=f51,f52,f53,f54,f55,f56,f57,f58' +
      `&klt=101&fqt=1&beg=${beg}&end=20500101`;

    const json = await getJson(url);
    const data = json && json.data;
    if (!data || !Array.isArray(data.klines) || !data.klines.length) return null;

    const rows = [];
    for (const line of data.klines) {
      const p = line.split(',');
      const c = Number(p[2]);
      if (!Number.isFinite(c) || c <= 0) continue;
      rows.push({ d: p[0], c });
    }
    if (!rows.length) return null;
    return {
      id: secid,
      name: data.name || secid,
      code: data.code || secid,
      rows,
      total: data.dktotal || rows.length,
    };
  }

  /** 并发上限 */
  async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (;;) {
        const i = cursor++;
        if (i >= items.length) return;
        try {
          out[i] = await fn(items[i], i);
        } catch (e) {
          out[i] = { __error: e.message, id: items[i] };
        }
      }
    });
    await Promise.all(workers);
    return out;
  }

  /**
   * 组合成前端要的结构：统一日期轴 + 每个标的的收盘价数组。
   * hasMore 表示上游还有更早的数据没取（用于「拖到左端自动补载」）。
   */
  async function fetchChart(ids, days) {
    const fetched = await mapLimit(ids, 6, (id) => fetchKline(id, days));
    const ok = [];
    const failed = [];
    fetched.forEach((item, i) => {
      if (!item) failed.push({ id: ids[i], reason: '无数据' });
      else if (item.__error) failed.push({ id: ids[i], reason: item.__error });
      else ok.push(item);
    });
    if (!ok.length) {
      const err = new Error('数据源未返回任何有效数据，请稍后重试');
      err.failed = failed;
      throw err;
    }

    const dateSet = new Set();
    for (const s of ok) for (const r of s.rows) dateSet.add(r.d);
    const dates = Array.from(dateSet).sort();

    const index = new Map();
    for (let i = 0; i < dates.length; i++) index.set(dates[i], i);

    const series = ok.map((s) => {
      const values = new Array(dates.length).fill(null);
      for (const r of s.rows) {
        const i = index.get(r.d);
        if (i !== undefined) values[i] = r.c;
      }
      return { id: s.id, name: s.name, code: s.code, values };
    });

    // 任意一个标的的取回条数少于它的总条数，说明上游还有更早的数据
    const hasMore = ok.some((s) => s.rows.length < s.total);

    return {
      dates,
      series,
      failed,
      hasMore,
      earliest: hasMore ? null : dates[0],
      latest: dates[dates.length - 1],
    };
  }

  /** 实时报价 */
  async function fetchQuotes(secids) {
    if (!secids.length) return [];
    const url =
      `${QUOTE_BASE}?fltt=2&secids=${secids.map(encodeURIComponent).join(',')}` +
      '&fields=f1,f2,f3,f4,f12,f13,f14,f15,f16,f18';
    const json = await getJson(url);
    const diff = (json && json.data && json.data.diff) || [];
    return diff.map((x) => ({
      id: `${x.f13}.${x.f12}`,
      name: x.f14,
      price: typeof x.f2 === 'number' ? x.f2 : null,
      pct: typeof x.f3 === 'number' ? x.f3 : null,
    }));
  }

  /** 搜索标的 */
  async function searchSymbol(keyword) {
    const url =
      `${SEARCH_BASE}?input=${encodeURIComponent(keyword)}` +
      `&type=14&token=${SEARCH_TOKEN}&count=20`;
    const json = await getJsonp(url);
    const list = (json && json.QuotationCodeTable && json.QuotationCodeTable.Data) || [];
    return list
      .filter((x) => x && x.QuoteID && x.Name)
      .map((x) => ({
        id: x.QuoteID,
        name: x.Name,
        code: x.Code,
        type: x.SecurityTypeName || '',
      }));
  }

  window.MarketAPI = { fetchChart, fetchQuotes, searchSymbol, fetchKline };
})();
