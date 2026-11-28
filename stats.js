'use strict';

/**
 * 窗口统计（浏览器端）
 *
 * 数据以「日期并集 + 每序列 null 占位」的形式拿到，这里按当前可见窗口
 * 重新计算各项指标。波动率只取该标的自己的真实交易日，避免休市日的
 * 假 0 收益把波动率摊薄。
 */
(function (global) {
  const TRADING_DAYS = 252;
  const RISK_FREE = 0.02;

  /** 取窗口内该标的的真实收盘序列 */
  function rawPoints(dates, values, i0, i1) {
    const ds = [];
    const cs = [];
    for (let i = i0; i <= i1; i++) {
      const v = values[i];
      if (v !== null && v !== undefined && v > 0) {
        ds.push(dates[i]);
        cs.push(v);
      }
    }
    return { ds, cs };
  }

  function computeStats(dates, values, i0, i1) {
    const { ds, cs } = rawPoints(dates, values, i0, i1);
    const n = cs.length;
    if (n < 2) return null;

    const first = cs[0];
    const last = cs[n - 1];
    const ret = last / first - 1;

    let vol = null;
    if (n > 2) {
      let sum = 0;
      const rets = new Array(n - 1);
      for (let i = 1; i < n; i++) {
        const r = Math.log(cs[i] / cs[i - 1]);
        rets[i - 1] = r;
        sum += r;
      }
      const mean = sum / rets.length;
      let varr = 0;
      for (const r of rets) varr += (r - mean) * (r - mean);
      varr /= rets.length - 1;
      vol = Math.sqrt(varr) * Math.sqrt(TRADING_DAYS);
    }

    const t0 = Date.parse(ds[0]);
    const t1 = Date.parse(ds[n - 1]);
    const years = Math.max((t1 - t0) / (365.25 * 86400000), 1 / 365.25);
    const cagr = Math.pow(last / first, 1 / years) - 1;

    let peak = cs[0];
    let mdd = 0;
    for (const c of cs) {
      if (c > peak) peak = c;
      const dd = c / peak - 1;
      if (dd < mdd) mdd = dd;
    }

    const sharpe = vol && vol > 0 ? (cagr - RISK_FREE) / vol : null;

    return {
      ret,
      cagr,
      reliableCagr: (t1 - t0) / (365.25 * 86400000) >= 0.25,
      vol,
      mdd,
      sharpe,
      first,
      last,
      start: ds[0],
      end: ds[n - 1],
      n,
    };
  }

  /** 窗口内按并集日期前值填充后的日收益序列 */
  function windowReturns(values, i0, i1) {
    const out = new Array(i1 - i0 + 1).fill(null);
    let last = null;
    for (let i = 0; i <= i0; i++) {
      const v = values[i];
      if (v !== null && v !== undefined) last = v;
    }
    let prev = last;
    for (let i = i0; i <= i1; i++) {
      const v = values[i];
      if (v !== null && v !== undefined) last = v;
      if (last != null && prev != null && last > 0 && prev > 0) {
        out[i - i0] = Math.log(last / prev);
      }
      prev = last;
    }
    return out;
  }

  function corrOfReturns(a, b) {
    let n = 0;
    let sx = 0;
    let sy = 0;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== null && b[i] !== null) {
        n++;
        sx += a[i];
        sy += b[i];
      }
    }
    if (n < 10) return null;
    const mx = sx / n;
    const my = sy / n;
    let sxy = 0;
    let sxx = 0;
    let syy = 0;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== null && b[i] !== null) {
        const dx = a[i] - mx;
        const dy = b[i] - my;
        sxy += dx * dy;
        sxx += dx * dx;
        syy += dy * dy;
      }
    }
    if (sxx === 0 || syy === 0) return null;
    return sxy / Math.sqrt(sxx * syy);
  }

  /** 整段历史前值填充，供绘图使用（null 段保持 null，避免序列开始前就画线） */
  function fillForward(values) {
    const out = new Array(values.length);
    let last = null;
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (v !== null && v !== undefined) last = v;
      out[i] = last;
    }
    return out;
  }

  global.ChartStats = { computeStats, windowReturns, corrOfReturns, fillForward };
})(window);
