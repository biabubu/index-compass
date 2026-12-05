/**
 * 浏览器端行情数据层
 *
 * 东方财富这几个接口允许跨域直连（K 线/报价回显 Origin，搜索支持 JSONP），
 * 所以整个应用可以做成纯静态站点，不需要 Node 后端中转。
 *
 * 但直连也意味着请求直接从用户 IP 打出去，东方财富对高频访问有风控，
 * 所以这里加了本地缓存：
 *   1. 新鲜缓存（30 分钟内）直接用，不再发请求
 *   2. 请求失败时，退回到 7 天内的旧缓存兜底，页面不会直接变空白
 * 这样正常使用一天只有几次真实请求，不容易触发封禁。
 */
(function () {
  'use strict';

  const KLINE_BASE = 'https://push2his.eastmoney.com/api/qt/stock/kline/get';
  const QUOTE_BASE = 'https://push2.eastmoney.com/api/qt/ulist.np/get';
  const SEARCH_BASE = 'https://searchapi.eastmoney.com/api/suggest/get';
  const SEARCH_TOKEN = 'D43BF722C8E33BDC906FB84D85E326E8';

  const CACHE_PREFIX = 'em_kline_v2:';
  const FRESH_MS = 30 * 60 * 1000; // 30 分钟内视为新鲜
  const STALE_MS = 7 * 24 * 60 * 60 * 1000; // 网络失败时最多用 7 天前的数据

  // ---------- 缓存 ----------
  function cacheRead(key) {
    try {
      const raw = localStorage.getItem(CACHE_PREFIX + key);
      if (!raw) return null;
      const obj = JSON.parse(raw);
      if (!obj || !Array.isArray(obj.rows) || !obj.rows.length) return null;
      return obj;
    } catch (e) {
      return null;
    }
  }

  function cacheWrite(key, payload) {
    try {
      localStorage.setItem(CACHE_PREFIX + key, JSON.stringify(payload));
    } catch (e) {
      // 配额满了就放弃缓存，不影响功能
    }
  }

  // ---------- 网络 ----------
  async function getJson(url, timeout = 20000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await fetch(url, {
        signal: ctrl.signal,
        mode: 'cors',
        credentials: 'omit',
        // 允许浏览器用自己的 HTTP 缓存，减少重复请求
        cache: 'default',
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

  function compactDate(d) {
    return (
      d.getFullYear().toString() +
      String(d.getMonth() + 1).padStart(2, '0') +
      String(d.getDate()).padStart(2, '0')
    );
  }

  /**
   * 拉单个标的的日线，带缓存。
   * 返回 { id, name, code, rows, total, fromCache, stale }
   */
  async function fetchKline(secid, days, force) {
    const key = `${secid}:${days}`;
    const hit = cacheRead(key);
    const age = hit ? Date.now() - hit.at : Infinity;

    // force=true（点刷新按钮）时跳过新鲜缓存，强制回源
    if (!force && hit && age < FRESH_MS) {
      return {
        id: secid,
        name: hit.name,
        code: hit.code,
        rows: hit.rows,
        total: hit.total || hit.rows.length,
        fromCache: true,
        stale: false,
      };
    }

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

    try {
      const json = await getJson(url);
      const data = json && json.data;
      if (!data || !Array.isArray(data.klines) || !data.klines.length) {
        const e = new Error('无数据');
        e.noData = true; // 标的本身没有数据，可以从自选里移除
        throw e;
      }
      const rows = [];
      for (const line of data.klines) {
        const p = line.split(',');
        const c = Number(p[2]);
        if (!Number.isFinite(c) || c <= 0) continue;
        rows.push({ d: p[0], c });
      }
      if (!rows.length) {
        const e = new Error('无有效数据');
        e.noData = true;
        throw e;
      }

      const payload = {
        at: Date.now(),
        name: data.name || secid,
        code: data.code || secid,
        rows,
        total: data.dktotal || rows.length,
      };
      cacheWrite(key, payload);
      return { id: secid, ...payload, fromCache: false, stale: false };
    } catch (err) {
      // 网络失败或被风控：用旧缓存兜底，别让页面直接空掉
      if (hit && age < STALE_MS) {
        return {
          id: secid,
          name: hit.name,
          code: hit.code,
          rows: hit.rows,
          total: hit.total || hit.rows.length,
          fromCache: true,
          stale: true,
        };
      }
      throw err;
    }
  }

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
          // noData=true 才允许前端把标的从自选里移除；网络失败要保留选择
          out[i] = { __error: e.message, noData: !!e.noData, id: items[i] };
        }
      }
    });
    await Promise.all(workers);
    return out;
  }

  /**
   * 组合成前端要的结构：统一日期轴 + 每个标的的收盘价数组。
   * hasMore 表示上游还有更早的数据没取（用于「拖到左端自动补载」）。
   * stale 表示这次有标的是用旧缓存兜底的。
   */
  async function fetchChart(ids, days, opts) {
    const force = !!(opts && opts.force);
    const fetched = await mapLimit(ids, 6, (id) => fetchKline(id, days, force));
    const ok = [];
    const failed = [];
    fetched.forEach((item, i) => {
      if (!item) failed.push({ id: ids[i], reason: '无数据', removable: true });
      else if (item.__error) {
        failed.push({ id: ids[i], reason: item.__error, removable: !!item.noData });
      } else ok.push(item);
    });
    if (!ok.length) {
      const err = new Error(
        '数据源暂时不可用。东方财富对高频访问有风控，可能是当前网络 IP 被临时限制，' +
          '可以换个网络（如手机热点）或稍后再试。'
      );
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

    const hasMore = ok.some((s) => s.rows.length < s.total);
    const stale = ok.some((s) => s.stale);

    return {
      dates,
      series,
      failed,
      hasMore,
      stale,
      earliest: hasMore ? null : dates[0],
      latest: dates[dates.length - 1],
    };
  }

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
