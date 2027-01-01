import { toNum, bjParts, fnv1aHex } from './codec.js';
import {
  kvGet, kvSet, kvGetJson, kvSetJson, kvSetBatch, kvGetMany,
  upsertCrossSection, mergeAndSaveCurves, appendPointsToExistingCurves, enqueueJobs,
} from './store.js';
import { startExportPlan, runExportCsGroup, runExportCurvesBatch, runRebuildSearch, runPublishManifest } from './exporter.js';
import {
  FUND_FIELDS, FUND_VAL_LAST_URL, LSJZ_URL, FUND_CODE_JS_URL,
  parseFundValuationLast, parseLsjz, parsePingzhongdata, parseRankHandlerHb, parseFundCatalogChunk,
} from '../parsers/fund.js';
import { ICBC_PAPI_BASE, ICBC_HEADERS, icbcManagerShort, isIcbcRetailItem, parseIcbcProductList, parseIcbcNavList } from '../parsers/icbc.js';
import {
  CCB_TRAN_URL, CCB_AJAX_HEADERS, CCB_SALE_TRAN_URL, CCB_SALE_AJAX_HEADERS,
  parseCcbListPayload, parseCcbNlcq11Payload, parseCcbHistoryTxt, buildCcbHistorySeries,
} from '../parsers/ccb.js';
import { computeSeriesReturns, mergeExArray } from './yieldCalc.js';
import {
  finprodHeaders, cfwebHeaders, cmbPayloadOk, parseCmbFinprodPage, parseCmbFilterItems, parseCmbSaValue, parseCmbNonSaValue,
} from '../parsers/cmb.js';
import { BOCWM_CATALOG_URL, BOCWM_NAV_URL, BOCWM_BASE, parseBocwmNavApi, parseBocwmCatalogChunk } from '../parsers/bocwm.js';
import { ETF_SEEDS, parseTencentQuoteText, parseTencentKline } from '../parsers/tencent.js';
import { SEED_ICBC, SEED_CCB, SEED_CMB, SEED_BOCWM, SEED_FUNDS } from './seeds.js';

const SLICE_LEN = 65536; // 64KB KV slices for large catalog raw text
const SLICE_OVERLAP = 8192; // overlap prevents record truncation at 64KB slice boundaries
const CHUNK_MAX = 32768; // parse <=32KB per job invocation

async function markSynResolved(db, synReq, nowMs, value = null) {
  if (!synReq || !synReq.code) return;
  try {
    await db.prepare('UPDATE syn_code_requests SET resolved_at = ? WHERE code = ? AND provider_hint = ?')
      .bind(value || new Date(nowMs).toISOString(), synReq.code, synReq.provider_hint || '').run();
  } catch { /* table may not exist in isolated deployments */ }
}

function simpleJob(domain, kind, idTag, payload, priority, nextRunAt) {
  return { id: `${domain}:${kind}:${idTag}`, domain, kind, payload, priority, nextRunAt };
}

// 在售状态判定：银行理财列表接口不含显式在售标志，以最新披露/估值日期是否在近期窗口内判定“在售/近期活跃”。
// 窗口同时包容节假日预披露未来日期（如 2027-01-04）与周末/非每日估值产品（如每周披露）。
function classifyRecencySt(nd, nowMs, windowDays = 14) {
  const s = String(nd || '').trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return 'closed';
  const todayStr = bjParts(nowMs || Date.now()).dateStr;
  const ndMs = Date.parse(s + 'T00:00:00Z');
  const todayMs = Date.parse(todayStr + 'T00:00:00Z');
  if (!Number.isFinite(ndMs) || !Number.isFinite(todayMs)) return 'unknown';
  const diffDays = (todayMs - ndMs) / 86400000;
  return (diffDays <= windowDays && diffDays >= -windowDays) ? 'open' : 'closed';
}

// 选择归属日 <= 北京今天 的最新有效披露点（节假日预披露未来日保留在曲线中但不作为当前截面最新值）
function pickEffectiveLast(points, fallbackLast, nowMs) {
  const todayStr = bjParts(nowMs || Date.now()).dateStr;
  const arr = Array.isArray(points) ? points : [];
  for (let i = arr.length - 1; i >= 0; i--) {
    if (arr[i] && arr[i].date && arr[i].date <= todayStr) return arr[i];
  }
  if (fallbackLast && fallbackLast.date && fallbackLast.date <= todayStr) return fallbackLast;
  return {};
}

export async function enqueueBootstrap(db, nowMs) {
  const jobs = [];
  for (const code of SEED_ICBC) {
    jobs.push(simpleJob('icbc', 'icbc_nav', code, { code, pageSize: 300 }, 12, nowMs));
  }
  for (const code of SEED_CCB) {
    jobs.push(simpleJob('ccb', 'ccb_curve', code, { code, full: true }, 12, nowMs));
  }
  for (const code of SEED_CMB) {
    jobs.push(simpleJob('cmb', 'cmb_curve', code, { code, full: true }, 12, nowMs));
  }
  for (const code of SEED_BOCWM) {
    jobs.push(simpleJob('bocwm', 'bocwm_curve', code, { code, pages: 3 }, 12, nowMs));
  }
  for (const code of SEED_FUNDS) {
    jobs.push(simpleJob('fund_em_web', 'fund_curve', code, { code }, 12, nowMs));
  }
  jobs.push(simpleJob('tencent', 'tencent_quote', 'etfs16', {}, 15, nowMs));
  for (let i = 0; i < ETF_SEEDS.length; i += 4) {
    jobs.push(simpleJob('tencent', 'tencent_kline', `g${i}`, { secids: ETF_SEEDS.slice(i, i + 4).map((e) => e.secid) }, 25, nowMs));
  }
  // Initial ICBC catalog pages, CCB list pages, CMB open pages, fund money rank pages
  for (let p = 1; p <= 6; p++) {
    jobs.push(simpleJob('icbc', 'icbc_list_page', `p${p}`, { page: p }, 30, nowMs));
  }
  for (let p = 1; p <= 8; p++) {
    jobs.push(simpleJob('ccb', 'ccb_list_page', `init_p${p}`, { pages: [p] }, 30, nowMs));
  }
  for (let p = 1; p <= 4; p++) {
    jobs.push(simpleJob('cmb', 'cmb_list_page', `init_p${p}`, { status: '1', pages: [p] }, 30, nowMs));
  }
  for (let p = 1; p <= 8; p++) {
    jobs.push(simpleJob('fund_em_web', 'rank_hb_page', `init_p${p}`, { page: p }, 28, nowMs));
  }
  jobs.push(simpleJob('internal', 'fund_catalog_start', 'daily', {}, 50, nowMs));
  // Initial export plan scheduled after seeds have had time to complete
  jobs.push(simpleJob('internal', 'export_start', 'initial', {}, 40, nowMs + 180000));
  const n = await enqueueJobs(db, jobs, nowMs);
  await kvSetJson(db, 'bootstrap_done', { at: new Date(nowMs).toISOString(), queued: n });
  return n;
}

// Priority route for arbitrary public code (checks explicit hint, then fund 6-digit rule, then col_cross_section).
export async function resolveCodeRoute(db, codeRaw, hintRaw = '') {
  const code = String(codeRaw || '').trim();
  const hint = String(hintRaw || '').trim().toLowerCase();
  if (hint && ['icbc', 'ccb', 'cmb', 'bocwm', 'fund', 'tencent'].includes(hint)) {
    return routeForProvider(hint, code);
  }
  const mIdx = code.indexOf(':');
  if (mIdx > 0) {
    const prefix = code.slice(0, mIdx).toLowerCase();
    const rest = code.slice(mIdx + 1);
    if (['icbc', 'ccb', 'cmb', 'bocwm', 'fund', 'tencent'].includes(prefix)) return routeForProvider(prefix, rest);
  }
  if (/^\d{6}$/.test(code)) return routeForProvider('fund', code);
  if (/^(sh|sz|bj)\d{6}$/i.test(code)) return routeForProvider('tencent', code.toLowerCase());
  // Look up already-known provider_key in col_cross_section (indexed by code_lower).
  try {
    const r = await db.prepare('SELECT provider_key FROM col_cross_section WHERE code_lower = ? LIMIT 2').bind(code.toLowerCase()).all();
    const rows = r.results || [];
    if (rows.length) {
      const pk = rows[0].provider_key;
      const prefix = pk.split(':')[0];
      if (['icbc', 'ccb', 'cmb', 'bocwm', 'fund', 'tencent'].includes(prefix)) {
        return routeForProvider(prefix, pk.slice(prefix.length + 1));
      }
    }
  } catch { /* ignore */ }
  return { provider: null, code };
}

function routeForProvider(provider, code) {
  if (provider === 'fund') return { provider: 'fund', domain: 'fund_em_web', kind: 'fund_curve', code };
  if (provider === 'tencent') return { provider: 'tencent', domain: 'tencent', kind: 'tencent_kline', code, secid: code.toLowerCase() };
  const domain = provider;
  const kind = provider === 'icbc' ? 'icbc_nav' : (provider === 'ccb' ? 'ccb_curve' : (provider === 'cmb' ? 'cmb_curve' : 'bocwm_curve'));
  return { provider, domain, kind, code };
}

export async function processSynCodeRequests(db, nowMs, limit = 8) {
  let rows = [];
  try {
    const res = await db.prepare(
      'SELECT code, provider_hint, request_count, last_seen_at FROM syn_code_requests WHERE resolved_at IS NULL ORDER BY request_count DESC, last_seen_at DESC LIMIT ?',
    ).bind(Math.min(limit, 30)).all();
    rows = res.results || [];
  } catch {
    return { queued: 0, skipped: 0 }; // syn_code_requests not provisioned yet
  }
  const jobs = [];
  const needsHint = [];
  const enqueuedByProvider = {};
  const batchRows = rows.slice(0, Math.min(limit, 10));
  for (const r of batchRows) {
    const route = await resolveCodeRoute(db, r.code, r.provider_hint || '');
    if (!route.provider) {
      needsHint.push(r);
      continue;
    }
    const synReq = { code: r.code, provider_hint: r.provider_hint || '' };
    let payload;
    if (route.kind === 'icbc_nav') payload = { code: route.code, pageSize: 300, synReq };
    else if (route.kind === 'ccb_curve' || route.kind === 'cmb_curve' || route.kind === 'fund_curve') payload = { code: route.code, full: true, synReq };
    else if (route.kind === 'bocwm_curve') payload = { code: route.code, pages: 3, synReq };
    else if (route.kind === 'tencent_kline') payload = { secids: [route.secid || route.code], synReq };
    if (payload) {
      jobs.push(simpleJob(route.domain, route.kind, `syn_${route.code}`, payload, 10, nowMs));
      const prov = route.provider === 'fund' ? 'fund' : route.provider;
      if (!enqueuedByProvider[prov]) enqueuedByProvider[prov] = [];
      enqueuedByProvider[prov].push(route.code);
    }
  }
  for (const r of needsHint) {
    try {
      await db.prepare('UPDATE syn_code_requests SET resolved_at = ? WHERE code = ? AND provider_hint = ?')
        .bind('needs_hint', r.code, r.provider_hint || '').run();
    } catch { /* ignore */ }
  }
  if (jobs.length) await enqueueJobs(db, jobs, nowMs);
  // 把成功入队的订阅代码纳入 user_codes:* 持续刷新池，使后续周期任务继续跟踪最新净值
  for (const [prov, codes] of Object.entries(enqueuedByProvider)) {
    const key = `user_codes:${prov}`;
    const prev = await kvGetJson(db, key, []);
    const merged = Array.from(new Set([...(Array.isArray(prev) ? prev : []), ...codes])).slice(-2000);
    await kvSetJson(db, key, merged);
  }
  return { queued: jobs.length, skipped: needsHint.length };
}

// ---- Individual upstream job handlers (each does bounded small batches) ----

async function handleFundValBatch(payload, ctx) {
  const { db, http, nowMs } = ctx;
  let codes = (payload.codes || []).map((c) => String(c).trim()).filter((c) => /^\d{6}$/.test(c));
  codes = Array.from(new Set(codes)).slice(0, 400); // <= 2 batches of 200 codes per job
  if (!codes.length) return { count: 0 };
  // Look up known income unit_kind from existing cross_section rows (PK reads).
  const keys = codes.map((c) => `fund:${c}`);
  const ukMap = {};
  for (let i = 0; i < keys.length; i += 80) {
    const sub = keys.slice(i, i + 80);
    const ph = sub.map(() => '?').join(',');
    const r = await db.prepare(`SELECT provider_key, item_json FROM col_cross_section WHERE provider_key IN (${ph})`).bind(...sub).all();
    for (const row of r.results || []) {
      try { ukMap[row.provider_key.slice(5)] = JSON.parse(row.item_json)[4]; } catch { /* ignore */ }
    }
  }
  if (Array.isArray(payload.incomeCodes)) for (const c of payload.incomeCodes) ukMap[String(c)] = 'income';

  // FundValuationLast 响应不带基金类型字段：货基的 NAV 其实是万份收益。
  // 对尚未确认口径（uk 未知）的代码绝不猜测为净值型写入，改派权威曲线任务（pingzhongdata 可判定口径）补齐。
  const knownCodes = codes.filter((c) => ukMap[c] === 'income' || ukMap[c] === 'nav' || ukMap[c] === 'market');
  const unknownCodes = codes.filter((c) => !ukMap[c]);
  if (unknownCodes.length) {
    const curveJobs = [];
    for (const c of unknownCodes.slice(0, 30)) {
      curveJobs.push(simpleJob('fund_em_web', 'fund_curve', `uk_${c}`, { code: c }, 28, nowMs));
    }
    if (curveJobs.length) await enqueueJobs(db, curveJobs, nowMs);
  }

  const allItems = [];
  for (let off = 0; off < knownCodes.length; off += 200) {
    const batch = knownCodes.slice(off, off + 200);
    const url = `${FUND_VAL_LAST_URL}?FCODES=${batch.join(',')}&FIELDS=${FUND_FIELDS}`;
    const payloadJson = await http.requestJson('fund_em', url, {
      timeoutMs: 12000,
      headers: { Referer: 'https://fund.eastmoney.com/' },
    });
    const items = parseFundValuationLast(payloadJson, (c) => ukMap[c]);
    const todayStr = bjParts(nowMs).dateStr;
    for (const it of items) {
      // 截面最新归属日不取未来节假日预披露点（未来预披露点不写入截面，已有截面行保持不变）
      if (it.nd && it.nd <= todayStr) allItems.push(it);
    }
  }
  if (allItems.length) {
    await upsertCrossSection(db, allItems.map((it) => ({ ...it, st: 'unknown' })), 'funds', nowMs, { mergeExisting: true });
  }
  if (payload.appendCurves) {
    const curveUpdates = [];
    for (const it of allItems) {
      if (it.point && it.point.date && (it.point.unit_nav != null || it.point.wanshou != null)) {
        curveUpdates.push({ providerKey: it.key, type: it.uk, points: [it.point] });
      }
    }
    await mergeAndSaveCurves(db, curveUpdates, nowMs);
  }
  return { count: allItems.length };
}

async function handleFundCurve(payload, ctx) {
  const { db, http, nowMs } = ctx;
  const code = String(payload.code || '').trim();
  if (!code) return { skipped: true };
  const url = `https://fund.eastmoney.com/pingzhongdata/${code}.js`;
  const r = await http.request('fund_em_web', url, {
    timeoutMs: 15000,
    headers: { Referer: `https://fund.eastmoney.com/${code}.html` },
  });
  let parsed = parsePingzhongdata(r.text);
  if (!parsed.points.length) {
    const lsjzUrl = `${LSJZ_URL}?fundCode=${code}&pageIndex=1&pageSize=20`;
    const lsjzJson = await http.requestJson('fund_em', lsjzUrl, {
      timeoutMs: 12000,
      headers: { Referer: 'https://fundf10.eastmoney.com/' },
    });
    parsed = { name: parsed.name, ...parseLsjz(lsjzJson) };
  }
  const merged = await mergeAndSaveCurves(db, [{ providerKey: `fund:${code}`, type: parsed.uk, points: parsed.points }], nowMs);
  const last = pickEffectiveLast(parsed.points, parsed.points[parsed.points.length - 1], nowMs);
  await upsertCrossSection(db, [{
    key: `fund:${code}`, code, name: parsed.name || code, uk: parsed.uk,
    nd: last.date || '', nav: parsed.uk === 'income' ? null : (last.unit_nav ?? null),
    w: parsed.uk === 'income' ? (last.wanshou ?? null) : null,
    y7: parsed.uk === 'income' ? (last.yield7d_pct ?? null) : null,
    st: 'open',
  }], 'funds', nowMs, { mergeExisting: true });
  await markSynResolved(db, payload.synReq, nowMs);
  return { code, uk: parsed.uk, points: parsed.points.length, written: merged.written };
}

async function handleRankHbPage(payload, ctx) {
  const { db, http, nowMs } = ctx;
  const page = Math.max(1, Number(payload.page || 1));
  const url = `https://fund.eastmoney.com/data/rankhandler.aspx?op=ph&dt=hb&ft=hb&rs=&gs=0&sc=7r&st=desc&sd=&ed=&qdii=&tabSubtype=,,,,,&pi=${page}&pn=100&dx=0&v=0.2`;
  const r = await http.request('fund_em_web', url, {
    timeoutMs: 18000,
    headers: { Referer: 'https://fund.eastmoney.com/data/fundranking.html' },
  });
  const parsed = parseRankHandlerHb(r.text);
  await upsertCrossSection(db, parsed.items.map((it) => ({ ...it, st: 'open' })), 'funds', nowMs, { mergeExisting: true });
  const incomePts = parsed.items.filter((it) => it.w !== null && it.nd).map((it) => ({
    providerKey: it.key, point: { date: it.nd, wanshou: it.w, yield7d_pct: it.y7 },
  }));
  await appendPointsToExistingCurves(db, incomePts, nowMs);
  await kvSetJson(db, 'rank_hb_meta', { total: parsed.total, page, updated_at: new Date(nowMs).toISOString() });
  return { page, count: parsed.items.length, total: parsed.total };
}

async function handleFundCatalogStart(payload, ctx) {
  const { db, http, nowMs } = ctx;
  const r = await http.request('fund_em_web', FUND_CODE_JS_URL, {
    timeoutMs: 25000,
    headers: { Referer: 'https://fund.eastmoney.com/' },
  });
  const text = r.text || '';
  const sliceCount = Math.max(1, Math.ceil(text.length / SLICE_LEN));
  const entries = [];
  for (let i = 0; i < sliceCount; i++) {
    const end = i === sliceCount - 1 ? text.length : Math.min(text.length, (i + 1) * SLICE_LEN + SLICE_OVERLAP);
    entries.push([`fundcat:slice:${i}`, text.slice(i * SLICE_LEN, end)]);
  }
  for (let off = 0; off < entries.length; off += 40) await kvSetBatch(db, entries.slice(off, off + 40));
  await kvSetJson(db, 'fundcat:meta', { totalLen: text.length, sliceLen: SLICE_LEN, sliceCount, at: nowMs });
  await kvSet(db, 'fundcat:pos', '0');
  await enqueueJobs(db, [simpleJob('internal', 'fund_catalog_chunk', 'pos_0', { pos: 0 }, 45, nowMs)], nowMs);
  return { totalLen: text.length, sliceCount };
}

async function handleFundCatalogChunk(payload, ctx) {
  const { db, nowMs } = ctx;
  const meta = await kvGetJson(db, 'fundcat:meta', null);
  if (!meta) return { waitingCatalog: true };
  const pos = Math.max(0, Number(payload.pos || 0));
  if (pos >= meta.totalLen) return { done: true };
  const sliceIdx = Math.floor(pos / meta.sliceLen);
  const sliceText = await kvGet(db, `fundcat:slice:${sliceIdx}`) || '';
  const localPos = pos - sliceIdx * meta.sliceLen;
  const parsed = parseFundCatalogChunk(sliceText, localPos, CHUNK_MAX);
  const absNextPos = sliceIdx * meta.sliceLen + parsed.nextPos;
  const done = parsed.done || absNextPos >= meta.totalLen - 2;

  if (parsed.items.length) {
    await upsertCrossSection(db, parsed.items.map((it) => ({
      key: `fund:${it.code}`, code: it.code, name: it.name, mgr: '', uk: it.uk,
      nd: '', nav: null, w: null, y7: null, st: 'unknown',
    })), 'funds', nowMs, { mergeExisting: true });
  }
  await kvSet(db, 'fundcat:pos', String(done ? meta.totalLen : absNextPos));
  if (!done && absNextPos > pos) {
    await enqueueJobs(db, [simpleJob('internal', 'fund_catalog_chunk', `pos_${absNextPos}`, { pos: absNextPos }, 45, nowMs)], nowMs);
  } else if (done) {
    await kvSetJson(db, 'fundcat:completed', { at: nowMs, totalLen: meta.totalLen });
  }
  return { parsed: parsed.items.length, pos: absNextPos, done };
}

async function handleIcbcListPage(payload, ctx) {
  const { db, http, nowMs } = ctx;
  const page = Math.max(1, Number(payload.page || 1));
  const body = {
    saleTarget: payload.saleTarget || '1,2,3,4,5,6,7',
    prodIdOrName: payload.kw || '',
    zoneNo: '0000',
    pageIndex: page,
    pageSize: Math.min(50, Math.max(20, Number(payload.pageSize || 50))),
    enroFrid: payload.enroFrid || '',
  };
  const data = await http.requestJson('icbc', `${ICBC_PAPI_BASE}/finance/deposit/general/productList`, {
    method: 'POST', jsonBody: body, headers: ICBC_HEADERS, timeoutMs: 15000,
  });
  const parsed = parseIcbcProductList(data);
  // 保留个人零售（2/3/5/6）及 7 类下 12 家机构代销（enroFrid 非空且非 GY），剔除法人自营与 GY 私募
  const items = payload.retailOnly === false
    ? parsed.items
    : parsed.items.filter((it) => isIcbcRetailItem(it));
  if (items.length) await upsertCrossSection(db, items, 'icbc', nowMs, { mergeExisting: true });
  if (parsed.pages > 0 && payload.recordPages !== false) {
    await kvSet(db, 'icbc_total_pages_retail', String(parsed.pages));
  }
  return { page, count: items.length, rawCount: parsed.items.length, total: parsed.total, pages: parsed.pages };
}

async function handleIcbcNav(payload, ctx) {
  const { db, http, nowMs } = ctx;
  const code = String(payload.code || '').trim();
  if (!code) return { skipped: true };
  const quoteOnly = !!payload.quoteOnly;
  // quoteOnly 用 120 点兼顾覆盖与吞吐；完整曲线任务尊重调用方 pageSize（最高 300）以支持日频产品近 1 年年化
  const reqPageSize = quoteOnly ? 120 : Math.min(300, Math.max(120, Number(payload.pageSize || 300)));
  const body = {
    prodId: code,
    pageIndex: quoteOnly ? 1 : Math.max(1, Number(payload.pageIndex || 1)),
    pageSize: reqPageSize,
  };
  // 自营（enroFrid 空）走 general/getNetValue 有全量历史；代销走 consignment/getNetValueList。失败/空互备。
  const enro = String(payload.enroFrid === undefined || payload.enroFrid === null ? '' : payload.enroFrid).trim();
  const channels = enro
    ? ['consignment', 'general']
    : ['general', 'consignment'];
  let parsed = null;
  let usedChannel = '';
  let emptyParsed = null;
  let lastErr = null;
  for (const ch of channels) {
    const url = ch === 'general'
      ? `${ICBC_PAPI_BASE}/finance/deposit/general/getNetValue`
      : `${ICBC_PAPI_BASE}/finance/deposit/consignment/getNetValueList`;
    try {
      const data = await http.requestJson('icbc', url, {
        method: 'POST', jsonBody: body, headers: ICBC_HEADERS, timeoutMs: 15000,
      });
      const p = parseIcbcNavList(data, payload.name || '');
      if (p.points.length) {
        parsed = p;
        usedChannel = ch;
        break;
      }
      if (!emptyParsed) emptyParsed = p;
    } catch (e) {
      if (e && (e.subrequestBudget || e.circuit)) throw e;
      lastErr = e;
    }
  }
  if (!parsed) {
    if (emptyParsed) {
      parsed = emptyParsed;
    } else {
      throw lastErr || new Error(`icbc nav failed for ${code}`);
    }
  }
  if (!quoteOnly && parsed.points.length) {
    await mergeAndSaveCurves(db, [{ providerKey: `icbc:${code}`, type: parsed.uk, points: parsed.points }], nowMs);
  }
  const asOf = bjParts(nowMs).dateStr;
  const metrics = computeSeriesReturns(parsed.points, parsed.uk, asOf);
  const last = pickEffectiveLast(parsed.points, parsed.latest, nowMs);
  const nd = last.date || '';
  const st = !nd ? 'unknown' : (quoteOnly || payload.reclassifySt !== false ? classifyRecencySt(nd, nowMs) : 'unknown');
  const y7 = parsed.uk === 'income' ? (last.yield7d_pct ?? metrics.calcY7Compound ?? null) : null;
  const ex = mergeExArray(null, {
    ret1m: metrics.ret1m, ret3m: metrics.ret3m, ret1y: metrics.ret1y, ret7d: metrics.ret7d,
  });
  const rec = {
    key: `icbc:${code}`, code, name: parsed.name || code,
    mgr: payload.mgr ? icbcManagerShort(payload.mgr) : (payload.mgrName || ''),
    uk: parsed.uk, nd,
    nav: parsed.uk === 'income' ? null : (last.unit_nav ?? null),
    w: parsed.uk === 'income' ? (last.wanshou ?? null) : null,
    y7,
    st,
    ex,
  };
  await upsertCrossSection(db, [rec], 'icbc', nowMs, { mergeExisting: true });
  if (quoteOnly && nd) {
    // 若该产品已有曲线（持仓/关注），顺带追加最新一点保持曲线不断档；无曲线目录品不建大曲线
    const pt = parsed.uk === 'income'
      ? (last.wanshou !== null && last.wanshou !== undefined ? { date: nd, wanshou: last.wanshou, yield7d_pct: y7 } : null)
      : (last.unit_nav > 0 ? { date: nd, unit_nav: last.unit_nav } : null);
    if (pt) await appendPointsToExistingCurves(db, [{ providerKey: `icbc:${code}`, point: pt }], nowMs);
  }
  await markSynResolved(db, payload.synReq, nowMs);
  return { code, uk: parsed.uk, points: quoteOnly ? (nd ? 1 : 0) : parsed.points.length, nd, st, channel: usedChannel || 'none' };
}

function ccbMetaKeyForCode(code) {
  return `ccb_meta:${fnv1aHex(String(code || '').trim().toUpperCase()).slice(0, 1)}`;
}

async function saveCcbMetaEntries(db, items) {
  const byBucket = new Map();
  for (const it of items || []) {
    if (!it || !it.code || !it.marketId || !it.agencyId) continue;
    const code = String(it.code).trim();
    const val = `${it.marketId}|${it.agencyId}|${it.subType || ''}`;
    const bk = ccbMetaKeyForCode(code);
    if (!byBucket.has(bk)) byBucket.set(bk, []);
    byBucket.get(bk).push([code, val]);
  }
  if (!byBucket.size) return;
  const keys = Array.from(byBucket.keys());
  const existing = await kvGetMany(db, keys);
  const writes = [];
  for (const [bk, pairs] of byBucket.entries()) {
    let map = {};
    const raw = existing.get(bk);
    if (raw) {
      try { map = JSON.parse(raw) || {}; } catch { map = {}; }
    }
    let changed = false;
    for (const [code, val] of pairs) {
      if (map[code] !== val) {
        map[code] = val;
        changed = true;
      }
    }
    if (changed) writes.push([bk, JSON.stringify(map)]);
  }
  if (writes.length) await kvSetBatch(db, writes);
}

async function lookupCcbMeta(db, code) {
  const c = String(code || '').trim();
  if (!c) return null;
  const map = await kvGetJson(db, ccbMetaKeyForCode(c), null);
  const raw = map && (map[c] || map[c.toUpperCase()]);
  if (!raw || typeof raw !== 'string') return null;
  const parts = raw.split('|');
  if (parts.length < 2 || !parts[0] || !parts[1]) return null;
  return { marketId: parts[0], agencyId: parts[1], subType: parts[2] || '' };
}

async function fetchCcbListPage(http, page, code = '') {
  const params = new URLSearchParams({
    CCB_IBSVersion: 'V5', SERVLET_NAME: 'WCCMainPlatV5', TXCODE: 'NLC165', Rs_MtdCd: '1',
    REC_IN_PAGE: '20', PAGE_JUMP: String(Math.max(1, page)), // REC_IN_PAGE=20 strictly (50 triggers HTML WAF)
  });
  if (code) params.set('IvsmPd_ECD', code);
  const url = `${CCB_TRAN_URL}?${params.toString()}`;
  const r = await http.request('ccb', url, { timeoutMs: 18000, headers: CCB_AJAX_HEADERS });
  return parseCcbListPayload(r.text);
}

async function handleCcbListPage(payload, ctx) {
  const { db, http, nowMs } = ctx;
  let pages = Array.isArray(payload.pages) && payload.pages.length ? payload.pages.slice(0, 4) : [Math.max(1, Number(payload.page || 1))];
  let totalCount = 0;
  let lastTotalPage = Number(payload.knownTotalPage || 0);
  for (const p of pages) {
    const res = await fetchCcbListPage(http, Number(p));
    totalCount += res.items.length;
    if (res.totalPage) lastTotalPage = res.totalPage;
    const stamped = res.items.map((it) => Object.assign({}, it, { st: classifyRecencySt(it.nd, nowMs) }));
    await upsertCrossSection(db, stamped, 'ccb', nowMs, { mergeExisting: true });
    await saveCcbMetaEntries(db, res.items);
    const curvePoints = res.items.filter((it) => it.point).map((it) => ({ providerKey: it.key, point: it.point }));
    await appendPointsToExistingCurves(db, curvePoints, nowMs);
  }
  if (lastTotalPage) await kvSet(db, 'ccb_total_page', String(lastTotalPage));
  return { pages, count: totalCount, totalPage: lastTotalPage };
}

async function handleCcbNlcq11Page(payload, ctx) {
  const { db, http, nowMs } = ctx;
  const sel = String(payload.selStCd === undefined ? '0' : payload.selStCd).trim();
  const page = Math.max(1, Number(payload.page || 1));
  const params = new URLSearchParams({
    CCB_IBSVersion: 'V5', SERVLET_NAME: 'WCCMainPlatV5', TXCODE: 'NLCQ11',
    Sel_StCd: sel, Fcn_Cd: '0', Txn_BO_ID: '110000000',
    Chnl_ID: '10060009', FndCo_Agnc_Sale_InsID: '005',
    Crt_Chnl_ID: '9999999999', PD_Sl_Obj_Cd: '01',
    REC_IN_PAGE: '10', PAGE_JUMP: String(page),
  });
  const url = `${CCB_SALE_TRAN_URL}?${params.toString()}`;
  const r = await http.request('ccb', url, { timeoutMs: 18000, headers: CCB_SALE_AJAX_HEADERS });
  const items = parseCcbNlcq11Payload(r.text);
  if (items.length) {
    await upsertCrossSection(db, items, 'ccb', nowMs, { mergeExisting: true });
  }
  const totalPage = Math.max(0, Math.min(200, Number(items.totalPage || 0) || 0));
  if (totalPage > 0) {
    const tp = await kvGetJson(db, 'ccb_nlcq11_tp', {});
    const map = tp && typeof tp === 'object' ? { ...tp } : {};
    if (Number(map[sel]) !== totalPage) {
      map[sel] = totalPage;
      await kvSetJson(db, 'ccb_nlcq11_tp', map);
    }
  }
  return { selStCd: sel, page, count: items.length, totalPage };
}

async function handleCcbCurve(payload, ctx) {
  const { db, http, nowMs } = ctx;
  const code = String(payload.code || '').trim();
  const quoteOnly = Boolean(payload.quoteOnly);
  let marketId = String(payload.marketId || '').trim();
  let agencyId = String(payload.agencyId || '').trim();
  let subType = String(payload.subType || '').trim();
  let foundItem = null;
  if (!marketId || !agencyId) {
    const cached = await lookupCcbMeta(db, code);
    if (cached) {
      marketId = cached.marketId;
      agencyId = cached.agencyId;
      if (!subType) subType = cached.subType;
    }
  }
  if (!marketId || !agencyId) {
    const listRes = await fetchCcbListPage(http, 1, code);
    const found = listRes.items.find((it) => it.code.toUpperCase() === code.toUpperCase()) || listRes.items[0];
    if (found) {
      foundItem = found;
      marketId = found.marketId; agencyId = found.agencyId; subType = found.subType;
      await upsertCrossSection(db, [found], 'ccb', nowMs, { mergeExisting: true });
      await saveCcbMetaEntries(db, [found]);
      if (found.point) {
        if (quoteOnly) {
          await appendPointsToExistingCurves(db, [{ providerKey: found.key, point: found.point }], nowMs);
        } else {
          await mergeAndSaveCurves(db, [{ providerKey: found.key, type: found.uk, points: [found.point] }], nowMs);
        }
      }
    }
  }
  if (!marketId || !agencyId) {
    if (quoteOnly) return { code, uk: 'nav', points: 0, skipped: true };
    throw new Error(`ccb marketId/agencyId missing for ${code}`);
  }

  const headers = Object.assign({}, CCB_AJAX_HEADERS, {
    Referer: `https://sinfo.ccb.com/cn/finance/products/net_value/detail.html?IvsmPd_ECD=${encodeURIComponent(code)}`,
  });
  const fetchCtrlMap = async (ctrl) => {
    const txtUrl = `https://sinfo.ccb.com/newsinfo/finance/${code}${marketId}${agencyId}40${ctrl}.txt`;
    // 静态历史文件可直接 GET；404 或解析失败时再按需走 NLCZST 触发/查询
    try {
      const direct = await http.request('ccb', txtUrl, { headers, timeoutMs: 18000 });
      const m = parseCcbHistoryTxt(direct.text, ctrl);
      if (m.size) return m;
    } catch (e) {
      if (e && (e.subrequestBudget || e.circuit)) throw e;
    }
    if (quoteOnly) return new Map();
    try {
      const q = new URLSearchParams({
        CCB_IBSVersion: 'V5', SERVLET_NAME: 'WCCMainPlatV5', TXCODE: 'NLCZST',
        IvsmPd_ECD: code, Txn_Mkt_ID: marketId, FndCo_Agnc_Sale_InsID: agencyId,
        PD_Grp_ECD: '40', Ctrl_Ind_Cgy: ctrl,
      });
      const ready = await http.requestJson('ccb', `${CCB_TRAN_URL}?${q.toString()}`, { headers, timeoutMs: 15000 });
      if (String(ready.result || '').trim().toLowerCase() !== 'y') return new Map();
      const txt = await http.request('ccb', txtUrl, { headers, timeoutMs: 18000 });
      try { return parseCcbHistoryTxt(txt.text, ctrl); } catch { return new Map(); }
    } catch (e) {
      if (e && (e.subrequestBudget || e.circuit)) throw e;
      return new Map(); // 某一组子指标未开放或暂不可达时降级跳过，不影响其他组净值曲线
    }
  };

  let w01 = new Map(); let w15 = new Map(); let w09 = new Map();
  if (subType === '07') {
    w01 = await fetchCtrlMap('01');
    w15 = await fetchCtrlMap('15');
  } else {
    w09 = await fetchCtrlMap('09');
  }
  const hist = buildCcbHistorySeries(w01, w15, w09, subType);
  const uk = hist.uk;
  if (hist.points.length) {
    const last = pickEffectiveLast(hist.points, hist.points[hist.points.length - 1], nowMs);
    const metrics = computeSeriesReturns(hist.points, uk, bjParts(nowMs).dateStr);
    const ex = mergeExArray(null, {
      ret1m: metrics.ret1m, ret3m: metrics.ret3m, ret1y: metrics.ret1y, ret7d: metrics.ret7d,
    });
    if (quoteOnly) {
      if (last.date) {
        const pt = uk === 'income'
          ? (last.wanshou !== null && last.wanshou !== undefined ? { date: last.date, wanshou: last.wanshou, yield7d_pct: last.yield7d_pct ?? metrics.calcY7Compound ?? null } : null)
          : (last.unit_nav > 0 ? { date: last.date, unit_nav: last.unit_nav } : null);
        if (pt) await appendPointsToExistingCurves(db, [{ providerKey: `ccb:${code}`, point: pt }], nowMs);
      }
    } else {
      await mergeAndSaveCurves(db, [{ providerKey: `ccb:${code}`, type: uk, points: hist.points }], nowMs);
    }
    if (last.date) {
      // 静态历史文件更新滞后于 NLC165 时不倒退截面归属日与最新报价，仅补充 ex 区间收益
      const fresherFound = foundItem && foundItem.nd && foundItem.nd > last.date;
      const useNd = fresherFound ? foundItem.nd : last.date;
      const useNav = uk === 'income' ? null : (fresherFound ? (foundItem.nav ?? last.unit_nav) : last.unit_nav);
      const useW = uk === 'income' ? (fresherFound ? (foundItem.w ?? last.wanshou) : last.wanshou) : null;
      const useY7 = uk === 'income' ? (fresherFound ? (foundItem.y7 ?? last.yield7d_pct ?? metrics.calcY7Compound ?? null) : (last.yield7d_pct ?? metrics.calcY7Compound ?? null)) : null;
      await upsertCrossSection(db, [{
        key: `ccb:${code}`, code, name: payload.name || (foundItem && foundItem.name) || code, uk,
        mgr: (foundItem && foundItem.mgr) || '',
        nd: useNd, nav: useNav,
        w: useW,
        y7: useY7,
        rk: (foundItem && foundItem.rk) || '',
        st: 'unknown', ex,
      }], 'ccb', nowMs, { mergeExisting: true });
    }
    await markSynResolved(db, payload.synReq, nowMs);
    return { code, uk, points: quoteOnly ? (last.date ? 1 : 0) : hist.points.length };
  }
  return { code, uk, points: hist.points.length };
}

async function handleCcbQuoteBatch(payload, ctx) {
  const rawCodes = Array.isArray(payload.codes) ? payload.codes : (payload.code ? [payload.code] : []);
  const codes = rawCodes.map((c) => String(c || '').trim()).filter(Boolean).slice(0, 4);
  let updated = 0;
  let skipped = 0;
  for (const code of codes) {
    try {
      const r = await handleCcbCurve({ code, quoteOnly: true }, ctx);
      if (r && r.points > 0) updated++;
      else skipped++;
    } catch (e) {
      if (e && (e.subrequestBudget || e.circuit)) throw e;
      skipped++;
    }
  }
  return { count: codes.length, updated, skipped };
}

async function fetchCmbFinprodList(http, status, page, nowMs) {
  const body = {
    keyWords: '', type: 'PN', isOwn: 'A', isPublic: 'Z', status: String(status), pageNO: page, pageSize: 50,
    crossFinance: 'Z', riskLevel: '', obligate: '',
  };
  return http.requestJson('cmb', 'https://finprod.paas.cmbchina.com/api/prod/queryProdList', {
    method: 'POST', jsonBody: body, headers: finprodHeaders(nowMs), timeoutMs: 15000,
  });
}

async function handleCmbListPage(payload, ctx) {
  const { db, http, nowMs } = ctx;
  const status = String(payload.status === undefined ? '1' : payload.status);
  const pages = Array.isArray(payload.pages) && payload.pages.length ? payload.pages.slice(0, 4) : [Math.max(1, Number(payload.page || 1))];
  let totalCount = 0; let totalSize = 0;
  for (const p of pages) {
    const raw = await fetchCmbFinprodList(http, status, Number(p), nowMs);
    const parsed = parseCmbFinprodPage(raw);
    totalSize = parsed.totalSize || totalSize;
    totalCount += parsed.items.length;
    await upsertCrossSection(db, parsed.items, 'cmb', nowMs, { mergeExisting: true });
    const pts = parsed.items.filter((it) => it.point).map((it) => ({ providerKey: it.key, point: it.point }));
    await appendPointsToExistingCurves(db, pts, nowMs);
  }
  return { status, pages, count: totalCount, totalSize };
}

async function handleCmbCurve(payload, ctx) {
  const { db, http, nowMs } = ctx;
  const code = String(payload.code || '').trim();
  let item = payload.itemHint || null;
  if (!item || String(item.code).toUpperCase() !== code.toUpperCase()) {
    const body = { keyWord: code, prdCode: '', comCod: '', typeCode: '', mainType: '02', pageSize: 20, pageIndex: 1 };
    try {
      const raw = await http.requestJson('cmb', 'https://cfweb.paas.cmbchina.com/api/ProductInfo/getProductByFilterByPage', {
        method: 'POST', jsonBody: body, headers: cfwebHeaders(nowMs), timeoutMs: 15000,
      });
      const found = parseCmbFilterItems(raw).find((x) => x.code.toUpperCase() === code.toUpperCase());
      if (found) item = found;
    } catch (e) {
      if (e && e.circuit) throw e;
    }
  }

  let parsed = null;
  if (item && (item.isSa || item.saaCode)) {
    const pageCount = payload.full === false ? 1 : 3;
    const allRows = [];
    for (let p = 1; p <= pageCount; p++) {
      const raw = await http.requestJson('cmb', 'https://cfweb.paas.cmbchina.com/api/ProductValue/getSAValueByPage', {
        method: 'POST',
        jsonBody: { saaCod: item.saaCode || '', funCod: item.funCode || code, pageIndex: p, pageSize: 20 },
        headers: cfwebHeaders(nowMs), timeoutMs: 15000,
      });
      const rows = raw && raw.body && Array.isArray(raw.body.data) ? raw.body.data : (raw && Array.isArray(raw.body) ? raw.body : []);
      allRows.push(...rows);
      if (!rows.length) break;
    }
    parsed = parseCmbSaValue({ body: { data: allRows } }, item ? item.style : '');
  } else {
    const pageReqs = item ? [1] : [1];
    const allRows = [];
    let totalPage = 1;
    for (const pn of pageReqs) {
      const raw = await http.requestJson('cmb', 'https://cfweb.paas.cmbchina.com/api/ProductValue/getProductValueByPage', {
        method: 'POST',
        jsonBody: { prdCode: (item && item.code) || code, typeCode: (item && item.typeCode) || '', pageIndex: pn, pageSize: 20 },
        headers: cfwebHeaders(nowMs), timeoutMs: 15000,
      });
      totalPage = Number(raw && raw.body && raw.body.totalPage || 1) || 1;
      const rows = raw && raw.body && Array.isArray(raw.body.data) ? raw.body.data : [];
      allRows.push(...rows);
    }
    if (item && totalPage > 1) {
      const rawLast = await http.requestJson('cmb', 'https://cfweb.paas.cmbchina.com/api/ProductValue/getProductValueByPage', {
        method: 'POST',
        jsonBody: { prdCode: item.code, typeCode: item.typeCode || '', pageIndex: totalPage, pageSize: 20 },
        headers: cfwebHeaders(nowMs), timeoutMs: 15000,
      });
      const rows = rawLast && rawLast.body && Array.isArray(rawLast.body.data) ? rawLast.body.data : [];
      allRows.push(...rows);
    }
    parsed = parseCmbNonSaValue({ body: { data: allRows } });
  }

  if (!parsed.points.length) throw new Error(`cmb curve empty for ${code}`);
  await mergeAndSaveCurves(db, [{ providerKey: `cmb:${code}`, type: parsed.uk, points: parsed.points }], nowMs);
  const last = pickEffectiveLast(parsed.points, parsed.points[parsed.points.length - 1], nowMs);
  await upsertCrossSection(db, [{
    key: `cmb:${code}`, code, name: (item && item.name) || code, mgr: (item && item.mgr) || '',
    uk: parsed.uk, nd: last.date,
    nav: parsed.uk === 'income' ? null : last.unit_nav,
    w: parsed.uk === 'income' ? last.wanshou : null,
    y7: parsed.uk === 'income' ? last.yield7d_pct : null,
    rk: (item && item.rk) || '', st: (item && item.st) || 'unknown',
    ex: item && item.regCode ? [item.regCode, item.term || null, null, null, null, null, null] : null,
  }], 'cmb', nowMs, { mergeExisting: true });
  await markSynResolved(db, payload.synReq, nowMs);
  return { code, uk: parsed.uk, points: parsed.points.length };
}

async function handleBocwmCurve(payload, ctx) {
  const { db, http, nowMs } = ctx;
  const code = String(payload.code || '').trim();
  const pageCount = Math.max(1, Math.min(5, Number(payload.pages || 2)));
  const points = [];
  const seen = new Set();
  let lastParsed = null;
  for (let p = 1; p <= pageCount; p++) {
    const url = `${BOCWM_NAV_URL}?productCode=${encodeURIComponent(code)}&pageNo=${p}`;
    const raw = await http.requestJson('bocwm', url, {
      timeoutMs: 15000, headers: { Referer: `${BOCWM_BASE}/html/1/198/201/index.html` },
    });
    const parsed = parseBocwmNavApi(raw);
    lastParsed = parsed;
    for (const pt of parsed.points) {
      if (!seen.has(pt.date)) { seen.add(pt.date); points.push(pt); }
    }
    if (!parsed.points.length) break;
  }
  if (!points.length) throw new Error(`bocwm curve empty for ${code}`);
  points.sort((a, b) => (a.date < b.date ? -1 : 1));
  const uk = lastParsed.uk;
  await mergeAndSaveCurves(db, [{ providerKey: `bocwm:${code}`, type: uk, points }], nowMs);
  const last = pickEffectiveLast(points, points[points.length - 1], nowMs);
  await upsertCrossSection(db, [{
    key: `bocwm:${code}`, code, name: payload.name || code, mgr: '中银理财', uk, nd: last.date,
    nav: uk === 'income' ? null : last.unit_nav,
    w: uk === 'income' ? last.wanshou : null,
    y7: uk === 'income' ? last.yield7d_pct : null,
    st: 'unknown',
    ex: lastParsed.regCode ? [lastParsed.regCode, null, null, null, null, null, null] : null,
  }], 'bocwm', nowMs, { mergeExisting: true });
  await markSynResolved(db, payload.synReq, nowMs);
  return { code, uk, points: points.length };
}

async function handleBocwmCatalogStart(payload, ctx) {
  const { db, http, nowMs } = ctx;
  const r = await http.request('bocwm', BOCWM_CATALOG_URL, {
    timeoutMs: 25000, headers: { Referer: `${BOCWM_BASE}/` },
  });
  const text = r.text || '';
  const sliceCount = Math.max(1, Math.ceil(text.length / SLICE_LEN));
  const entries = [];
  for (let i = 0; i < sliceCount; i++) {
    const end = i === sliceCount - 1 ? text.length : Math.min(text.length, (i + 1) * SLICE_LEN + SLICE_OVERLAP);
    entries.push([`boccat:slice:${i}`, text.slice(i * SLICE_LEN, end)]);
  }
  for (let off = 0; off < entries.length; off += 40) await kvSetBatch(db, entries.slice(off, off + 40));
  await kvSetJson(db, 'boccat:meta', { totalLen: text.length, sliceLen: SLICE_LEN, sliceCount, at: nowMs });
  await enqueueJobs(db, [simpleJob('internal', 'bocwm_catalog_chunk', 'pos_0', { pos: 0 }, 45, nowMs)], nowMs);
  return { totalLen: text.length, sliceCount };
}

async function handleBocwmCatalogChunk(payload, ctx) {
  const { db, nowMs } = ctx;
  const meta = await kvGetJson(db, 'boccat:meta', null);
  if (!meta) return { waitingCatalog: true };
  const pos = Math.max(0, Number(payload.pos || 0));
  if (pos >= meta.totalLen) return { done: true };
  const sliceIdx = Math.floor(pos / meta.sliceLen);
  const sliceText = await kvGet(db, `boccat:slice:${sliceIdx}`) || '';
  const localPos = pos - sliceIdx * meta.sliceLen;
  const parsed = parseBocwmCatalogChunk(sliceText, localPos, CHUNK_MAX);
  const absNextPos = sliceIdx * meta.sliceLen + parsed.nextPos;
  const done = absNextPos >= meta.totalLen;
  if (parsed.items.length) {
    await upsertCrossSection(db, parsed.items.map((it) => ({
      key: `bocwm:${it.code}`, code: it.code, name: it.name, mgr: it.mgr, uk: 'nav',
      nd: '', nav: null, w: null, y7: null, st: 'unknown',
    })), 'bocwm', nowMs, { mergeExisting: true });
  }
  if (!done && absNextPos > pos) {
    await enqueueJobs(db, [simpleJob('internal', 'bocwm_catalog_chunk', `pos_${absNextPos}`, { pos: absNextPos }, 45, nowMs)], nowMs);
  }
  return { parsed: parsed.items.length, pos: absNextPos, done };
}

async function handleTencentQuote(payload, ctx) {
  const { db, http, nowMs } = ctx;
  const secids = Array.isArray(payload.secidList) && payload.secidList.length
    ? payload.secidList.slice(0, 50)
    : ETF_SEEDS.map((e) => e.secid);
  const url = `https://qt.gtimg.cn/q=${secids.join(',')}`;
  const r = await http.request('tencent', url, {
    timeoutMs: 12000, headers: { Referer: 'https://gu.qq.com/' }, encoding: 'gbk',
  });
  const rows = parseTencentQuoteText(r.text);
  if (!rows.length) throw new Error('tencent quote empty');
  await upsertCrossSection(db, rows.map((q) => ({
    key: q.key, code: q.code, name: q.name, mgr: '', uk: 'market', nd: q.nd, nav: q.nav, w: null, y7: null, st: 'open',
  })), 'etfs', nowMs, { mergeExisting: true });
  const pts = rows.filter((q) => q.nd).map((q) => ({ providerKey: q.key, point: { date: q.nd, unit_nav: q.nav, change_pct: q.changePct } }));
  await appendPointsToExistingCurves(db, pts, nowMs);
  return { count: rows.length };
}

async function handleTencentKline(payload, ctx) {
  const { db, http, nowMs } = ctx;
  const secids = (Array.isArray(payload.secids) && payload.secids.length ? payload.secids : ['sh510300']).slice(0, 4);
  let totalPoints = 0;
  for (const secid of secids) {
    const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${encodeURIComponent(secid)},day,,,120,qfq`;
    const raw = await http.requestJson('tencent', url, {
      timeoutMs: 15000, headers: { Referer: 'https://gu.qq.com/' },
    });
    const pts = parseTencentKline(raw, secid);
    if (pts.length) {
      await mergeAndSaveCurves(db, [{ providerKey: `tencent:${secid}`, type: 'market', points: pts }], nowMs);
      totalPoints += pts.length;
      const last = pickEffectiveLast(pts, pts[pts.length - 1], nowMs);
      if (last.date) {
        await upsertCrossSection(db, [{
          key: `tencent:${secid}`, code: secid.slice(2), name: secid, uk: 'market', nd: last.date, nav: last.unit_nav, st: 'open',
        }], 'etfs', nowMs, { mergeExisting: true });
      }
    }
  }
  if (payload.synReq) {
    await db.prepare('UPDATE syn_code_requests SET resolved_at = ? WHERE code = ? AND provider_hint = ?')
      .bind(new Date(nowMs).toISOString(), String(payload.synReq.code), String(payload.synReq.provider_hint || '')).run().catch(() => null);
  }
  return { secids, points: totalPoints };
}

const HANDLERS = {
  icbc_quote: handleIcbcNav,
  fund_val_batch: handleFundValBatch,
  fund_curve: handleFundCurve,
  rank_hb_page: handleRankHbPage,
  fund_catalog_start: handleFundCatalogStart,
  fund_catalog_chunk: handleFundCatalogChunk,
  icbc_list_page: handleIcbcListPage,
  icbc_nav: handleIcbcNav,
  ccb_list_page: handleCcbListPage,
  ccb_nlcq11_page: handleCcbNlcq11Page,
  ccb_quote_batch: handleCcbQuoteBatch,
  ccb_curve: handleCcbCurve,
  cmb_list_page: handleCmbListPage,
  cmb_curve: handleCmbCurve,
  bocwm_curve: handleBocwmCurve,
  bocwm_catalog_start: handleBocwmCatalogStart,
  bocwm_catalog_chunk: handleBocwmCatalogChunk,
  tencent_quote: handleTencentQuote,
  tencent_kline: handleTencentKline,
  export_cs_group: async (p, ctx) => runExportCsGroup(ctx.db, p, ctx.nowMs, (jobs) => enqueueJobs(ctx.db, jobs, ctx.nowMs)),
  export_curves_batch: async (p, ctx) => runExportCurvesBatch(ctx.db, p, ctx.nowMs, (jobs) => enqueueJobs(ctx.db, jobs, ctx.nowMs)),
  rebuild_search: async (p, ctx) => runRebuildSearch(ctx.db, p, ctx.nowMs, (jobs) => enqueueJobs(ctx.db, jobs, ctx.nowMs)),
  publish_manifest: async (p, ctx) => runPublishManifest(ctx.db, ctx.nowMs),
  export_start: async (p, ctx) => {
    // 防重入：若已有导出链任务在 col_jobs 中且 export_state 未满 2 小时，不重置进行中的 export_state（除非 force=true）
    const st = await kvGetJson(ctx.db, 'export_state', null);
    const startedMs = st ? Number(st.started_at_ms || Date.parse(st.started_at) || 0) : 0;
    if (!p.force && st && startedMs && (ctx.nowMs - startedMs) < 2 * 3600 * 1000) {
      const active = await ctx.db.prepare(
        "SELECT COUNT(*) AS c FROM col_jobs WHERE kind IN ('export_cs_group','export_curves_batch','rebuild_search','publish_manifest')",
      ).first();
      if (Number(active && active.c || 0) > 0) return { started: false, reason: 'already_running' };
    }
    await startExportPlan(ctx.db, ctx.nowMs, (jobs) => enqueueJobs(ctx.db, jobs, ctx.nowMs));
    return { started: true };
  },
  bootstrap_seed: async (p, ctx) => ({ queued: await enqueueBootstrap(ctx.db, ctx.nowMs) }),
};

export async function executeJobByKind(kind, payload, ctx) {
  const fn = HANDLERS[kind];
  if (!fn) throw new Error(`unknown job kind: ${kind}`);
  return fn(payload || {}, ctx);
}

export const EXPORT_JOB_KINDS = new Set(['export_cs_group', 'export_curves_batch', 'rebuild_search', 'publish_manifest', 'export_start']);
