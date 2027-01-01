import { kvGet, kvSet, kvGetJson, kvSetJson, recordSourceHealth } from './store.js';

export const DOMAIN_LIMITS = {
  icbc: 3000,
  ccb: 2300,
  cmb: 1250,
  bocwm: 1500,
  fund_em: 600, // api.fund.eastmoney.com / fundcomapi.tiantianfunds.com
  fund_em_web: 800, // fund.eastmoney.com (pingzhongdata / rankhandler)
  tencent: 800,
};

export class WafCircuitError extends Error {
  constructor(domain, reason) {
    super(`circuit open for ${domain}: ${reason}`);
    this.name = 'WafCircuitError';
    this.domain = domain;
    this.circuit = true;
  }
}

export class UpstreamRetryError extends Error {
  constructor(domain, message, status = 0) {
    super(message);
    this.name = 'UpstreamRetryError';
    this.domain = domain;
    this.status = status;
    this.retryable = true;
  }
}

export class SubrequestBudgetError extends Error {
  constructor(count) {
    super(`subrequest budget reached (${count})`);
    this.name = 'SubrequestBudgetError';
    this.subrequestBudget = true;
    this.count = count;
  }
}

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Per-invocation token rate limiter persisted in col_rate (atomic reservation).
// Adjacent fetch starts on the same domain are guaranteed >= effective interval apart.
export function createHttpClient({ db, fetchImpl = globalThis.fetch, nowFn = () => Date.now(), sleepImpl = defaultSleep, maxSubrequests = 40 } = {}) {
  let subrequestCount = 0;
  const budgetCap = Math.max(1, Number(maxSubrequests) || 40);
  const circuitCache = new Map();
  const multCache = new Map();

  async function circuitOpenUntil(domain) {
    if (circuitCache.has(domain)) return circuitCache.get(domain);
    const v = Number(await kvGet(db, `circuit:${domain}`) || 0);
    circuitCache.set(domain, v);
    return v;
  }

  async function tripCircuit(domain, reason) {
    const now = nowFn();
    const until = now + 2 * 3600 * 1000;
    await kvSet(db, `circuit:${domain}`, String(until));
    await kvSet(db, `circuit_reason:${domain}`, String(reason).slice(0, 200));
    circuitCache.set(domain, until);
    const providerKey = domain.startsWith('fund_em') ? 'fund_em' : domain;
    await recordSourceHealth(db, providerKey, {
      status: 'error',
      message: `WAF/风控熔断至 ${new Date(until).toISOString()}：${String(reason).slice(0, 100)}`,
    }, now);
    return until;
  }

  async function getRateMult(domain) {
    if (multCache.has(domain)) return multCache.get(domain);
    const obj = await kvGetJson(db, `rate_mult:${domain}`, null);
    const mult = obj && obj.until > nowFn() ? Math.min(4, Math.max(1, obj.mult || 1)) : 1;
    multCache.set(domain, mult);
    return mult;
  }

  async function penalizeRateMult(domain, factor = 2) {
    const cur = await getRateMult(domain);
    const next = Math.min(4, Math.max(1, cur * factor));
    multCache.set(domain, next);
    await kvSetJson(db, `rate_mult:${domain}`, { mult: next, until: nowFn() + 30 * 60 * 1000 });
    return next;
  }

  async function acquireToken(domain, overrideIntervalMs) {
    const base = overrideIntervalMs || DOMAIN_LIMITS[domain] || 1000;
    const mult = await getRateMult(domain);
    const interval = Math.round(base * mult);
    const now = nowFn();
    // Atomic reservation in SQLite: each concurrent caller reserves a future slot spaced by >= interval.
    const res = await db.prepare(
      'INSERT INTO col_rate(domain, next_at) VALUES(?, ?) ' +
      'ON CONFLICT(domain) DO UPDATE SET next_at = MAX(col_rate.next_at, excluded.next_at) + ? ' +
      'RETURNING next_at',
    ).bind(domain, now + interval, interval).all();
    let reservedNext = 0;
    if (res && res.results && res.results.length) reservedNext = Number(res.results[0].next_at) || 0;
    if (!reservedNext) reservedNext = now + interval;
    const slotTime = reservedNext - interval;
    const waitMs = Math.max(0, slotTime - now);
    if (waitMs > 0) await sleepImpl(waitMs);
    return slotTime;
  }

  async function request(domain, url, opts = {}) {
    if (subrequestCount >= budgetCap) throw new SubrequestBudgetError(subrequestCount);
    const now = nowFn();
    const openUntil = await circuitOpenUntil(domain);
    if (openUntil > now) throw new WafCircuitError(domain, `open until ${openUntil}`);

    await acquireToken(domain, opts.minIntervalMs);
    if (subrequestCount >= budgetCap) throw new SubrequestBudgetError(subrequestCount);
    const timeoutMs = opts.timeoutMs || 12000;
    const headers = { ...(opts.headers || {}) };
    if (opts.jsonBody !== undefined) headers['Content-Type'] = headers['Content-Type'] || 'application/json';
    const fetchOpts = {
      method: opts.method || (opts.jsonBody !== undefined ? 'POST' : 'GET'),
      headers,
    };
    if (opts.jsonBody !== undefined) fetchOpts.body = JSON.stringify(opts.jsonBody);
    try {
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        fetchOpts.signal = AbortSignal.timeout(timeoutMs);
      }
    } catch { /* ignore */ }

    let resp;
    try {
      subrequestCount++;
      resp = await fetchImpl(url, fetchOpts);
    } catch (e) {
      throw new UpstreamRetryError(domain, `network/timeout error: ${e && e.message ? e.message : e}`, 0);
    }
    const status = resp.status;
    if (status === 401 || status === 403 || status === 412) {
      await tripCircuit(domain, `HTTP ${status} from ${url.slice(0, 100)}`);
      throw new WafCircuitError(domain, `HTTP ${status}`);
    }
    if (status === 429 || status >= 500) {
      await penalizeRateMult(domain, 2);
      throw new UpstreamRetryError(domain, `HTTP ${status}`, status);
    }
    if (status < 200 || status >= 300) {
      throw new UpstreamRetryError(domain, `unexpected HTTP ${status}`, status);
    }

    const contentType = String(resp.headers && resp.headers.get ? (resp.headers.get('content-type') || '') : '').toLowerCase();
    let bodyText;
    if (opts.encoding === 'gbk') {
      const buf = await resp.arrayBuffer();
      try { bodyText = new TextDecoder('gbk').decode(new Uint8Array(buf)); } catch { bodyText = new TextDecoder().decode(new Uint8Array(buf)); }
    } else {
      bodyText = await resp.text();
    }
    // WAF / captcha HTML detection (even when expected text, e.g. rankhandler/pingzhongdata)
    const headSample = bodyText.slice(0, 600).toLowerCase();
    const looksHtmlDoc = contentType.includes('text/html') && !(opts.expectJson && bodyText.trim().startsWith('{'));
    const looksWaf = /captcha|安全验证|访问验证|滑动验证|人机验证|verify you are|waf blocked|访问过于频繁|系统繁忙，请稍后再试/.test(headSample)
      || (looksHtmlDoc && /<html|<!doctype/.test(headSample));
    if (looksWaf) {
      await tripCircuit(domain, `WAF/HTML verification page (${contentType})`);
      throw new WafCircuitError(domain, 'WAF/HTML verification page');
    }
    if (opts.expectJson) {
      const trimmed = bodyText.trim();
      if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
        if (/^<[!/a-z]/i.test(trimmed)) {
          await tripCircuit(domain, `HTML returned instead of JSON (${contentType})`);
          throw new WafCircuitError(domain, 'HTML instead of JSON');
        }
        throw new UpstreamRetryError(domain, `non-JSON response (${contentType})`, status);
      }
    }
    return { status, text: bodyText, headers: resp.headers, contentType };
  }

  async function requestJson(domain, url, opts = {}) {
    const r = await request(domain, url, { ...opts, expectJson: true });
    try { return JSON.parse(r.text); } catch (e) { throw new UpstreamRetryError(domain, `JSON.parse failed: ${e.message}`, r.status); }
  }

  return {
    request, requestJson, acquireToken, tripCircuit, getRateMult, penalizeRateMult, circuitOpenUntil, domainLimits: DOMAIN_LIMITS,
    subrequestStats: () => ({ count: subrequestCount, maxSubrequests: budgetCap }),
  };
}
