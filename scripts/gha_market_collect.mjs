#!/usr/bin/env node
/**
 * NavPulse GitHub Actions 全市场多源采集 + 370 点曲线增量合并 + 状态包读写编排（纯 Node 22，零 D1/KV 依赖）。
 *
 * 用法：
 *   node scripts/gha_market_collect.mjs --mode=collect --lane=0/4 --sources=funds,ccb,icbc,cmb,bocwm,etfs \
 *     --state-dir=market_state --out-part=lane_parts/part-0.json [--max-curves-per-run=2000] [--soft-budget-min=28]
 *
 *   node scripts/gha_market_collect.mjs --mode=merge --parts-dir=lane_parts --state-dir=market_state \
 *     --out-dir=market_out [--prev-manifest=<url-or-file>] [--prev-releases-dir=<dir>] [--skip-min-total-guard]
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

import {
  bjParts, toNum, encodeCrossSectionItem, mergeCurvePoints, unpackCurve, bucketOf, fnv1aHex,
} from '../collector-worker/src/lib/codec.js';
import { computeSeriesReturns, mergeExArray } from '../collector-worker/src/lib/yieldCalc.js';
import { mergeItemArray } from '../collector-worker/src/lib/store.js';
import {
  FUND_FIELDS, FUND_VAL_LAST_URL, LSJZ_URL, FUND_CODE_JS_URL,
  parseFundValuationLast, parseLsjz, parsePingzhongdata, parseRankHandlerHb, parseFundCatalogChunk,
} from '../collector-worker/src/parsers/fund.js';
import {
  CCB_TRAN_URL, CCB_AJAX_HEADERS, CCB_SALE_TRAN_URL, CCB_SALE_AJAX_HEADERS,
  parseCcbListPayload, parseCcbNlcq11Payload, parseCcbHistoryTxt, buildCcbHistorySeries,
} from '../collector-worker/src/parsers/ccb.js';
import {
  ICBC_PAPI_BASE, ICBC_HEADERS, icbcManagerShort, isIcbcRetailItem, parseIcbcProductList, parseIcbcNavList,
} from '../collector-worker/src/parsers/icbc.js';
import {
  finprodHeaders, cfwebHeaders, parseCmbFinprodPage, parseCmbFilterItems, parseCmbSaValue, parseCmbNonSaValue,
} from '../collector-worker/src/parsers/cmb.js';
import {
  BOCWM_CATALOG_URL, BOCWM_NAV_URL, BOCWM_BASE, parseBocwmNavApi, parseBocwmCatalogChunk,
} from '../collector-worker/src/parsers/bocwm.js';
import { ETF_SEEDS, parseTencentQuoteText, parseTencentKline } from '../collector-worker/src/parsers/tencent.js';
import {
  SEED_ICBC, SEED_CCB, SEED_CMB, SEED_BOCWM, SEED_FUNDS, VERIFIED_ALIASES,
} from '../collector-worker/src/lib/seeds.js';
import { exportShardsToDir } from './lib/export_shards_fs.mjs';

export const MAX_CURVE_POINTS = 1500;
export const GROUPS = ['funds', 'ccb', 'cmb', 'icbc', 'bocwm', 'etfs'];
export const ALL_SOURCES = ['funds', 'ccb', 'icbc', 'cmb', 'bocwm', 'etfs'];
export const LEGACY_TLS_HOSTS = ['sinfo.ccb.com', 'finance.ccb.com', 'papi.icbc.com.cn'];
const LEGACY_HOST_SET = new Set(LEGACY_TLS_HOSTS);

const GROUP_TO_SOURCE = {
  funds: 'fund', ccb: 'ccb', cmb: 'cmb', icbc: 'icbc', bocwm: 'bocwm', etfs: 'tencent',
};
const SRC_PREFIX_TO_GROUP = {
  fund: 'funds', ccb: 'ccb', cmb: 'cmb', icbc: 'icbc', bocwm: 'bocwm', tencent: 'etfs',
};
const ALLOWED_PROVIDER_HINTS = new Set(['', 'icbc', 'ccb', 'cmb', 'bocwm', 'fund', 'tencent']);
const SUBSCRIBE_CODE_RE = /^[A-Za-z0-9]{2,24}$/;
const DAY_MS = 86400000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function log(msg) { console.log(`[gha-market ${new Date().toISOString()}] ${msg}`); }
function warn(msg) { console.warn(`[gha-market ${new Date().toISOString()}] WARN ${msg}`); }
function formatErr(e) {
  if (!e) return 'unknown error';
  if (Array.isArray(e.errors) && e.errors.length) {
    const parts = e.errors.slice(0, 3).map((x) => (x && (x.message || x.code)) || String(x)).filter(Boolean);
    return `${e.name || 'AggregateError'}${e.code ? `(${e.code})` : ''}: ${parts.join('; ') || 'all addresses failed'}`;
  }
  return e.message || e.code || String(e);
}
function cmpStr(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
function uniq(arr) { return Array.from(new Set(arr)); }

export function fnv1aNum(str) {
  return parseInt(fnv1aHex(String(str)), 16) >>> 0;
}

export function laneForCode(code, totalLanes) {
  const n = Math.max(1, Number(totalLanes) || 1);
  return fnv1aNum(code) % n;
}

export function classifyRecencySt(nd, nowMs, windowDays = 14) {
  const s = String(nd || '').trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return 'closed';
  const todayStr = bjParts(nowMs || Date.now()).dateStr;
  const ndMs = Date.parse(s + 'T00:00:00Z');
  const todayMs = Date.parse(todayStr + 'T00:00:00Z');
  if (!Number.isFinite(ndMs) || !Number.isFinite(todayMs)) return 'unknown';
  const diffDays = (todayMs - ndMs) / DAY_MS;
  return (diffDays <= windowDays && diffDays >= -windowDays) ? 'open' : 'closed';
}

function pickEffectiveLast(points, fallbackLast, nowMs) {
  const todayStr = bjParts(nowMs || Date.now()).dateStr;
  const arr = Array.isArray(points) ? points : [];
  for (let i = arr.length - 1; i >= 0; i--) {
    if (arr[i] && arr[i].date && arr[i].date <= todayStr) return arr[i];
  }
  if (fallbackLast && fallbackLast.date && fallbackLast.date <= todayStr) return fallbackLast;
  return {};
}

export function parseCliArgs(argv = process.argv.slice(2)) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    let key = a.slice(2);
    let val;
    if (key.startsWith('no-') && !key.includes('=')) {
      key = key.slice(3);
      val = false;
    } else if (key.includes('=')) {
      const idx = key.indexOf('=');
      val = key.slice(idx + 1);
      key = key.slice(0, idx);
    } else if (i + 1 < argv.length && !String(argv[i + 1]).startsWith('--')) {
      val = argv[++i];
    } else {
      val = true;
    }
    const camel = key.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
    out[camel] = val;
    out[key] = val;
  }
  return out;
}

// ---------------- HTTP 与旧 TLS 兼容层 ----------------

let _legacyAgent = null;
export function createLegacyHttpsAgent() {
  return new https.Agent({
    secureOptions: crypto.constants.SSL_OP_LEGACY_SERVER_CONNECT,
    family: 4,
    keepAlive: true,
    maxSockets: 32,
  });
}
function getLegacyAgent() {
  if (!_legacyAgent) _legacyAgent = createLegacyHttpsAgent();
  return _legacyAgent;
}

const _domainSlots = new Map();
async function throttle(domain, intervalMs = 0, jitterMs = 0) {
  if (!intervalMs && !jitterMs) return;
  const now = Date.now();
  const slot = Math.max(now, _domainSlots.get(domain) || 0);
  const step = Math.max(0, intervalMs) + (jitterMs > 0 ? Math.floor(Math.random() * (jitterMs + 1)) : 0);
  // 同步预留槽位（无 await），保证并发请求起点间隔也 >= intervalMs
  _domainSlots.set(domain, slot + step);
  const wait = slot - now;
  if (wait > 0) await sleep(wait);
}

function looksLikeWaf(status, contentType, text, expectJson, allowHtml = false) {
  const ct = String(contentType || '').toLowerCase();
  const head = String(text || '').slice(0, 800);
  const headLower = head.toLowerCase();
  if (status === 401 || status === 403 || status === 412) return true;
  if (/captcha|安全验证|访问验证|滑动验证|人机验证|verify you are|waf blocked|访问过于频繁/.test(head)) return true;
  if (!allowHtml && ct.includes('text/html') && /<html|<!doctype/.test(headLower)) return true;
  const trimmed = String(text || '').trim();
  if (expectJson && trimmed.startsWith('<') && /^<[!/a-z]/i.test(trimmed)) return true;
  return false;
}

export function rawHttpRequest(urlStr, opts = {}, redirectsLeft = 4) {
  const {
    method = 'GET', headers = {}, body = null, timeoutMs = 15000, encoding = 'utf8',
  } = opts;
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { reject(e); return; }
    const isHttp = u.protocol === 'http:';
    const lib = isHttp ? http : https;
    const isLegacy = !isHttp && LEGACY_HOST_SET.has(u.hostname.toLowerCase());
    const reqHeaders = {
      'User-Agent': UA,
      'Accept-Encoding': 'gzip, deflate, br',
      ...headers,
    };
    let payload = null;
    if (body !== null && body !== undefined) {
      payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
      if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
        reqHeaders['Content-Length'] = payload.length;
      }
    }
    const reqOpts = {
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || undefined,
      path: u.pathname + u.search,
      method,
      headers: reqHeaders,
      timeout: timeoutMs,
      family: 4,
    };
    if (isLegacy) {
      reqOpts.agent = getLegacyAgent();
      reqOpts.secureOptions = crypto.constants.SSL_OP_LEGACY_SERVER_CONNECT;
    }

    const req = lib.request(reqOpts, (res) => {
      const status = res.statusCode || 0;
      const loc = res.headers.location;
      if (status >= 300 && status < 400 && loc && redirectsLeft > 0) {
        res.resume();
        const nextUrl = new URL(loc, u).toString();
        const nextOpts = status === 303 && method !== 'GET'
          ? { ...opts, method: 'GET', body: null, jsonBody: undefined } : opts;
        resolve(rawHttpRequest(nextUrl, nextOpts, redirectsLeft - 1));
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(Buffer.from(c)));
      res.on('end', () => {
        try {
          let buf = Buffer.concat(chunks);
          const enc = String(res.headers['content-encoding'] || '').toLowerCase();
          if (enc.includes('gzip')) buf = zlib.gunzipSync(buf);
          else if (enc.includes('deflate')) {
            try { buf = zlib.inflateSync(buf); } catch { buf = zlib.inflateRawSync(buf); }
          } else if (enc.includes('br')) buf = zlib.brotliDecompressSync(buf);
          const text = encoding === 'gbk'
            ? new TextDecoder('gbk').decode(buf)
            : new TextDecoder('utf-8').decode(buf);
          resolve({
            status,
            headers: res.headers,
            contentType: String(res.headers['content-type'] || ''),
            buffer: buf,
            text,
          });
        } catch (e) {
          reject(e);
        }
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error(`request timeout after ${timeoutMs}ms`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export async function httpRequest(urlStr, opts = {}) {
  const {
    method = opts.jsonBody !== undefined ? 'POST' : 'GET',
    headers = {}, jsonBody, body, timeoutMs = 15000, encoding = 'utf8',
    retries = 2, retryDelayMs = 600, expectJson = false, allowHtml = false,
    domain = 'default', intervalMs = 0, jitterMs = 0,
  } = opts;
  const bodyToSend = jsonBody !== undefined ? JSON.stringify(jsonBody) : body;
  const hdrs = { ...headers };
  if (jsonBody !== undefined && !Object.keys(hdrs).some((k) => k.toLowerCase() === 'content-type')) {
    hdrs['Content-Type'] = 'application/json';
  }

  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    await throttle(domain, intervalMs, jitterMs);
    try {
      const res = await rawHttpRequest(urlStr, { method, headers: hdrs, body: bodyToSend, timeoutMs, encoding });
      const waf = looksLikeWaf(res.status, res.contentType, res.text, expectJson, allowHtml) && (res.status !== 429);
      if (waf) {
        const e = new Error(`WAF/HTML response (HTTP ${res.status}) for ${urlStr.slice(0, 100)}`);
        e.waf = true;
        e.status = res.status;
        throw e;
      }
      if (res.status === 429 || res.status >= 500 || res.status < 200 || res.status >= 300) {
        const e = new Error(`HTTP ${res.status} for ${urlStr.slice(0, 100)}`);
        e.status = res.status;
        e.retryable = res.status === 429 || res.status >= 500;
        throw e;
      }
      let json;
      if (expectJson) {
        const trimmed = res.text.trim();
        try { json = JSON.parse(trimmed); } catch (e) {
          const pe = new Error(`JSON.parse failed for ${urlStr.slice(0, 80)}: ${e.message}`);
          pe.status = res.status;
          throw pe;
        }
      }
      return { ...res, json };
    } catch (e) {
      lastErr = e;
      if (attempt < retries) {
        const isWafOr429 = e.waf || e.status === 429;
        await sleep(isWafOr429 ? retryDelayMs * 3 * (attempt + 1) : retryDelayMs * (attempt + 1));
      }
    }
  }
  throw lastErr;
}

export async function mapPool(items, concurrency, worker) {
  const list = Array.isArray(items) ? items : [];
  const out = new Array(list.length);
  let next = 0;
  async function runner() {
    while (true) {
      const idx = next++;
      if (idx >= list.length) return;
      out[idx] = await worker(list[idx], idx);
    }
  }
  const n = Math.max(1, Math.min(Number(concurrency) || 1, list.length || 1));
  await Promise.all(Array.from({ length: n }, () => runner()));
  return out;
}

// ---------------- 状态包读写（原子写 + 损坏文件防覆盖）----------------

function atomicWriteFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Math.floor(Math.random() * 1e6)}`;
  fs.writeFileSync(tmp, content);
  try {
    fs.renameSync(tmp, filePath);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    fs.writeFileSync(filePath, content);
  }
}

function atomicWriteJson(filePath, obj, protectedPaths = null) {
  if (protectedPaths && protectedPaths.has(path.resolve(filePath))) {
    warn(`state file ${filePath} was unreadable on load and unrecovered; refusing to overwrite it`);
    return false;
  }
  atomicWriteFile(filePath, JSON.stringify(obj));
  return true;
}

export function loadState(stateDir) {
  stateDir = path.resolve(stateDir || 'market_state');
  const protectedPaths = new Set();
  const groupsDir = path.join(stateDir, 'groups');
  const curvesDir = path.join(stateDir, 'curves');

  const hasAnyFile = fs.existsSync(stateDir) && (
    fs.existsSync(path.join(stateDir, 'meta.json')) ||
    (fs.existsSync(groupsDir) && fs.readdirSync(groupsDir).some((f) => f.endsWith('.json'))) ||
    (fs.existsSync(curvesDir) && fs.readdirSync(curvesDir).some((f) => f.endsWith('.json')))
  );

  function readProtected(filePath, fallback) {
    if (!fs.existsSync(filePath)) return fallback;
    try {
      const v = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (v && typeof v === 'object') return v;
    } catch (e) {
      warn(`failed to load state file ${filePath}: ${e.message}`);
    }
    protectedPaths.add(path.resolve(filePath));
    return fallback;
  }

  const meta = readProtected(path.join(stateDir, 'meta.json'), {});
  const groups = {};
  for (const g of GROUPS) {
    groups[g] = readProtected(path.join(groupsDir, `${g}.json`), {});
    if (!groups[g] || typeof groups[g] !== 'object' || Array.isArray(groups[g])) groups[g] = {};
  }
  const curves = {};
  if (fs.existsSync(curvesDir)) {
    for (const f of fs.readdirSync(curvesDir)) {
      if (!/^\d{1,3}\.json$/.test(f)) continue;
      const obj = readProtected(path.join(curvesDir, f), {});
      for (const [pk, c] of Object.entries(obj || {})) {
        if (c && c.d0 && Array.isArray(c.rows) && c.rows.length) curves[pk] = c;
      }
    }
  }
  const curveMeta = readProtected(path.join(stateDir, 'curve_meta.json'), {});
  const prevManifest = readProtected(path.join(stateDir, 'manifest.json'), null);
  const isColdStart = !hasAnyFile;

  return {
    stateDir,
    isColdStart,
    protectedPaths,
    groups,
    curves,
    curveMeta: curveMeta && typeof curveMeta === 'object' ? curveMeta : {},
    prevManifest: prevManifest && prevManifest.schema === 2 ? prevManifest : null,
    ccbMeta: meta.ccb_meta && typeof meta.ccb_meta === 'object' ? meta.ccb_meta : {},
    icbcEnro: meta.icbc_enro && typeof meta.icbc_enro === 'object' ? meta.icbc_enro : {},
    cursors: meta.cursors && typeof meta.cursors === 'object' ? meta.cursors : {},
    sourcesHealth: meta.sources_health && typeof meta.sources_health === 'object' ? meta.sources_health : {},
    userCodes: normalizeUserCodes(meta.user_codes || {}),
    pages: meta.pages && typeof meta.pages === 'object' ? meta.pages : {},
  };
}

function normalizeUserCodes(raw) {
  const out = { fund: [], icbc: [], ccb: [], cmb: [], bocwm: [], tencent: [] };
  if (raw && typeof raw === 'object') {
    for (const k of Object.keys(out)) {
      if (Array.isArray(raw[k])) out[k] = uniq(raw[k].map((x) => String(x).trim()).filter(Boolean)).slice(-2000);
    }
  }
  return out;
}

export function saveState(stateDir, data, resultManifest, nowMs) {
  const protectedPaths = data.protectedPaths || new Set();
  fs.mkdirSync(stateDir, { recursive: true });
  for (const g of GROUPS) {
    atomicWriteJson(path.join(stateDir, 'groups', `${g}.json`), data.groups[g] || {}, protectedPaths);
  }
  const bucketObjs = {};
  for (const [pk, c] of Object.entries(data.curves || {})) {
    if (!c || !c.rows || !c.rows.length) continue;
    const b = bucketOf(pk);
    if (!bucketObjs[b]) bucketObjs[b] = {};
    bucketObjs[b][pk] = c;
  }
  for (const [bStr, obj] of Object.entries(bucketObjs)) {
    atomicWriteJson(path.join(stateDir, 'curves', `${bStr}.json`), obj, protectedPaths);
  }
  atomicWriteJson(path.join(stateDir, 'curve_meta.json'), data.curveMeta || {}, protectedPaths);
  const meta = {
    schema: 1,
    updated_at: new Date(nowMs).toISOString(),
    last_version: resultManifest ? resultManifest.version : '',
    ccb_meta: data.ccbMeta || {},
    icbc_enro: data.icbcEnro || {},
    cursors: data.cursors || {},
    sources_health: data.sourcesHealth || {},
    user_codes: data.userCodes || {},
    pages: data.pages || {},
  };
  atomicWriteJson(path.join(stateDir, 'meta.json'), meta, protectedPaths);
  if (resultManifest) atomicWriteJson(path.join(stateDir, 'manifest.json'), resultManifest, protectedPaths);
}

// ---------------- 采集辅助与上下文 ----------------

function normCcbMetaEntry(v) {
  if (!v) return null;
  if (typeof v === 'string') {
    const parts = v.split('|');
    if (parts.length >= 2 && parts[0]) return { marketId: parts[0], agencyId: parts[1] || '', subType: parts[2] || '' };
    return null;
  }
  if (typeof v === 'object') {
    const marketId = String(v.marketId || '').trim();
    const agencyId = String(v.agencyId || '').trim();
    const subType = String(v.subType || '').trim();
    if (!marketId || !agencyId) return null;
    return { marketId, agencyId, subType };
  }
  return null;
}

function maxNdOfRows(rowMap) {
  let m = '';
  for (const r of Object.values(rowMap || {})) {
    if (Array.isArray(r) && typeof r[5] === 'string' && r[5] > m) m = r[5];
  }
  return m;
}

// 合并曲线点时保留既有同日非空 change_pct（防止估值接口无涨跌幅覆盖历史复权涨跌幅）
function mergePointsPreservingChangePct(prevCurve, incomingPoints) {
  if (!prevCurve || !Array.isArray(prevCurve.rows) || !prevCurve.rows.length || !Array.isArray(incomingPoints) || !incomingPoints.length) {
    return incomingPoints;
  }
  const prevUnpacked = unpackCurve(prevCurve).points;
  const pctByDate = new Map();
  for (const pt of prevUnpacked) {
    if (pt && pt.date && pt.change_pct !== null && pt.change_pct !== undefined) {
      pctByDate.set(pt.date, pt.change_pct);
    }
  }
  if (!pctByDate.size) return incomingPoints;
  return incomingPoints.map((pt) => {
    if (!pt || !pt.date) return pt;
    if ((pt.change_pct === null || pt.change_pct === undefined) && pctByDate.has(pt.date)) {
      return { ...pt, change_pct: pctByDate.get(pt.date) };
    }
    return pt;
  });
}

// 公募基金非年化累计区间涨跌幅（避免把 30 天 +1% 误写成 12.87% 年化）
function computeFundIntervalReturns(points, asOfDate) {
  const valid = (points || [])
    .filter((p) => p && p.date && (!asOfDate || p.date <= asOfDate) && Number(p.unit_nav) > 0)
    .sort((a, b) => cmpStr(a.date, b.date));
  const out = { ret7d: null, ret1m: null, ret3m: null, ret1y: null, drawdown60d: null };
  if (valid.length < 2) return out;
  const toDays = (s) => Math.floor(Date.parse(s + 'T00:00:00Z') / 86400000);
  const end = valid[valid.length - 1];
  const endDay = toDays(end.date);
  const endNav = Number(end.unit_nav);
  const pick = (minSpan, maxSpan, targetSpan) => {
    let best = null;
    let bestDist = Infinity;
    for (let i = valid.length - 2; i >= 0; i--) {
      const span = endDay - toDays(valid[i].date);
      if (span < minSpan || span > maxSpan) continue;
      const dist = Math.abs(span - targetSpan);
      if (dist < bestDist) { bestDist = dist; best = valid[i]; }
    }
    if (!best || !(Number(best.unit_nav) > 0)) return null;
    const pct = ((endNav / Number(best.unit_nav)) - 1) * 100;
    if (!Number.isFinite(pct) || Math.abs(pct) > 500) return null;
    return Math.round(pct * 100) / 100;
  };
  out.ret7d = pick(5, 16, 7);
  out.ret1m = pick(20, 48, 30);
  out.ret3m = pick(65, 125, 90);
  out.ret1y = pick(240, 410, 365);
  const last60 = valid.slice(-60);
  // 优先使用官方复权 change_pct 链式累乘计算回撤（兼容除息日单位净值跳降），缺失时回退净值比
  let equity = 1;
  let peak = 1;
  let minDd = 0;
  for (let i = 1; i < last60.length; i++) {
    const chg = Number(last60[i].change_pct);
    if (last60[i].change_pct !== null && last60[i].change_pct !== undefined && Number.isFinite(chg) && chg > -99 && chg < 200) {
      equity *= (1 + chg / 100);
    } else {
      const prevNav = Number(last60[i - 1].unit_nav);
      const curNav = Number(last60[i].unit_nav);
      if (prevNav > 0 && curNav > 0) equity *= (curNav / prevNav);
    }
    if (equity > peak) peak = equity;
    const dd = (equity / peak - 1) * 100;
    if (dd < minDd) minDd = dd;
  }
  out.drawdown60d = Math.round(Math.min(0, minDd) * 100) / 100;
  return out;
}

// 根据已合并曲线重算收益指标并回填截面（银行理财用折算年化，公募基金用非年化区间涨跌）
export function buildRowFromCurve(existingRow, pk, packedCurve, nowMs, extra = {}) {
  const todayBj = bjParts(nowMs).dateStr;
  const t = packedCurve.t || extra.uk || 'nav';
  const uk = (extra.uk === 'market' || t === 'market') ? 'market' : ((extra.uk === 'income' || t === 'income') ? 'income' : 'nav');
  const points = unpackCurve(packedCurve).points;
  const isMutualFundNav = String(pk || '').startsWith('fund:') && uk === 'nav';
  const metrics = isMutualFundNav
    ? { ...computeFundIntervalReturns(points, todayBj), calcY7Compound: null }
    : computeSeriesReturns(points, uk === 'income' ? 'income' : 'nav', todayBj);
  const last = pickEffectiveLast(points, null, nowMs);
  const code = extra.code || (existingRow && existingRow[1]) || pk.slice(pk.indexOf(':') + 1);
  const ex = mergeExArray(existingRow ? existingRow[12] : null, {
    ret1m: metrics.ret1m, ret3m: metrics.ret3m, ret1y: metrics.ret1y, ret7d: metrics.ret7d,
    drawdown60d: points.length >= 2 ? metrics.drawdown60d : null,
  });
  const st = extra.st || (last.date ? classifyRecencySt(last.date, nowMs) : ((existingRow && existingRow[10]) || 'unknown'));
  const rec = {
    key: pk,
    code,
    name: extra.name || (existingRow && existingRow[2]) || code,
    mgr: extra.mgr || '',
    uk,
    nd: last.date || '',
    nav: uk === 'income' ? null : (last.unit_nav ?? null),
    w: uk === 'income' ? (last.wanshou ?? null) : null,
    y7: uk === 'income' ? (last.yield7d_pct ?? metrics.calcY7Compound ?? null) : null,
    rk: extra.rk || '',
    st,
    ex,
  };
  if (extra.regCode || extra.termText || extra.minBuy !== undefined) {
    rec.ex = mergeExArray(ex, {
      ...(extra.regCode ? { 0: extra.regCode } : {}),
      ...(extra.termText ? { 1: extra.termText } : {}),
      ...(extra.minBuy !== undefined ? { 2: extra.minBuy } : {}),
    });
  }
  const encoded = encodeCrossSectionItem(rec);
  const merged = mergeItemArray(existingRow || null, encoded);
  if (uk === 'income') {
    if (merged[8] === null || merged[8] === undefined) {
      merged[8] = metrics.calcY7Compound ?? rec.y7 ?? merged[8] ?? null;
    }
    if (merged[5] === last.date && rec.y7 !== null && rec.y7 !== undefined) merged[8] = rec.y7;
  }
  return merged;
}

function createLaneContext({ args, laneIdx, totalLanes, sources, state }) {
  const nowMs = Date.now();
  const softBudgetMin = args.softBudgetMin !== undefined ? Number(args.softBudgetMin) : 28;
  const deadlineMs = Number.isFinite(softBudgetMin) && softBudgetMin > 0 ? nowMs + softBudgetMin * 60000 : Infinity;
  let interrupted = false;
  const onSig = () => { interrupted = true; warn('received termination signal, stopping after current batch and saving partial lane result'); };
  process.on('SIGINT', onSig);
  process.on('SIGTERM', onSig);

  const part = {
    kind: 'gha_lane_part',
    schema: 1,
    lane: laneIdx,
    total_lanes: totalLanes,
    sources,
    started_at: new Date(nowMs).toISOString(),
    finished_at: '',
    groups: Object.fromEntries(GROUPS.map((g) => [g, {}])),
    curves: {},
    curve_fetched: {},
    curve_attempted: {},
    curve_full_v2: {},
    curve_empty: {},
    ccb_meta: {},
    icbc_enro: {},
    pages: {},
    cursors: {},
    sources_health: {},
    user_codes: Object.fromEntries(Object.keys(state.userCodes).map((k) => [k, []])),
    fund_money_rank: {},
    subscribe_processed: [],
    soft_budget_hit: false,
    stats: {},
  };

  const doneSubscribeKeys = new Set();
  const ctx = {
    args, laneIdx, totalLanes, sources, state, part, nowMs, todayBj: bjParts(nowMs).dateStr,
    maxCurvesPerRun: Number(args.maxCurvesPerRun || process.env.MAX_CURVES_PER_RUN || 2000) || 2000,
    subscribeByProvider: { fund: new Set(), icbc: new Set(), ccb: new Set(), cmb: new Set(), bocwm: new Set(), tencent: new Set() },
    subscribeRawByKey: new Map(),
    softStop() {
      if (interrupted || Date.now() > deadlineMs) {
        part.soft_budget_hit = true;
        return true;
      }
      return false;
    },
    cleanupSignals() {
      process.off('SIGINT', onSig);
      process.off('SIGTERM', onSig);
    },
    getCurve(pk) { return part.curves[pk] || state.curves[pk] || null; },
    mergeCurve(pk, points, type, now = Date.now(), fromFullFetch = false) {
      const prev = part.curves[pk] || state.curves[pk] || null;
      const safePoints = mergePointsPreservingChangePct(prev, points);
      const res = mergeCurvePoints(prev, safePoints, type || (prev && prev.t) || 'nav', MAX_CURVE_POINTS);
      if (res.curve && res.curve.rows && res.curve.rows.length) {
        part.curves[pk] = res.curve;
        if (fromFullFetch || (points && points.length)) part.curve_fetched[pk] = now;
      }
      return res;
    },
    upsertRow(group, rec) {
      let arr;
      try { arr = Array.isArray(rec) ? rec : encodeCrossSectionItem(rec); } catch (e) { warn(`skip invalid row in ${group}: ${e.message}`); return null; }
      if (!arr || !arr[0] || !part.groups[group]) return null;
      const existing = part.groups[group][arr[0]] || state.groups[group]?.[arr[0]] || null;
      const merged = mergeItemArray(existing, arr);
      part.groups[group][arr[0]] = merged;
      return merged;
    },
    applyCurveRow(pk, ukHint, extra = {}) {
      const curve = part.curves[pk] || state.curves[pk] || null;
      if (!curve || !curve.rows || !curve.rows.length) return null;
      const group = SRC_PREFIX_TO_GROUP[String(pk).split(':')[0]];
      if (!group || !part.groups[group]) return null;
      const existing = part.groups[group][pk] || state.groups[group]?.[pk] || null;
      const row = buildRowFromCurve(existing, pk, curve, nowMs, { uk: ukHint || curve.t, ...extra });
      part.groups[group][pk] = row;
      return row;
    },
    getCcbMeta(code) {
      return normCcbMetaEntry(part.ccb_meta[code]) || normCcbMetaEntry(state.ccbMeta[code]) || null;
    },
    addUserCode(provider, code) {
      if (!part.user_codes[provider]) part.user_codes[provider] = [];
      if (code && !part.user_codes[provider].includes(code)) part.user_codes[provider].push(code);
    },
    markSubscribeProcessed(subItem) {
      if (!subItem || !subItem.raw) return;
      const k = `${subItem.raw.code}|${subItem.raw.provider_hint || ''}`;
      if (doneSubscribeKeys.has(k)) return;
      doneSubscribeKeys.add(k);
      part.subscribe_processed.push({ code: subItem.raw.code, provider_hint: subItem.raw.provider_hint || '' });
      ctx.addUserCode(subItem.provider, subItem.code);
    },
  };
  return ctx;
}

// ---------------- 外部按需订阅池 ----------------

async function fetchSubscribeQueue(state) {
  const apiBase = String(process.env.SYNC_API_BASE || '').trim();
  const token = String(process.env.COLLECTOR_ADMIN_TOKEN || '').trim();
  if (!apiBase || !token) return [];
  const url = `${apiBase.replace(/\/+$/, '')}/api/subscribe-queue?limit=100`;
  try {
    const res = await httpRequest(url, {
      method: 'GET',
      headers: { 'X-Admin-Token': token, Accept: 'application/json' },
      expectJson: true,
      timeoutMs: 12000,
      retries: 1,
      domain: 'sync_api',
      intervalMs: 200,
    });
    const items = Array.isArray(res.json && res.json.items) ? res.json.items : [];
    const out = [];
    for (const raw of items) {
      if (!raw || typeof raw.code !== 'string') continue;
      const hint = String(raw.provider_hint || '').trim().toLowerCase();
      const rawCode = raw.code.trim();
      let provider = '';
      let code = rawCode;
      if (['icbc', 'ccb', 'cmb', 'bocwm', 'fund', 'tencent'].includes(hint)) provider = hint;
      if (rawCode.includes(':')) {
        const [p, rest] = rawCode.split(':', 2);
        if (!provider && SRC_PREFIX_TO_GROUP[p]) provider = p;
        if (rest) code = rest;
      }
      if (!provider) {
        if (/^\d{6}$/.test(code)) provider = 'fund';
        else if (/^(sh|sz|bj)\d{6}$/i.test(code)) provider = 'tencent';
        else {
          for (const g of GROUPS) {
            const found = Object.values(state.groups[g] || {}).find((r) => String(r[1]).toUpperCase() === code.toUpperCase());
            if (found) { provider = found[11] === 'fund' ? 'fund' : found[11]; break; }
          }
        }
      }
      if (!provider || !code) continue;
      if (provider === 'tencent') code = code.toLowerCase();
      out.push({ provider, code, raw: { code: raw.code, provider_hint: raw.provider_hint || '' } });
    }
    log(`subscribe-queue fetched ${out.length} routable items`);
    return out;
  } catch (e) {
    warn(`subscribe-queue fetch failed (ignored, non-blocking): ${e.message}`);
    return [];
  }
}

async function ackSubscribeQueue(entries) {
  const apiBase = String(process.env.SYNC_API_BASE || '').trim();
  const token = String(process.env.COLLECTOR_ADMIN_TOKEN || '').trim();
  if (!apiBase || !token || !entries.length) return { acked: 0 };
  const valid = [];
  const seen = new Set();
  for (const e of entries) {
    if (!e || typeof e.code !== 'string') continue;
    const code = e.code.toUpperCase();
    const hint = String(e.provider_hint || '');
    if (!SUBSCRIBE_CODE_RE.test(code) || !ALLOWED_PROVIDER_HINTS.has(hint)) continue;
    const k = `${code}|${hint}`;
    if (seen.has(k)) continue;
    seen.add(k);
    valid.push({ code, provider_hint: hint });
  }
  let acked = 0;
  for (let i = 0; i < valid.length; i += 100) {
    const chunk = valid.slice(i, i + 100);
    try {
      await httpRequest(`${apiBase.replace(/\/+$/, '')}/api/subscribe-queue/ack`, {
        method: 'POST',
        jsonBody: { codes: chunk },
        headers: { 'X-Admin-Token': token, 'Content-Type': 'application/json' },
        expectJson: true,
        timeoutMs: 12000,
        retries: 1,
        domain: 'sync_api',
      });
      acked += chunk.length;
    } catch (e) {
      warn(`subscribe-queue ack failed for chunk of ${chunk.length} (non-blocking): ${e.message}`);
    }
  }
  if (acked) log(`subscribe-queue acked ${acked} codes`);
  return { acked };
}

// ---------------- 各数据源采集器 ----------------

async function collectFunds(ctx) {
  const { part, state, laneIdx, totalLanes } = ctx;
  const stats = { catalog: 0, quoted: 0, batchesTotal: 0, batchesFailed: 0, curves: 0, curveFailed: 0, rankY7: 0 };
  let catalogFailed = false;
  const ukMap = {};
  for (const [pk, row] of Object.entries(state.groups.funds || {})) {
    const code = String(row[1] || pk.slice(5));
    if (row[4] === 'income' || row[4] === 'nav') ukMap[code] = row[4];
  }

  // 1. 全量代码自举 fundcode_search.js
  let catalogItems = [];
  try {
    const res = await httpRequest(FUND_CODE_JS_URL, {
      headers: { Referer: 'https://fund.eastmoney.com/' },
      timeoutMs: 30000, retries: 2, domain: 'fund_em_web', intervalMs: 300,
    });
    let pos = 0;
    let guard = 0;
    while (pos < res.text.length && guard++ < 5000) {
      const r = parseFundCatalogChunk(res.text, pos, 65536);
      catalogItems.push(...r.items);
      if (r.done || r.nextPos <= pos) break;
      pos = r.nextPos;
    }
  } catch (e) {
    catalogFailed = true;
    warn(`fund catalog fetch failed, fallback to state codes: ${e.message}`);
  }

  const codeSet = new Set();
  for (const it of catalogItems) {
    codeSet.add(it.code);
    if (!ukMap[it.code] || ukMap[it.code] !== 'income') {
      if (it.uk === 'income') ukMap[it.code] = 'income';
      else if (!ukMap[it.code]) ukMap[it.code] = 'nav';
    }
    if (laneIdx === 0) {
      ctx.upsertRow('funds', {
        key: `fund:${it.code}`, code: it.code, name: it.name, mgr: '', uk: ukMap[it.code] || it.uk || 'nav',
        nd: '', nav: null, w: null, y7: null, rk: '', st: 'unknown', src: 'fund', ex: null,
      });
    }
  }
  if (!catalogItems.length) {
    for (const code of Object.keys(ukMap)) codeSet.add(code);
    for (const c of SEED_FUNDS) codeSet.add(c);
  }
  stats.catalog = catalogItems.length;
  log(`funds catalog codes=${codeSet.size} (lane ${laneIdx}/${totalLanes} quotes assigned by index mod)`);

  // 2. FundValuationLast：200 码/批、8 并发、失败重试 2 次并统计失败率
  const allCodes = Array.from(codeSet).sort(cmpStr);
  const laneCodes = allCodes.filter((_, i) => i % totalLanes === laneIdx);
  const batches = [];
  for (let i = 0; i < laneCodes.length; i += 200) batches.push(laneCodes.slice(i, i + 200));
  stats.batchesTotal = batches.length;

  let loggedBatchErrs = 0;
  await mapPool(batches, 8, async (batch) => {
    if (ctx.softStop()) { stats.batchesFailed++; return; }
    const url = `${FUND_VAL_LAST_URL}?FCODES=${batch.join(',')}&FIELDS=${FUND_FIELDS}`;
    try {
      let json;
      try {
        const res = await httpRequest(url, {
          headers: { Referer: 'https://fund.eastmoney.com/' },
          expectJson: true, timeoutMs: 20000, retries: 2, retryDelayMs: 800,
          domain: 'fund_em', intervalMs: 80,
        });
        json = res.json;
      } catch (e1) {
        // 兜底一次原生 fetch（独立连接池/DNS 栈）
        const r2 = await fetch(url, {
          headers: { 'User-Agent': UA, Referer: 'https://fund.eastmoney.com/' },
          signal: AbortSignal.timeout(20000),
        });
        if (!r2.ok) throw e1;
        json = JSON.parse(await r2.text());
      }
      const items = parseFundValuationLast(json, (c) => ukMap[c] || 'nav');
      for (const it of items) {
        if (!it.nd || it.nd > ctx.todayBj) continue;
        ctx.upsertRow('funds', { ...it, st: 'open' });
        stats.quoted++;
        if (ctx.getCurve(it.key) && it.point && it.point.date) {
          ctx.mergeCurve(it.key, [it.point], it.uk);
        }
      }
    } catch (e) {
      stats.batchesFailed++;
      if (loggedBatchErrs < 3) {
        loggedBatchErrs++;
        warn(`funds FundValuationLast lane ${laneIdx} batch failed: ${formatErr(e)}`);
      }
    }
  });
  const failureRate = stats.batchesTotal ? stats.batchesFailed / stats.batchesTotal : 0;
  log(`funds FundValuationLast lane ${laneIdx}: quoted=${stats.quoted}, batches ok=${stats.batchesTotal - stats.batchesFailed}/${stats.batchesTotal}, failureRate=${(failureRate * 100).toFixed(2)}%`);

  // 3. 货币基金 7 日年化榜 rankhandler（lane 0 统一抓取并广播映射到 part，merge 时应用到全量货基）
  if (laneIdx === 0) {
    try {
      let page = 1;
      let total = 100;
      const maxPages = 40;
      while (page <= Math.min(Math.ceil(total / 100) || 1, maxPages)) {
        if (ctx.softStop()) break;
        const url = `https://fund.eastmoney.com/data/rankhandler.aspx?op=ph&dt=hb&ft=hb&rs=&gs=0&sc=7r&st=desc&sd=&ed=&qdii=&tabSubtype=,,,,,&pi=${page}&pn=100&dx=0&v=0.2`;
        const res = await httpRequest(url, {
          headers: { Referer: 'https://fund.eastmoney.com/data/fundranking.html' },
          timeoutMs: 18000, retries: 2, domain: 'fund_em_web', intervalMs: 300,
        });
        const parsed = parseRankHandlerHb(res.text);
        total = Number(parsed.total) || 0;
        for (const it of parsed.items) {
          part.fund_money_rank[it.code] = { y7: it.y7, w: it.w, nd: it.nd, name: it.name };
          ukMap[it.code] = 'income';
          ctx.upsertRow('funds', {
            key: it.key, code: it.code, name: it.name, uk: 'income', nd: it.nd,
            nav: null, w: it.w, y7: it.y7, st: 'open',
          });
          stats.rankY7++;
        }
        if (!parsed.items.length) break;
        page++;
      }
      log(`funds money rankhandler y7 entries=${stats.rankY7}, total=${total}`);
    } catch (e) {
      warn(`money rankhandler failed: ${e.message}`);
    }
  }

  // 4. SEED_FUNDS + 订阅池 lsjz 历史曲线
  const subCodes = Array.from(ctx.subscribeByProvider.fund || []);
  const fundCurvePool = Array.from(ctx.state.userCodes.fund || []);
  const candidates = uniq([...subCodes, ...SEED_FUNDS, ...fundCurvePool]).filter((c) => /^\d{6}$/.test(c));
  const laneCands = candidates.filter((c) => laneForCode(c, totalLanes) === laneIdx).slice(0, ctx.maxCurvesPerRun);

  for (const code of laneCands) {
    if (ctx.softStop()) break;
    const pk = `fund:${code}`;
    let parsed = null;
    try {
      const lsjzUrl = `${LSJZ_URL}?fundCode=${code}&pageIndex=1&pageSize=${MAX_CURVE_POINTS}`;
      const res = await httpRequest(lsjzUrl, {
        headers: { Referer: 'https://fundf10.eastmoney.com/' },
        expectJson: true, timeoutMs: 15000, retries: 2, domain: 'fund_em', intervalMs: 150,
      });
      const p = parseLsjz(res.json);
      if (p.points.length) parsed = p;
    } catch { /* fallback to pingzhongdata */ }
    if (!parsed || !parsed.points.length) {
      try {
        const res = await httpRequest(`https://fund.eastmoney.com/pingzhongdata/${code}.js`, {
          headers: { Referer: `https://fund.eastmoney.com/${code}.html` },
          timeoutMs: 15000, retries: 1, domain: 'fund_em_web', intervalMs: 200,
        });
        const p = parsePingzhongdata(res.text);
        if (p.points.length) parsed = p;
      } catch { /* ignore */ }
    }
    part.curve_attempted[pk] = Date.now();
    if (parsed && parsed.points.length) {
      ctx.mergeCurve(pk, parsed.points, parsed.uk, Date.now(), true);
      const last = pickEffectiveLast(parsed.points, null, Date.now());
      ctx.upsertRow('funds', {
        key: pk, code, name: (state.groups.funds[pk] && state.groups.funds[pk][2]) || code,
        uk: parsed.uk, nd: last.date || '', nav: parsed.uk === 'income' ? null : last.unit_nav,
        w: parsed.uk === 'income' ? last.wanshou : null,
        y7: parsed.uk === 'income' ? last.yield7d_pct : null, st: 'open',
      });
      ctx.applyCurveRow(pk, parsed.uk, { st: 'open' });
      stats.curves++;
      ctx.markSubscribeProcessed(ctx.subscribeRawByKey.get(`fund:${code}`));
    } else {
      stats.curveFailed++;
    }
  }

  part.stats.funds = stats;
  part.sources_health.fund = {
    provider: 'fund',
    status: (failureRate >= 0.8 && stats.quoted === 0) ? 'error' : (failureRate > 0.05 || catalogFailed ? 'degraded' : 'ok'),
    count: stats.quoted,
    as_of: '',
    checked_at: new Date().toISOString(),
    message: `catalog=${stats.catalog}, quoted=${stats.quoted}, valBatchFailureRate=${(failureRate * 100).toFixed(2)}%, rankY7=${stats.rankY7}, curves=${stats.curves}`,
  };
}

async function fetchCcbNlc165Page(page, code = '') {
  const params = new URLSearchParams({
    CCB_IBSVersion: 'V5', SERVLET_NAME: 'WCCMainPlatV5', TXCODE: 'NLC165', Rs_MtdCd: '1',
    REC_IN_PAGE: '20', PAGE_JUMP: String(Math.max(1, page)), // 严格 REC_IN_PAGE=20
  });
  if (code) params.set('IvsmPd_ECD', code);
  const url = `${CCB_TRAN_URL}?${params.toString()}`;
  const res = await httpRequest(url, {
    headers: CCB_AJAX_HEADERS, timeoutMs: 20000, retries: 2, expectJson: true,
    domain: 'ccb', intervalMs: 2000, jitterMs: 400, // >= 2.0s 间隔 + 0~20% 正向抖动
  });
  return parseCcbListPayload(res.text);
}

async function fetchCcbNlcq11Page(sel, page) {
  const params = new URLSearchParams({
    CCB_IBSVersion: 'V5', SERVLET_NAME: 'WCCMainPlatV5', TXCODE: 'NLCQ11',
    Sel_StCd: String(sel), Fcn_Cd: '0', Txn_BO_ID: '110000000',
    Chnl_ID: '10060009', FndCo_Agnc_Sale_InsID: '005',
    Crt_Chnl_ID: '9999999999', PD_Sl_Obj_Cd: '01',
    REC_IN_PAGE: '10', PAGE_JUMP: String(page),
  });
  const url = `${CCB_SALE_TRAN_URL}?${params.toString()}`;
  const res = await httpRequest(url, {
    headers: CCB_SALE_AJAX_HEADERS, timeoutMs: 20000, retries: 2, expectJson: true,
    domain: 'ccb_sale', intervalMs: 1500, jitterMs: 300,
  });
  return parseCcbNlcq11Payload(res.text);
}

async function fetchCcbCtrlMap(ctx, code, meta, ctrl, useNlczst = true) {
  const txtUrl = `https://sinfo.ccb.com/newsinfo/finance/${code}${meta.marketId}${meta.agencyId}40${ctrl}.txt`;
  const headers = Object.assign({}, CCB_AJAX_HEADERS, {
    Referer: `https://sinfo.ccb.com/cn/finance/products/net_value/detail.html?IvsmPd_ECD=${encodeURIComponent(code)}`,
  });
  try {
    const direct = await httpRequest(txtUrl, {
      headers, timeoutMs: 18000, retries: 1, domain: 'ccb', intervalMs: 2000, jitterMs: 400,
    });
    const m = parseCcbHistoryTxt(direct.text, ctrl);
    if (m.size) return m;
  } catch { /* try NLCZST below if enabled */ }

  if (!useNlczst) return new Map();
  try {
    const q = new URLSearchParams({
      CCB_IBSVersion: 'V5', SERVLET_NAME: 'WCCMainPlatV5', TXCODE: 'NLCZST',
      IvsmPd_ECD: code, Txn_Mkt_ID: meta.marketId, FndCo_Agnc_Sale_InsID: meta.agencyId,
      PD_Grp_ECD: '40', Ctrl_Ind_Cgy: ctrl,
    });
    const ready = await httpRequest(`${CCB_TRAN_URL}?${q.toString()}`, {
      headers, expectJson: true, timeoutMs: 15000, retries: 0, domain: 'ccb', intervalMs: 2000, jitterMs: 400,
    });
    if (String(ready.json && ready.json.result || '').trim().toLowerCase() !== 'y') return new Map();
    const txt = await httpRequest(txtUrl, {
      headers, timeoutMs: 18000, retries: 1, domain: 'ccb', intervalMs: 2000, jitterMs: 400,
    });
    return parseCcbHistoryTxt(txt.text, ctrl);
  } catch {
    return new Map();
  }
}

async function collectCcb(ctx) {
  const { part, state, laneIdx, totalLanes } = ctx;
  const stats = { nlc165Pages: 0, nlc165Items: 0, nlcqPages: 0, nlcqItems: 0, txtFetched: 0, txtPointsTotal: 0, txtFailed: 0, skippedCurves: 0 };
  const useNlczst = ctx.args.nlczst !== false;

  // 1. NLC165：活跃前 160 页；无建行底表全量扫最多 410 页；按页对 lane 取模切分
  const hasBase = Object.keys(state.groups.ccb || {}).length >= 1000;
  const maxPages = Number(ctx.args.ccbPages) > 0 ? Number(ctx.args.ccbPages) : (hasBase ? 160 : 410);
  let totalPageSeen = Number(state.pages.ccb_total_page || 0);
  try {
    for (let p = 1; p <= maxPages; p++) {
      if ((p - 1) % totalLanes !== laneIdx) continue;
      if (ctx.softStop()) break;
      if (totalPageSeen > 0 && p > totalPageSeen && hasBase) break;
      try {
        const res = await fetchCcbNlc165Page(p);
        if (res.totalPage > 0) totalPageSeen = res.totalPage;
        stats.nlc165Pages++;
        for (const it of res.items) {
          if (it.marketId && it.agencyId) {
            part.ccb_meta[it.code] = { marketId: it.marketId, agencyId: it.agencyId, subType: it.subType || '' };
          }
          const st = classifyRecencySt(it.nd, ctx.nowMs);
          ctx.upsertRow('ccb', { ...it, st });
          if (it.point && it.point.date) {
            ctx.mergeCurve(it.key, [it.point], it.uk);
            ctx.applyCurveRow(it.key, it.uk, { st });
          }
          stats.nlc165Items++;
        }
      } catch (e) {
        warn(`ccb NLC165 page ${p} failed: ${e.message}`);
      }
      if (totalPageSeen > 0 && p >= totalPageSeen && !hasBase) break;
    }
    if (totalPageSeen > 0) part.pages.ccb_total_page = totalPageSeen;
    log(`ccb NLC165 lane ${laneIdx}: pages=${stats.nlc165Pages} items=${stats.nlc165Items} totalPageSeen=${totalPageSeen} maxPages=${maxPages}`);
  } catch (e) {
    warn(`ccb NLC165 stage error: ${e.message}`);
  }

  // 2. NLCQ11：Sel_StCd 0..4 全扫（5 档风险/期限/起购/官方年化/管理人），按页取模切分
  try {
    for (const sel of ['0', '1', '2', '3', '4']) {
      let firstItems = null;
      let tp = 0;
      try {
        firstItems = await fetchCcbNlcq11Page(sel, 1);
        tp = Math.max(0, Math.min(300, Number(firstItems.totalPage || 0) || 0));
        if (!tp && firstItems.length) tp = 1;
      } catch (e) {
        warn(`ccb NLCQ11 sel=${sel} page 1 failed: ${e.message}`);
        continue;
      }
      part.pages.ccb_nlcq11_tp = { ...(part.pages.ccb_nlcq11_tp || {}), [sel]: tp };
      for (let p = 1; p <= tp; p++) {
        if ((p - 1) % totalLanes !== laneIdx) continue;
        if (ctx.softStop()) break;
        const items = p === 1 ? firstItems : await fetchCcbNlcq11Page(sel, p).catch((e) => {
          warn(`ccb NLCQ11 sel=${sel} page ${p} failed: ${e.message}`);
          return [];
        });
        stats.nlcqPages++;
        for (const it of items) {
          ctx.upsertRow('ccb', it);
          stats.nlcqItems++;
        }
      }
    }
    log(`ccb NLCQ11 lane ${laneIdx}: pages=${stats.nlcqPages} items=${stats.nlcqItems}`);
  } catch (e) {
    warn(`ccb NLCQ11 stage error: ${e.message}`);
  }

  // 3. 建行曲线：st==='open'（外加 SEED_CCB）且曲线不足 200 点或 >7 天未刷新，按 fnv1a(code)%lanes 分给各 lane
  const rowView = { ...(state.groups.ccb || {}), ...part.groups.ccb };
  const candSet = new Set();
  for (const [pk, row] of Object.entries(rowView)) {
    if (row[10] === 'open' || SEED_CCB.includes(String(row[1] || pk.slice(4)))) candSet.add(String(row[1] || pk.slice(4)));
  }
  for (const c of SEED_CCB) candSet.add(c);
  for (const c of ctx.subscribeByProvider.ccb) candSet.add(c);
  for (const c of (state.userCodes.ccb || [])) candSet.add(c);
  const sevenDaysAgo = Date.now() - 7 * DAY_MS;
  const needCurve = [];
  for (const code of candSet) {
    if (laneForCode(code, totalLanes) !== laneIdx) continue;
    const pk = `ccb:${code}`;
    const curve = ctx.getCurve(pk);
    const cnt = curve && curve.rows ? curve.rows.length : 0;
    const meta = state.curveMeta[pk] || {};
    const lastFetched = Math.max(Number(meta.fetched_ms || 0), Number(part.curve_fetched[pk] || 0));
    const lastAttempt = Math.max(Number(meta.attempted_ms || 0), Number(part.curve_attempted[pk] || 0));
    const lastActivity = Math.max(lastFetched, lastAttempt);
    const needFullV2 = !meta.full_v2;
    if (cnt < 200 || needFullV2 || lastFetched < sevenDaysAgo) {
      const prio = ctx.subscribeByProvider.ccb.has(code)
        ? 0
        : (SEED_CCB.includes(code) ? 1 : (cnt <= 1 ? 2 : 3));
      needCurve.push({ code, prio, lastActivity });
    }
  }
  needCurve.sort((a, b) => (a.prio - b.prio) || (a.lastActivity - b.lastActivity) || cmpStr(a.code, b.code));
  const target = needCurve.slice(0, ctx.maxCurvesPerRun);
  stats.skippedCurves = needCurve.length - target.length;
  log(`ccb curve backfill lane ${laneIdx}: need=${needCurve.length}, planned=${target.length}`);

  for (const { code } of target) {
    if (ctx.softStop()) break;
    const pk = `ccb:${code}`;
    let meta = ctx.getCcbMeta(code);
    if (!meta) {
      try {
        const lr = await fetchCcbNlc165Page(1, code);
        const found = lr.items.find((it) => it.code.toUpperCase() === code.toUpperCase()) || lr.items[0];
        if (found) {
          part.ccb_meta[code] = { marketId: found.marketId, agencyId: found.agencyId, subType: found.subType || '' };
          meta = ctx.getCcbMeta(code);
          ctx.upsertRow('ccb', { ...found, st: classifyRecencySt(found.nd, ctx.nowMs) });
        }
      } catch { /* ignore lookup failure */ }
    }
    part.curve_attempted[pk] = Date.now();
    if (!meta || !meta.marketId || !meta.agencyId) {
      stats.txtFailed++;
      continue;
    }
    const rowUk = (rowView[pk] && rowView[pk][4]) || '';
    const isIncome = meta.subType === '07' || rowUk === 'income';
    try {
      let w01 = new Map(); let w15 = new Map(); let w09 = new Map();
      if (isIncome) {
        w01 = await fetchCcbCtrlMap(ctx, code, meta, '01', useNlczst); // 4001.txt 7日年化
        if (!ctx.softStop()) w15 = await fetchCcbCtrlMap(ctx, code, meta, '15', useNlczst); // 4015.txt 万份收益
      } else {
        w09 = await fetchCcbCtrlMap(ctx, code, meta, '09', useNlczst); // 4009.txt 单位净值
      }
      const hist = buildCcbHistorySeries(w01, w15, w09, isIncome ? '07' : meta.subType);
      if (hist.points.length) {
        ctx.mergeCurve(pk, hist.points, hist.uk, Date.now(), true);
        part.curve_full_v2[pk] = Date.now();
        const row = ctx.applyCurveRow(pk, hist.uk);
        stats.txtFetched++;
        stats.txtPointsTotal += hist.points.length;
        if (row) ctx.markSubscribeProcessed(ctx.subscribeRawByKey.get(`ccb:${code}`));
      } else {
        stats.txtFailed++;
      }
    } catch (e) {
      stats.txtFailed++;
    }
    part.cursors.ccb_txt_last_code = code;
  }

  part.stats.ccb = stats;
  part.sources_health.ccb = {
    provider: 'ccb',
    status: (stats.nlc165Items === 0 && stats.nlcqItems === 0) ? 'error' : 'ok',
    count: stats.nlc165Items + stats.nlcqItems,
    as_of: '',
    checked_at: new Date().toISOString(),
    message: `NLC165 pages=${stats.nlc165Pages} items=${stats.nlc165Items}, NLCQ11 items=${stats.nlcqItems}, txtCurves=${stats.txtFetched}, txtFailed=${stats.txtFailed}`,
  };
}

function icbcReqHeaders() {
  return {
    ...ICBC_HEADERS,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/plain, */*',
    'User-Agent': UA,
  };
}

async function collectIcbc(ctx) {
  const { part, state, laneIdx, totalLanes } = ctx;
  const stats = { listPages: 0, listItems: 0, retailCount: 0, navFetched: 0, navFailed: 0, curvesBackfilled: 0 };
  const enroMap = { ...(state.icbcEnro || {}) };
  const nameByCode = {};
  const retailSet = new Set();

  // 1. productList saleTarget='2,3,5,6,7'，保留 12 家代销与个人零售、剔除 GY 法人私募
  try {
    const fetchListPage = async (page) => {
      const body = { saleTarget: '2,3,5,6,7', prodIdOrName: '', zoneNo: '0000', pageIndex: page, pageSize: 50, enroFrid: '' };
      const res = await httpRequest(`${ICBC_PAPI_BASE}/finance/deposit/general/productList`, {
        method: 'POST', jsonBody: body, headers: icbcReqHeaders(),
        expectJson: true, timeoutMs: 20000, retries: 2, domain: 'icbc', intervalMs: 200,
      });
      return parseIcbcProductList(res.json);
    };
    const p1 = await fetchListPage(1);
    const totalPages = Math.max(1, Math.min(500, p1.pages || 1));
    const pageNums = [1];
    for (let p = 2; p <= totalPages; p++) pageNums.push(p);
    const pagesRes = await mapPool(pageNums, 4, async (p) => {
      if (p === 1) return p1;
      if (ctx.softStop()) return null;
      try { return await fetchListPage(p); } catch (e) { warn(`icbc productList page ${p} failed: ${e.message}`); return null; }
    });
    for (const parsed of pagesRes) {
      if (!parsed) continue;
      stats.listPages++;
      for (const it of parsed.items) {
        stats.listItems++;
        if (!isIcbcRetailItem(it)) continue;
        retailSet.add(it.code);
        enroMap[it.code] = String(it.enroFrid || '').trim();
        nameByCode[it.code] = it.name;
        ctx.upsertRow('icbc', it);
      }
    }
    part.icbc_enro = { ...enroMap };
    part.pages.icbc_total_pages = totalPages;
    stats.retailCount = retailSet.size;
    log(`icbc productList retail=${retailSet.size} raw=${stats.listItems} pages=${stats.listPages}/${totalPages}`);
  } catch (e) {
    warn(`icbc productList failed (continue with SEED/state codes): ${e.message}`);
    part.sources_health.icbc = {
      provider: 'icbc', status: 'degraded', count: 0, checked_at: new Date().toISOString(), message: `productList failed: ${e.message}`,
    };
  }

  // 2. 在售产品 + SEED_ICBC 双通道全历史净值/曲线：
  //    - 首次/未拉满历史：pageSize=500 且自动翻页最多 4 页（覆盖 1500+ 点 / 成立以来多年历史）
  //    - 常规日常刷新：pageSize=30 增量补齐
  //    - 已确认双通道均无公开净值的空壳（如部分私银封闭）：冷却 30 天，避免挤占真实零售产品配额
  const subCodes = Array.from(ctx.subscribeByProvider.icbc || []);
  const pool = uniq([...subCodes, ...SEED_ICBC, ...retailSet, ...(state.userCodes.icbc || [])]).filter(Boolean);
  const lanePool = pool.filter((code) => laneForCode(code, totalLanes) === laneIdx);
  const emptyCooldownCutoff = Date.now() - 30 * DAY_MS;
  const closedStaleCutoff = Date.now() - 60 * DAY_MS;
  const scored = [];
  let skippedEmpty = 0;
  let skippedClosed = 0;
  for (const code of lanePool) {
    const pk = `icbc:${code}`;
    const curve = ctx.getCurve(pk);
    const cnt = curve && curve.rows ? curve.rows.length : 0;
    const meta = state.curveMeta[pk] || {};
    const existingRow = part.groups.icbc[pk] || state.groups.icbc[pk];
    const isSub = ctx.subscribeByProvider.icbc.has(code);
    const isSeed = SEED_ICBC.includes(code);
    if (!isSub && !isSeed && cnt === 0 && Number(meta.empty_ms || 0) > emptyCooldownCutoff) {
      skippedEmpty++;
      continue;
    }
    // 已拉满历史且停更超 60 天的到期老产品：30 天巡检一次，把日常增量额度 100% 留给在售活跃产品
    const lastNdStr = String((existingRow && existingRow[5]) || meta.nd || '').slice(0, 10);
    const lastNdMs = /^\d{4}-\d{2}-\d{2}$/.test(lastNdStr) ? Date.parse(lastNdStr + 'T00:00:00Z') : NaN;
    const isMaturedClosed = Boolean(meta.full_v2) && Number.isFinite(lastNdMs) && lastNdMs < closedStaleCutoff;
    if (!isSub && !isSeed && isMaturedClosed && Number(meta.attempted_ms || 0) > emptyCooldownCutoff) {
      skippedClosed++;
      continue;
    }
    const needFull = !meta.full_v2 || (cnt < 200 && !isMaturedClosed);
    const prio = isSub ? 0 : (isSeed ? 1 : (!meta.attempted_ms && cnt === 0 ? 2 : (!meta.full_v2 ? 3 : (isMaturedClosed ? 5 : 4))));
    scored.push({ code, cnt, prio, needFull, lastAttempt: Number(meta.attempted_ms || 0) });
  }
  scored.sort((a, b) => (a.prio - b.prio) || (a.lastAttempt - b.lastAttempt) || (a.cnt - b.cnt) || cmpStr(a.code, b.code));
  const target = scored.slice(0, ctx.maxCurvesPerRun);
  log(`icbc nav queue lane ${laneIdx}: pool=${lanePool.length}, skippedEmpty=${skippedEmpty}, skippedClosed=${skippedClosed}, planned=${target.length}`);

  let wafStreak = 0;
  let wafCircuit = false;
  await mapPool(target, 6, async ({ code, cnt, needFull }) => {
    if (wafCircuit || ctx.softStop()) { stats.navFailed++; return; }
    const pk = `icbc:${code}`;
    const pageSize = needFull ? 500 : 30;
    const enro = String(enroMap[code] ?? '').trim();
    const channels = enro === '' ? ['general', 'consignment'] : ['consignment', 'general'];
    const existingRow = part.groups.icbc[pk] || state.groups.icbc[pk];
    const nameHint = nameByCode[code] || (existingRow && existingRow[2]) || '';

    let parsed = null;
    let cleanEmptyChannels = 0;
    for (const ch of channels) {
      const url = ch === 'general'
        ? `${ICBC_PAPI_BASE}/finance/deposit/general/getNetValue`
        : `${ICBC_PAPI_BASE}/finance/deposit/consignment/getNetValueList`;
      try {
        const res = await httpRequest(url, {
          method: 'POST', jsonBody: { prodId: code, pageIndex: 1, pageSize }, headers: icbcReqHeaders(),
          expectJson: true, timeoutMs: 20000, retries: 1, retryDelayMs: 800,
          domain: 'icbc', intervalMs: 200,
        });
        const p = parseIcbcNavList(res.json, nameHint);
        if (p.points.length) {
          const allPts = new Map(p.points.map((pt) => [pt.date, pt]));
          const totalPages = Math.min(4, Number(res.json && res.json.data && res.json.data.pages || 1) || 1);
          if (needFull && totalPages > 1) {
            for (let pg = 2; pg <= totalPages; pg++) {
              if (wafCircuit || ctx.softStop()) break;
              try {
                const rPg = await httpRequest(url, {
                  method: 'POST', jsonBody: { prodId: code, pageIndex: pg, pageSize }, headers: icbcReqHeaders(),
                  expectJson: true, timeoutMs: 20000, retries: 1, retryDelayMs: 800,
                  domain: 'icbc', intervalMs: 200,
                });
                const pPg = parseIcbcNavList(rPg.json, nameHint);
                if (!pPg.points.length) break;
                for (const pt of pPg.points) allPts.set(pt.date, pt);
              } catch (ePg) {
                if (ePg && ePg.waf) wafStreak++;
                break;
              }
            }
          }
          const mergedPoints = Array.from(allPts.values()).sort((a, b) => cmpStr(a.date, b.date));
          parsed = { ...p, points: mergedPoints, latest: mergedPoints[mergedPoints.length - 1] || p.latest };
          break;
        }
        cleanEmptyChannels++;
      } catch (e) {
        if (e && e.waf) wafStreak++;
        if (wafStreak >= 20) { wafCircuit = true; break; }
      }
    }
    part.curve_attempted[pk] = Date.now();
    if (parsed && parsed.points.length) {
      wafStreak = 0;
      ctx.mergeCurve(pk, parsed.points, parsed.uk, Date.now(), needFull);
      if (needFull) part.curve_full_v2[pk] = Date.now();
      const last = pickEffectiveLast(parsed.points, parsed.latest, ctx.nowMs);
      const st = classifyRecencySt(last.date, ctx.nowMs);
      ctx.upsertRow('icbc', {
        key: pk, code, name: nameHint || code, mgr: icbcManagerShort(enro), uk: parsed.uk,
        nd: last.date || '', nav: parsed.uk === 'income' ? null : last.unit_nav,
        w: parsed.uk === 'income' ? last.wanshou : null,
        y7: parsed.uk === 'income' ? last.yield7d_pct : null,
        st,
      });
      ctx.applyCurveRow(pk, parsed.uk, { mgr: icbcManagerShort(enro), st, name: nameHint || undefined });
      stats.navFetched++;
      if (needFull) stats.curvesBackfilled++;
      ctx.markSubscribeProcessed(ctx.subscribeRawByKey.get(`icbc:${code}`));
    } else {
      if (cleanEmptyChannels >= channels.length && cnt === 0) {
        part.curve_empty[pk] = Date.now();
      }
      stats.navFailed++;
    }
  });

  if (wafCircuit) warn(`icbc nav WAF circuit tripped after ${wafStreak} consecutive WAFs, keeping state curves`);
  part.stats.icbc = stats;
  const prevHealth = part.sources_health.icbc || {};
  part.sources_health.icbc = {
    provider: 'icbc',
    status: wafCircuit ? 'error' : (stats.navFailed > stats.navFetched && stats.navFetched === 0 ? 'degraded' : (prevHealth.status === 'degraded' ? 'degraded' : 'ok')),
    count: stats.retailCount || stats.navFetched,
    as_of: '',
    checked_at: new Date().toISOString(),
    message: `retail=${stats.retailCount}, navOk=${stats.navFetched}, navFailed=${stats.navFailed}, backfilled=${stats.curvesBackfilled}${wafCircuit ? ', WAF熔断沿用状态库旧数据' : ''}`,
  };
}

async function collectCmb(ctx) {
  const { part, state, laneIdx, totalLanes } = ctx;
  const stats = { listPages: 0, listItems: 0, seedCurves: 0, seedCurvesFailed: 0 };

  // 1. finprod status='1' 全 52 页（按页取模切分到各 lane）
  const knownUkMap = {};
  for (const [pk, row] of Object.entries(state.groups.cmb || {})) {
    if (row[4] === 'income') knownUkMap[row[1] || pk.slice(4)] = 'income';
  }
  const pages = [];
  for (let p = 1; p <= 52; p++) if ((p - 1) % totalLanes === laneIdx) pages.push(p);
  await mapPool(pages, 4, async (p) => {
    if (ctx.softStop()) return;
    try {
      const body = {
        keyWords: '', type: 'PN', isOwn: 'A', isPublic: 'Z', status: '1', pageNO: p, pageSize: 50,
        crossFinance: 'Z', riskLevel: '', obligate: '',
      };
      const res = await httpRequest('https://finprod.paas.cmbchina.com/api/prod/queryProdList', {
        method: 'POST', jsonBody: body, headers: finprodHeaders(Date.now()),
        expectJson: true, timeoutMs: 15000, retries: 2, domain: 'cmb', intervalMs: 300,
      });
      const parsed = parseCmbFinprodPage(res.json, knownUkMap);
      stats.listPages++;
      for (const it of parsed.items) {
        stats.listItems++;
        ctx.upsertRow('cmb', it);
        if (it.point && ctx.getCurve(it.key)) ctx.mergeCurve(it.key, [it.point], it.uk);
      }
    } catch (e) {
      warn(`cmb finprod page ${p} failed: ${e.message}`);
    }
  });

  // 2. SEED_CMB + 订阅池曲线
  const candidates = uniq([...ctx.subscribeByProvider.cmb, ...SEED_CMB, ...(state.userCodes.cmb || [])]).filter(Boolean);
  const laneCands = candidates.filter((c) => laneForCode(c, totalLanes) === laneIdx).slice(0, ctx.maxCurvesPerRun);
  const wantUk = (code) => knownUkMap[code] || (state.groups.cmb[`cmb:${code}`] && state.groups.cmb[`cmb:${code}`][4]) || null;

  for (const code of laneCands) {
    if (ctx.softStop()) break;
    const pk = `cmb:${code}`;
    let item = null;
    try {
      const raw = await httpRequest('https://cfweb.paas.cmbchina.com/api/ProductInfo/getProductByFilterByPage', {
        method: 'POST', jsonBody: { keyWord: code, prdCode: '', comCod: '', typeCode: '', mainType: '02', pageSize: 20, pageIndex: 1 },
        headers: cfwebHeaders(Date.now()), expectJson: true, timeoutMs: 15000, retries: 1, domain: 'cmb_cf', intervalMs: 300,
      });
      item = parseCmbFilterItems(raw.json).find((x) => x.code.toUpperCase() === code.toUpperCase()) || null;
    } catch { /* continue without filter hint */ }

    let points = [];
    let uk = wantUk(code) || 'nav';
    let regCode = (item && item.regCode) || '';
    try {
      if (item && (item.isSa || item.saaCode)) {
        const byDate = new Map();
        const fetchSaPage = async (p) => {
          const raw = await httpRequest('https://cfweb.paas.cmbchina.com/api/ProductValue/getSAValueByPage', {
            method: 'POST', jsonBody: { saaCod: item.saaCode || '', funCod: item.funCode || code, pageIndex: p, pageSize: 100 },
            headers: cfwebHeaders(Date.now()), expectJson: true, timeoutMs: 15000, retries: 1, domain: 'cmb_cf', intervalMs: 300,
          });
          const body = raw.json && raw.json.body;
          const rows = body && Array.isArray(body.data) ? body.data : (Array.isArray(body) ? body : []);
          const tp = Number(body && (body.totalPage || body.totalPages)) || Math.ceil(Number(body && body.totalSize || 0) / Math.max(1, rows.length || 100)) || 0;
          return { rows, tp };
        };
        const absorb = (rows) => {
          if (!rows || !rows.length) return;
          // 批量解析后按日期去重合并
          const parsedAll = parseCmbSaValue({ body: { data: rows } }, item.style || '');
          for (const pt of parsedAll.points) byDate.set(pt.date, pt);
        };
        const first = await fetchSaPage(1);
        absorb(first.rows);
        const tp = Math.max(1, Math.min(200, first.tp || 1));
        // 首尾交错页序（兼容上游升序/降序分页），凑够约 1 年点数即停
        const order = [];
        for (let f = 1, b = tp, front = true; f <= b; front = !front) {
          if (front) order.push(f++);
          else order.push(b--);
        }
        for (const p of order) {
          if (p === 1 || byDate.size >= MAX_CURVE_POINTS + 10 || ctx.softStop()) {
            if (byDate.size >= MAX_CURVE_POINTS + 10 || ctx.softStop()) break;
            continue;
          }
          try { absorb((await fetchSaPage(p)).rows); } catch { break; }
        }
        const all = Array.from(byDate.values()).sort((a, b) => cmpStr(a.date, b.date));
        const lastE = all.length ? all[all.length - 1] : null;
        uk = lastE && lastE.wanshou !== undefined ? 'income' : uk;
        points = all;
      } else {
        const typeCode = (item && item.typeCode) || '';
        const fetchNsPage = async (p) => {
          const raw = await httpRequest('https://cfweb.paas.cmbchina.com/api/ProductValue/getProductValueByPage', {
            method: 'POST', jsonBody: { prdCode: (item && item.code) || code, typeCode, pageIndex: p, pageSize: 100 },
            headers: cfwebHeaders(Date.now()), expectJson: true, timeoutMs: 15000, retries: 1, domain: 'cmb_cf', intervalMs: 300,
          });
          return raw.json;
        };
        const firstRaw = await fetchNsPage(1);
        const tp = Math.max(1, Number(firstRaw && firstRaw.body && firstRaw.body.totalPage || 1) || 1);
        const pageSet = new Set([1, tp]);
        for (let p = 2; p <= Math.min(tp, 20); p++) pageSet.add(p);
        const allRows = [];
        const sortedPages = Array.from(pageSet).sort((a, b) => a - b);
        await mapPool(sortedPages, 3, async (p) => {
          try {
            const raw = p === 1 ? firstRaw : await fetchNsPage(p);
            const rows = raw && raw.body && Array.isArray(raw.body.data) ? raw.body.data : [];
            allRows.push(...rows);
          } catch { /* ignore single page failure */ }
        });
        const parsed = parseCmbNonSaValue({ body: { data: allRows } });
        points = parsed.points;
        uk = 'nav';
      }
    } catch (e) {
      warn(`cmb curve fetch failed for ${code}: ${e.message}`);
    }

    part.curve_attempted[pk] = Date.now();
    if (points.length) {
      ctx.mergeCurve(pk, points, uk, Date.now(), true);
      ctx.applyCurveRow(pk, uk, {
        name: item ? item.name : undefined,
        mgr: item ? item.mgr : undefined,
        rk: item ? item.rk : undefined,
        regCode: regCode || undefined,
        termText: item && item.term ? item.term : undefined,
        st: 'open',
      });
      stats.seedCurves++;
      ctx.markSubscribeProcessed(ctx.subscribeRawByKey.get(`cmb:${code}`));
    } else {
      stats.seedCurvesFailed++;
    }
  }

  part.stats.cmb = stats;
  part.sources_health.cmb = {
    provider: 'cmb',
    status: stats.listItems > 0 || stats.seedCurves > 0 ? 'ok' : 'error',
    count: stats.listItems,
    as_of: '',
    checked_at: new Date().toISOString(),
    message: `finprod items=${stats.listItems} pages=${stats.listPages}, curves=${stats.seedCurves}, curveFailed=${stats.seedCurvesFailed}`,
  };
}

async function collectBocwm(ctx) {
  const { part } = ctx;
  const stats = { catalogItems: 0, curves: 0, curveFailed: 0, tripped: false, wafStreakMax: 0 };
  if (ctx.laneIdx !== 0) return; // 中银低频策略集中由 lane 0 尝试并熔断

  let wafStreak = 0;
  let tripped = false;
  const bocRequestJson = async (url, referer) => {
    if (tripped) { const e = new Error('bocwm circuit open'); e.circuit = true; throw e; }
    try {
      const res = await httpRequest(url, {
        headers: { Referer: referer }, expectJson: true, timeoutMs: 15000, retries: 1,
        domain: 'bocwm', intervalMs: 1500, // 低频间隔
      });
      wafStreak = 0;
      return res.json;
    } catch (e) {
      const isWafLike = e.waf || e.status === 403 || e.status === 412 || e.status === 429 || /JSON\.parse failed|WAF|HTML/.test(e.message || '');
      if (isWafLike) {
        wafStreak++;
        if (wafStreak > stats.wafStreakMax) stats.wafStreakMax = wafStreak;
        if (wafStreak >= 3) tripped = true; // 连续 3 次 WAF/HTML 立即熔断
      }
      throw e;
    }
  };

  // 目录页尝试（若被 WAF 拦截计入熔断，不阻塞后续种子曲线尝试）
  if (!tripped) {
    try {
      const res = await httpRequest(BOCWM_CATALOG_URL, {
        headers: { Referer: `${BOCWM_BASE}/` }, timeoutMs: 25000, retries: 0, allowHtml: true, domain: 'bocwm', intervalMs: 1500,
      });
      if (looksLikeWaf(res.status, res.contentType, res.text, false, true)) {
        wafStreak++;
        if (wafStreak >= 3) tripped = true;
      } else if (res.status >= 200 && res.status < 300) {
        wafStreak = 0;
        let pos = 0;
        let guard = 0;
        while (pos < res.text.length && guard++ < 2000 && !tripped) {
          const chunk = parseBocwmCatalogChunk(res.text, pos, 32768);
          for (const it of chunk.items) {
            const prev = ctx.state.groups.bocwm[`bocwm:${it.code}`];
            ctx.upsertRow('bocwm', {
              key: `bocwm:${it.code}`, code: it.code, name: it.name, mgr: it.mgr || '中银理财',
              uk: (prev && prev[4]) || 'nav', nd: (prev && prev[5]) || '', nav: prev ? prev[6] : null,
              w: prev ? prev[7] : null, y7: prev ? prev[8] : null, st: (prev && prev[10]) || 'unknown',
            });
            stats.catalogItems++;
          }
          if (chunk.done || chunk.nextPos <= pos) break;
          pos = chunk.nextPos;
        }
      }
    } catch (e) {
      warn(`bocwm catalog skipped: ${formatErr(e)}`);
    }
  }

  const targets = uniq([...ctx.subscribeByProvider.bocwm, ...SEED_BOCWM, ...(ctx.state.userCodes.bocwm || [])]).slice(0, ctx.maxCurvesPerRun);
  for (const code of targets) {
    if (tripped || ctx.softStop()) break;
    const pk = `bocwm:${code}`;
    const points = [];
    const seen = new Set();
    let lastParsed = null;
    try {
      for (let p = 1; p <= 3; p++) {
        if (tripped || ctx.softStop()) break;
        const url = `${BOCWM_NAV_URL}?productCode=${encodeURIComponent(code)}&pageNo=${p}`;
        const raw = await bocRequestJson(url, `${BOCWM_BASE}/html/1/198/201/index.html`);
        const parsed = parseBocwmNavApi(raw);
        lastParsed = parsed;
        for (const pt of parsed.points) {
          if (!seen.has(pt.date)) { seen.add(pt.date); points.push(pt); }
        }
        if (!parsed.points.length) break;
      }
    } catch (e) {
      if (tripped) warn(`bocwm circuit tripped (3 consecutive WAF/HTML): ${e.message}`);
    }
    part.curve_attempted[pk] = Date.now();
    if (points.length && lastParsed) {
      points.sort((a, b) => cmpStr(a.date, b.date));
      ctx.mergeCurve(pk, points, lastParsed.uk, Date.now(), true);
      ctx.applyCurveRow(pk, lastParsed.uk, { mgr: '中银理财', regCode: lastParsed.regCode || undefined, st: 'open' });
      stats.curves++;
      ctx.markSubscribeProcessed(ctx.subscribeRawByKey.get(`bocwm:${code}`));
    } else {
      stats.curveFailed++;
    }
  }
  stats.tripped = tripped;
  part.stats.bocwm = stats;
  part.sources_health.bocwm = {
    provider: 'bocwm',
    status: tripped ? 'stale' : (stats.curves > 0 || stats.catalogItems > 0 ? 'ok' : 'stale'),
    count: stats.curves,
    as_of: '',
    checked_at: new Date().toISOString(),
    message: tripped ? '连续 3 次 WAF/HTML 立即熔断，沿用状态库旧数据' : `bocwm curves=${stats.curves} catalog=${stats.catalogItems}`,
  };
  log(`bocwm done: ${JSON.stringify(stats)}`);
}

async function collectEtfs(ctx) {
  const { part } = ctx;
  const stats = { quotes: 0, klineOk: 0 };
  if (ctx.laneIdx !== 0) return; // 16 只 ETF 由 lane 0 一次抓齐
  try {
    const secids = ETF_SEEDS.map((e) => e.secid);
    const res = await httpRequest(`https://qt.gtimg.cn/q=${secids.join(',')}`, {
      headers: { Referer: 'https://gu.qq.com/' }, encoding: 'gbk',
      timeoutMs: 12000, retries: 2, domain: 'tencent', intervalMs: 200,
    });
    const rows = parseTencentQuoteText(res.text);
    for (const q of rows) {
      ctx.upsertRow('etfs', {
        key: q.key, code: q.code, name: q.name, mgr: '', uk: 'market', nd: q.nd, nav: q.nav,
        w: null, y7: null, st: 'open',
      });
      if (q.nd) ctx.mergeCurve(q.key, [{ date: q.nd, unit_nav: q.nav, change_pct: q.changePct }], 'market');
      stats.quotes++;
    }
  } catch (e) {
    warn(`tencent quote failed: ${e.message}`);
  }

  const normEtfSecid = (raw) => {
    const s = String(raw || '').trim().toLowerCase();
    if (/^(sh|sz)\d{6}$/.test(s)) return s;
    if (/^\d{6}$/.test(s)) return (s.startsWith('5') || s.startsWith('6') ? 'sh' : 'sz') + s;
    return '';
  };
  const extraSecids = uniq([
    ...Array.from(ctx.subscribeByProvider.tencent || []).map(normEtfSecid),
    ...(ctx.state.userCodes.tencent || []).map(normEtfSecid),
  ].filter(Boolean));
  const etfTargets = [...ETF_SEEDS];
  const seedSecidSet = new Set(ETF_SEEDS.map((e) => e.secid));
  for (const secid of extraSecids) {
    if (!seedSecidSet.has(secid)) etfTargets.push({ secid, name: '' });
  }
  const nameBySecid = Object.fromEntries(ETF_SEEDS.map((e) => [e.secid, e.name]));
  await mapPool(etfTargets, 4, async (etf) => {
    try {
      const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${encodeURIComponent(etf.secid)},day,,,120,qfq`;
      const res = await httpRequest(url, {
        headers: { Referer: 'https://gu.qq.com/' }, expectJson: true,
        timeoutMs: 15000, retries: 2, domain: 'tencent', intervalMs: 200,
      });
      const pts = parseTencentKline(res.json, etf.secid);
      if (pts.length) {
        const pk = `tencent:${etf.secid}`;
        ctx.mergeCurve(pk, pts, 'market', Date.now(), true);
        ctx.applyCurveRow(pk, 'market', { uk: 'market', name: nameBySecid[etf.secid] || undefined, st: 'open' });
        stats.klineOk++;
        const code6 = etf.secid.replace(/^(sh|sz)/i, '');
        ctx.markSubscribeProcessed(ctx.subscribeRawByKey.get(`tencent:${etf.secid}`) || ctx.subscribeRawByKey.get(`tencent:${code6}`));
      }
    } catch (e) {
      warn(`tencent kline ${etf.secid} failed: ${e.message}`);
    }
  });

  part.stats.etfs = stats;
  part.sources_health.tencent = {
    provider: 'tencent',
    status: stats.quotes > 0 || stats.klineOk > 0 ? 'ok' : 'error',
    count: stats.quotes,
    as_of: '',
    checked_at: new Date().toISOString(),
    message: `etf quotes=${stats.quotes} klines=${stats.klineOk}`,
  };
}

// ---------------- collect 模式入口 ----------------

export function parseLaneSpec(laneRaw, totalLanesRaw) {
  const s = String(laneRaw ?? '0').trim();
  if (s.includes('/')) {
    const [a, b] = s.split('/').map(Number);
    return { laneIdx: Number.isInteger(a) ? a : 0, totalLanes: Number.isInteger(b) && b > 0 ? b : 1 };
  }
  return {
    laneIdx: Number.isInteger(Number(s)) ? Number(s) : 0,
    totalLanes: Number(totalLanesRaw) > 0 ? Number(totalLanesRaw) : 1,
  };
}

export async function runCollect(args) {
  const stateDir = path.resolve(args.stateDir || 'market_state');
  const { laneIdx, totalLanes } = parseLaneSpec(args.lane, args.totalLanes);
  if (laneIdx < 0 || laneIdx >= totalLanes) throw new Error(`invalid lane index ${laneIdx} for totalLanes=${totalLanes}`);
  const sources = args.sources
    ? String(args.sources).split(',').map((s) => s.trim()).filter((s) => ALL_SOURCES.includes(s))
    : ALL_SOURCES.slice();
  const state = loadState(stateDir);
  const ctx = createLaneContext({
    args: {
      ...args,
      maxCurvesPerRun: Number(args.maxCurvesPerRun || process.env.MAX_CURVES_PER_RUN || 2000) || 2000,
    },
    laneIdx,
    totalLanes,
    sources,
    state,
  });
  const outPart = path.resolve(args.outPart || `lane_part_${laneIdx}.json`);

  try {
    const subs = await fetchSubscribeQueue(state);
    for (const s of subs) {
      ctx.subscribeByProvider[s.provider]?.add(s.code);
      ctx.subscribeRawByKey.set(`${s.provider}:${s.code}`, s);
    }

    const collectors = {
      funds: collectFunds,
      ccb: collectCcb,
      icbc: collectIcbc,
      cmb: collectCmb,
      bocwm: collectBocwm,
      etfs: collectEtfs,
    };
    for (const src of sources) {
      if (ctx.softStop()) { log(`soft budget reached before source ${src}, stop starting new sources`); break; }
      try {
        log(`collect source ${src} start (lane ${laneIdx}/${totalLanes})`);
        await collectors[src](ctx);
        log(`collect source ${src} done (lane ${laneIdx}/${totalLanes})`);
      } catch (e) {
        warn(`collect source ${src} failed unexpectedly, preserving partial results: ${e.stack || e.message}`);
      }
    }
  } finally {
    ctx.part.finished_at = new Date().toISOString();
    atomicWriteJson(outPart, ctx.part);
    ctx.cleanupSignals();
    log(`lane part written to ${outPart}: softBudgetHit=${ctx.part.soft_budget_hit}, curves=${Object.keys(ctx.part.curves).length}, subscribeProcessed=${ctx.part.subscribe_processed.length}`);
  }
  return { outPart, part: ctx.part };
}

// ---------------- merge 模式入口 ----------------

async function loadPrevManifestArg(prevManifestArg, statePrevManifest) {
  if (prevManifestArg) {
    const s = String(prevManifestArg).trim();
    try {
      if (/^https?:\/\//i.test(s)) {
        const res = await httpRequest(s, { expectJson: true, timeoutMs: 12000, retries: 1, domain: 'prev_manifest' });
        if (res.json && res.json.schema === 2) return res.json;
      } else {
        const p = path.resolve(s);
        if (fs.existsSync(p)) {
          const j = JSON.parse(fs.readFileSync(p, 'utf8'));
          if (j && j.schema === 2) return j;
        }
      }
      warn(`prev-manifest from ${s} invalid or missing, trying state-dir manifest fallback`);
    } catch (e) {
      warn(`prev-manifest load failed (${e.message}), trying state-dir manifest fallback`);
    }
  }
  return statePrevManifest || null;
}

function readLaneParts(partsDir) {
  if (!partsDir || !fs.existsSync(partsDir)) return [];
  const files = fs.readdirSync(partsDir).filter((f) => f.endsWith('.json') && !f.startsWith('.')).sort(cmpStr);
  const parts = [];
  for (const f of files) {
    const full = path.join(partsDir, f);
    try {
      const j = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (j && typeof j === 'object' && (j.kind === 'gha_lane_part' || j.lane !== undefined || j.groups || j.curves) && !j.cross_section) {
        parts.push(j);
      }
    } catch (e) {
      warn(`skip unreadable part file ${full}: ${e.message}`);
    }
  }
  return parts;
}

function curvePointsAndType(val) {
  if (!val) return { points: [], type: 'nav' };
  if (val.d0 && Array.isArray(val.rows)) return { points: unpackCurve(val).points, type: val.t || 'nav' };
  if (Array.isArray(val)) {
    const first = val.find((p) => p && typeof p === 'object');
    const t = first && (first.wanshou !== undefined || first.w !== undefined) && first.unit_nav === undefined ? 'income' : 'nav';
    return { points: val, type: t };
  }
  if (Array.isArray(val.points)) return { points: val.points, type: val.type || val.uk || val.t || 'nav' };
  return { points: [], type: 'nav' };
}

export async function runMerge(args) {
  const stateDir = path.resolve(args.stateDir || 'market_state');
  const partsDir = path.resolve(args.partsDir || 'lane_parts');
  const outDir = path.resolve(args.outDir || 'market_out');
  const nowMs = args.nowMs ? Number(args.nowMs) : Date.now();
  const todayBj = bjParts(nowMs).dateStr;

  const state = loadState(stateDir);
  const parts = readLaneParts(partsDir);
  if (!parts.length) {
    throw new Error(`no valid lane part JSON files found in ${partsDir}; refusing to overwrite state or publish`);
  }
  log(`merging ${parts.length} lane parts from ${partsDir}`);

  const prevManifest = await loadPrevManifestArg(args.prevManifest, state.prevManifest);
  // 在合入 lane 增量前快照上一版各组截面，供 85% 缩水保护沿用
  const prevGroupsData = {};
  for (const g of GROUPS) prevGroupsData[g] = Object.values(state.groups[g] || {});

  const groups = Object.fromEntries(GROUPS.map((g) => [g, { ...(state.groups[g] || {}) }]));
  const curves = { ...(state.curves || {}) };
  const curveMeta = {};
  for (const [pk, m] of Object.entries(state.curveMeta || {})) curveMeta[pk] = { ...m };

  const ccbMeta = { ...(state.ccbMeta || {}) };
  const icbcEnro = { ...(state.icbcEnro || {}) };
  const pages = { ...(state.pages || {}) };
  const cursors = { ...(state.cursors || {}) };
  const userCodes = normalizeUserCodes(state.userCodes || {});
  const healthMap = {};
  for (const [k, v] of Object.entries(state.sourcesHealth || {})) {
    if (v && typeof v === 'object') healthMap[v.provider || k] = { ...v, provider: v.provider || k };
  }
  const runHealthMap = {};
  const moneyRank = {};
  const subscribeProcessed = [];
  const softBudgetLanes = [];

  const fundAgg = { catalog: 0, quoted: 0, batchesTotal: 0, batchesFailed: 0, rankY7: 0, curves: 0 };
  for (const p of parts) {
    if (p.stats && p.stats.funds) {
      const fsStat = p.stats.funds;
      fundAgg.catalog = Math.max(fundAgg.catalog, Number(fsStat.catalog || 0));
      fundAgg.quoted += Number(fsStat.quoted || 0);
      fundAgg.batchesTotal += Number(fsStat.batchesTotal || 0);
      fundAgg.batchesFailed += Number(fsStat.batchesFailed || 0);
      fundAgg.rankY7 += Number(fsStat.rankY7 || 0);
      fundAgg.curves += Number(fsStat.curves || 0);
    }
    for (const g of Object.keys(p.groups || {})) {
      const targetGroup = GROUPS.includes(g) ? g : null;
      const bucket = p.groups[g];
      const entries = Array.isArray(bucket) ? bucket : Object.values(bucket || {});
      for (const rec of entries) {
        let arr;
        try { arr = Array.isArray(rec) ? rec : encodeCrossSectionItem(rec); } catch { continue; }
        if (!arr || !arr[0]) continue;
        const grp = targetGroup || SRC_PREFIX_TO_GROUP[String(arr[0]).split(':')[0]] || g;
        if (!groups[grp]) groups[grp] = {};
        groups[grp][arr[0]] = mergeItemArray(groups[grp][arr[0]] || null, arr);
      }
    }
    for (const [pk, val] of Object.entries(p.curves || {})) {
      const { points, type } = curvePointsAndType(val);
      const prev = curves[pk] || null;
      const safePoints = mergePointsPreservingChangePct(prev, points);
      const res = mergeCurvePoints(prev, safePoints, type || (prev && prev.t) || 'nav', MAX_CURVE_POINTS);
      if (res.curve && res.curve.rows && res.curve.rows.length) curves[pk] = res.curve;
    }
    for (const [pk, ts] of Object.entries(p.curve_fetched || {})) {
      const m = curveMeta[pk] || {};
      m.fetched_ms = Math.max(Number(m.fetched_ms || 0), Number(ts || 0));
      curveMeta[pk] = m;
    }
    for (const [pk, ts] of Object.entries(p.curve_attempted || {})) {
      const m = curveMeta[pk] || {};
      m.attempted_ms = Math.max(Number(m.attempted_ms || 0), Number(ts || 0));
      curveMeta[pk] = m;
    }
    for (const [pk, ts] of Object.entries(p.curve_full_v2 || {})) {
      const m = curveMeta[pk] || {};
      m.full_v2 = Math.max(Number(m.full_v2 || 0), Number(ts || 0));
      delete m.empty_ms;
      curveMeta[pk] = m;
    }
    for (const [pk, ts] of Object.entries(p.curve_empty || {})) {
      const m = curveMeta[pk] || {};
      m.empty_ms = Math.max(Number(m.empty_ms || 0), Number(ts || 0));
      curveMeta[pk] = m;
    }
    for (const [code, meta] of Object.entries(p.ccb_meta || {})) {
      const norm = normCcbMetaEntry(meta);
      if (norm) ccbMeta[code] = norm;
    }
    for (const [code, enro] of Object.entries(p.icbc_enro || {})) {
      if (enro !== undefined && enro !== null) icbcEnro[code] = String(enro);
    }
    const pp = p.pages || {};
    if (Number(pp.ccb_total_page || 0) > 0) pages.ccb_total_page = Math.max(Number(pages.ccb_total_page || 0), Number(pp.ccb_total_page));
    if (Number(pp.icbc_total_pages || 0) > 0) pages.icbc_total_pages = Math.max(Number(pages.icbc_total_pages || 0), Number(pp.icbc_total_pages));
    if (Number(pp.cmb_total_size || 0) > 0) pages.cmb_total_size = Math.max(Number(pages.cmb_total_size || 0), Number(pp.cmb_total_size));
    if (pp.ccb_nlcq11_tp) pages.ccb_nlcq11_tp = { ...(pages.ccb_nlcq11_tp || {}), ...pp.ccb_nlcq11_tp };
    Object.assign(cursors, p.cursors || {});

    for (const [prov, arr] of Object.entries(p.user_codes || {})) {
      if (!userCodes[prov]) userCodes[prov] = [];
      if (Array.isArray(arr)) userCodes[prov] = uniq(userCodes[prov].concat(arr.map(String))).slice(-2000);
    }
    const HEALTH_RANK = { error: 4, stale: 3, degraded: 2, ok: 1, unknown: 0 };
    for (const [prov, h] of Object.entries(p.sources_health || {})) {
      if (!h || typeof h !== 'object') continue;
      const key = h.provider || prov;
      const prevH = runHealthMap[key];
      const nextStatus = h.status || 'unknown';
      const prevStatus = (prevH && prevH.status) || 'unknown';
      const keepStatus = (HEALTH_RANK[prevStatus] || 0) > (HEALTH_RANK[nextStatus] || 0) ? prevStatus : nextStatus;
      runHealthMap[key] = { ...(prevH || {}), ...h, provider: key, status: keepStatus };
    }
    for (const [code, info] of Object.entries(p.fund_money_rank || {})) {
      moneyRank[code] = { ...(moneyRank[code] || {}), ...info };
    }
    for (const e of p.subscribe_processed || []) subscribeProcessed.push(e);
    if (p.soft_budget_hit) softBudgetLanes.push(p.lane);
  }

  // 本轮实际执行的源以本轮聚合结果覆盖旧状态（恢复后立即清除旧 stale/error）；未执行源沿用历史状态
  for (const [k, v] of Object.entries(runHealthMap)) {
    healthMap[k] = v;
  }

  // 跨 lane 聚合基金健康状态，避免单个 lane 偶发超时覆盖其余健康 lane 的报价汇总
  if (fundAgg.batchesTotal > 0) {
    const aggRate = fundAgg.batchesFailed / fundAgg.batchesTotal;
    const aggStatus = (aggRate >= 0.8 && fundAgg.quoted === 0) ? 'error' : (aggRate > 0.05 ? 'degraded' : 'ok');
    healthMap.fund = {
      ...(healthMap.fund || {}),
      provider: 'fund',
      status: aggStatus,
      count: fundAgg.quoted,
      checked_at: new Date(nowMs).toISOString(),
      message: `catalog=${fundAgg.catalog}, quoted=${fundAgg.quoted}, valBatchFailureRate=${(aggRate * 100).toFixed(2)}%, rankY7=${fundAgg.rankY7}, curves=${fundAgg.curves}`,
    };
  }

  // 货基 7 日年化榜应用到全市场货基行
  let moneyRankApplied = 0;
  for (const [code, info] of Object.entries(moneyRank)) {
    const pk = `fund:${code}`;
    const existing = groups.funds[pk];
    if (!existing) continue;
    const nd = info.nd || existing[5] || '';
    const patch = encodeCrossSectionItem({
      key: pk, code, name: info.name || existing[2] || code, uk: 'income', nd,
      nav: null, w: info.w, y7: info.y7, st: existing[10] === 'closed' ? 'closed' : 'open',
    });
    const merged = mergeItemArray(existing, patch);
    merged[4] = 'income';
    merged[6] = null;
    const rankIsFresh = !existing[5] || !nd || nd >= existing[5];
    if (rankIsFresh && info.y7 !== null && info.y7 !== undefined) merged[8] = info.y7;
    if (rankIsFresh && info.w !== null && info.w !== undefined) merged[7] = info.w;
    groups.funds[pk] = merged;
    moneyRankApplied++;
  }

  // 全部曲线重算 computeSeriesReturns 并回填截面 ex / y7 / 最新有效点
  let curvesSynced = 0;
  for (const [pk, packed] of Object.entries(curves)) {
    if (!packed || !Array.isArray(packed.rows) || !packed.rows.length) continue;
    const grp = SRC_PREFIX_TO_GROUP[pk.split(':')[0]];
    if (!grp || !groups[grp]) continue;
    const prevRow = groups[grp][pk] || null;
    const row = buildRowFromCurve(prevRow, pk, packed, nowMs, { uk: packed.t || (prevRow && prevRow[4]) || 'nav' });
    groups[grp][pk] = row;
    const m = curveMeta[pk] || {};
    m.points = packed.rows.length;
    m.nd = row[5] || m.nd || '';
    curveMeta[pk] = m;
    curvesSynced++;
  }

  // sources_health 汇总对齐最终组计数与归属日
  const healthList = [];
  const seenProv = new Set();
  for (const g of GROUPS) {
    const prov = GROUP_TO_SOURCE[g];
    if (seenProv.has(prov)) continue;
    seenProv.add(prov);
    const rowsMap = groups[g] || {};
    const cnt = Object.keys(rowsMap).length;
    const asOf = maxNdOfRows(rowsMap);
    const h = healthMap[prov] ? { ...healthMap[prov] } : {};
    h.provider = prov;
    if (!h.status || h.status === 'unknown') h.status = cnt > 0 ? 'ok' : 'degraded';
    if (h.status === 'error' && cnt > 0) {
      h.status = 'stale';
      h.message = `${h.message || '本轮部分抓取失败'}；截面沿用状态库旧数据`;
    }
    h.count = cnt;
    if (!h.as_of) h.as_of = asOf;
    if (!h.checked_at) h.checked_at = new Date(nowMs).toISOString();
    if (!h.message) h.message = cnt > 0 ? '分片导出正常' : '该组暂无数据';
    healthList.push(h);
  }

  const skipMinTotalGuard = Boolean(args.skipMinTotalGuard || process.env.SKIP_MIN_TOTAL_GUARD === '1');
  const exportRes = await exportShardsToDir({
    outDir,
    groupsMap: groups,
    curvesMap: curves,
    aliases: { ...VERIFIED_ALIASES },
    sourcesHealth: healthList,
    prevManifest,
    prevGroupsData,
    prevReleasesDir: args.prevReleasesDir || process.env.PREV_RELEASES_DIR || null,
    nowMs,
    maxCurvePoints: MAX_CURVE_POINTS,
    skipMinTotalGuard,
  });

  // 导出硬断言通过后再更新 state-dir 与 ACK 订阅队列（导出失败不会提前消掉订阅）
  saveState(stateDir, {
    groups, curves, curveMeta, ccbMeta, icbcEnro, cursors,
    sourcesHealth: Object.fromEntries(healthList.map((h) => [h.provider, h])),
    userCodes, pages, protectedPaths: state.protectedPaths,
  }, exportRes.manifest, nowMs);
  await ackSubscribeQueue(subscribeProcessed);

  const groupCounts = Object.fromEntries(GROUPS.map((g) => [g, exportRes.manifest.cross_section[g]?.count || 0]));
  log(`merge done: version=${exportRes.version}, groups=${JSON.stringify(groupCounts)}, curves=${exportRes.buildSummary.curve_total}, moneyRankApplied=${moneyRankApplied}, curvesSynced=${curvesSynced}, softBudgetLanes=${JSON.stringify(softBudgetLanes)} -> ${outDir}`);
  return { exportRes, stateDir, outDir, groupCounts };
}

// ---------------- main ----------------

async function main() {
  const args = parseCliArgs();
  const mode = String(args.mode || 'collect');
  if (mode === 'collect') {
    await runCollect(args);
  } else if (mode === 'merge') {
    await runMerge(args);
  } else {
    throw new Error(`unknown --mode=${mode} (expected collect or merge)`);
  }
}

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  main().catch((e) => {
    console.error(`[gha-market] fatal: ${e && e.stack ? e.stack : e}`);
    process.exit(1);
  });
}
