import { bjParts } from './codec.js';
import { kvGetJson, kvSetBatch, enqueueJobs } from './store.js';
import { enqueueBootstrap, processSynCodeRequests } from './jobs.js';
import { SEED_FUNDS, SEED_ICBC, SEED_CCB, SEED_BOCWM } from './seeds.js';
import { ETF_SEEDS } from '../parsers/tencent.js';

function simpleJob(domain, kind, idTag, payload, priority, nextRunAt = undefined) {
  const j = { id: `${domain}:${kind}:${idTag}`, domain, kind, payload, priority };
  if (nextRunAt !== undefined) j.nextRunAt = nextRunAt;
  return j;
}

function chunkArray(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// Scheduler top-up executed on each Cron tick. Uses KV interval gates so idle ticks cost ~2 light SQL reads.
export async function ensurePeriodicJobs(db, nowMs, env = null) {
  const disableCurveBackfill = Boolean(env && env.DISABLE_CURVE_BACKFILL === '1');
  const boot = await kvGetJson(db, 'bootstrap_done', null);
  let bootstrapQueued = 0;
  if (!boot) {
    bootstrapQueued = await enqueueBootstrap(db, nowMs);
  }

  // Subscription table poll (up to 8 rows; 1 cheap indexed query).
  const syn = await processSynCodeRequests(db, nowMs, 8);

  const schedRes = await db.prepare(`SELECT k, v FROM col_kv WHERE k LIKE 'sched:%'`).all();
  const schedMap = new Map();
  for (const r of schedRes.results || []) schedMap.set(r.k, Number(r.v || 0));

  const bj = bjParts(nowMs);
  const m = bj.minutes;
  const isEveningPeak = m >= 17 * 60 + 30; // 17:30-23:59 Beijing
  const isMorningPeak = m >= 8 * 60 && m < 11 * 60 + 30; // 08:00-11:30 Beijing
  const isHighFreq = isEveningPeak || isMorningPeak;
  const isIdleWindow = m >= 30 && m < 7 * 60 + 30; // 00:30-07:30 Beijing
  // 银行净值/万份收益每天只披露一次：仅在披露高峰窗口保持高频，其余时段降到小时级，
  // 避免对未变化数据反复写入耗尽账户级 D1 日写配额。
  const bankQuoteInterval = isHighFreq ? 20 * 60 * 1000 : 60 * 60 * 1000;
  const fundValInterval = isHighFreq ? 20 * 60 * 1000 : 60 * 60 * 1000;

  const kvWrites = [];
  const newJobs = [];
  const gate = (key, intervalMs) => {
    const last = schedMap.get(`sched:${key}`) || 0;
    if (nowMs - last >= intervalMs) {
      schedMap.set(`sched:${key}`, nowMs);
      kvWrites.push([`sched:${key}`, String(nowMs)]);
      return true;
    }
    return false;
  };

  // 1. Fund cross-section batch: every ~20 min. High-freq windows prioritize active/user pool; idle also catalog chunks.
  if (gate('fund_val', fundValInterval)) {
    const userFunds = await kvGetJson(db, 'user_codes:fund', []);
    const activeCodes = Array.from(new Set([...SEED_FUNDS, ...(Array.isArray(userFunds) ? userFunds : [])])).filter((c) => /^\d{6}$/.test(c));
    for (const chunk of chunkArray(activeCodes, 200)) {
      newJobs.push(simpleJob('fund_em', 'fund_val_batch', `active_${nowMs}_${chunk[0]}`, { codes: chunk, appendCurves: true }, 18, nowMs));
    }
    // Keyset cursor over funds cross_section (2000-friendly LIMIT, no OFFSET).
    const cursorRow = await db.prepare('SELECT v FROM col_kv WHERE k = ?').bind('cursor:fund_val_catalog').first();
    const lastKey = (cursorRow && cursorRow.v) || '';
    const limitCodes = isHighFreq ? 250 : 350; // 控制账户级 D1 每日写行数，给多端同步留足余量
    const catRes = await db.prepare(
      'SELECT provider_key, code FROM col_cross_section WHERE group_name = ? AND provider_key > ? ORDER BY provider_key ASC LIMIT ?',
    ).bind('funds', lastKey, limitCodes).all();
    const catRows = catRes.results || [];
    const fundCodes = catRows.map((r) => String(r.code || r.provider_key.slice(5))).filter((c) => /^\d{6}$/.test(c));
    for (const chunk of chunkArray(fundCodes, 200)) {
      newJobs.push(simpleJob('fund_em', 'fund_val_batch', `cat_${nowMs}_${chunk[0]}`, { codes: chunk, appendCurves: false }, isHighFreq ? 35 : 45, nowMs));
    }
    const nextCursor = catRows.length === limitCodes ? catRows[catRows.length - 1].provider_key : '';
    kvWrites.push(['cursor:fund_val_catalog', nextCursor]);

    // Money fund official 7d/wanshou rank pages (pn=100, 8~10 pages cyclic cursor).
    const piRow = await db.prepare('SELECT v FROM col_kv WHERE k = ?').bind('cursor:rank_hb_pi').first();
    let pi = Number(piRow && piRow.v || 1) || 1;
    const meta = await kvGetJson(db, 'rank_hb_meta', null);
    const maxPi = Math.max(10, Math.min(20, meta && meta.total ? Math.ceil(meta.total / 100) : 10));
    for (let i = 0; i < 2; i++) {
      const page = ((pi - 1 + i) % maxPi) + 1;
      newJobs.push(simpleJob('fund_em_web', 'rank_hb_page', `p${page}`, { page }, isHighFreq ? 25 : 40, nowMs));
    }
    pi = ((pi - 1 + 2) % maxPi) + 1;
    kvWrites.push(['cursor:rank_hb_pi', String(pi)]);
  }

  // 2. CCB NLC165 cross-section pages: every ~40 min, 4 small jobs x 3 pages (REC_IN_PAGE=20) -> >=400 pages/day full coverage.
  if (gate('ccb_list', isHighFreq ? 20 * 60 * 1000 : 90 * 60 * 1000)) {
    const tpRow = await db.prepare('SELECT v FROM col_kv WHERE k = ?').bind('ccb_total_page').first();
    const totalPages = Math.max(1, Math.min(500, Number(tpRow && tpRow.v || 410) || 410));
    const cRow = await db.prepare('SELECT v FROM col_kv WHERE k = ?').bind('cursor:ccb_list_page').first();
    let cur = Number(cRow && cRow.v || 1) || 1;
    for (let g = 0; g < 4; g++) {
      const pages = [];
      for (let k = 0; k < 3; k++) {
        pages.push(cur);
        cur = cur % totalPages + 1;
      }
      for (const p of pages) {
        // individual page job ids dedup overlapping enqueues cleanly
        newJobs.push(simpleJob('ccb', 'ccb_list_page', `page_${p}`, { pages: [p] }, isHighFreq ? 25 : 40));
      }
      void g;
    }
    kvWrites.push(['cursor:ccb_list_page', String(cur)]);
  }
  // 2.1 CCB NLCQ11 官方在售货架（风险等级/期限/起购/新上架）与用户持仓曲线：每 2 小时扫 8 页（96 页/天覆盖全 5 档）
  if (gate('ccb_nlcq11', 2 * 3600 * 1000)) {
    const userCcb = await kvGetJson(db, 'user_codes:ccb', []);
    const priorityCcb = Array.from(new Set([...SEED_CCB, ...(Array.isArray(userCcb) ? userCcb : [])])).filter(Boolean).slice(0, 40);
    for (const code of priorityCcb) {
      newJobs.push(simpleJob('ccb', 'ccb_curve', `pri_${code}`, { code, full: true }, 18, nowMs));
    }
    const tabs = ['0', '1', '2', '3', '4'];
    const defaultTp = { '0': 15, '1': 15, '2': 30, '3': 15, '4': 25 };
    const savedTp = await kvGetJson(db, 'ccb_nlcq11_tp', null);
    const tpMap = Object.assign({}, defaultTp, savedTp && typeof savedTp === 'object' ? savedTp : {});
    const curState = await kvGetJson(db, 'cursor:ccb_nlcq11', { selIdx: 0, page: 1 });
    let selIdx = Math.max(0, Math.min(tabs.length - 1, Number(curState && curState.selIdx) || 0));
    let page = Math.max(1, Number(curState && curState.page) || 1);
    for (let k = 0; k < 8; k++) {
      const sel = tabs[selIdx];
      const maxP = Math.max(1, Math.min(200, Number(tpMap[sel] || defaultTp[sel]) || 1));
      if (page > maxP) {
        selIdx = (selIdx + 1) % tabs.length;
        page = 1;
      }
      const curSel = tabs[selIdx];
      newJobs.push(simpleJob('ccb', 'ccb_nlcq11_page', `s${curSel}_p${page}`, { selStCd: curSel, page }, 36));
      const curMaxP = Math.max(1, Math.min(200, Number(tpMap[curSel] || defaultTp[curSel]) || 1));
      if (page >= curMaxP) {
        selIdx = (selIdx + 1) % tabs.length;
        page = 1;
      } else {
        page++;
      }
    }
    kvWrites.push(['cursor:ccb_nlcq11', JSON.stringify({ selIdx, page })]);
  }
  // 2.2 CCB 在售产品多区间折算年化轮转刷新：每 15 分钟 30 只（每批 3 只），约 22 小时滚完 2,599 只在售池
  if (gate('ccb_quote_refresh', bankQuoteInterval)) {
    const cRow = await db.prepare('SELECT v FROM col_kv WHERE k = ?').bind('cursor:ccb_quote_refresh').first();
    const lastKey = (cRow && cRow.v) || '';
    const q = lastKey
      ? await db.prepare("SELECT provider_key FROM col_cross_section WHERE group_name='ccb' AND json_extract(item_json,'$[10]')='open' AND provider_key > ? ORDER BY provider_key ASC LIMIT 30").bind(lastKey).all()
      : await db.prepare("SELECT provider_key FROM col_cross_section WHERE group_name='ccb' AND json_extract(item_json,'$[10]')='open' ORDER BY provider_key ASC LIMIT 30").all();
    let rows = (q && q.results) || [];
    if (!rows.length && lastKey) {
      const q2 = await db.prepare("SELECT provider_key FROM col_cross_section WHERE group_name='ccb' AND json_extract(item_json,'$[10]')='open' ORDER BY provider_key ASC LIMIT 30").all();
      rows = (q2 && q2.results) || [];
    }
    const codes = rows.map((r) => String(r.provider_key || '')).map((pk) => pk.slice(pk.indexOf(':') + 1)).filter(Boolean);
    for (const chunk of chunkArray(codes, 3)) {
      newJobs.push(simpleJob('ccb', 'ccb_quote_batch', `rot_${chunk[0]}`, { codes: chunk }, 32, nowMs));
    }
    if (rows.length) kvWrites.push(['cursor:ccb_quote_refresh', rows[rows.length - 1].provider_key]);
  }

  // 2.2.1 建行在售全量历史曲线回填轮转（建行为主）：每 10 分钟 40 只，静态 txt 直连约 1.3 请求/只，
  // 泵预算截断时顺延不记失败；完成后每天一轮回转即增量维护。约 2~3 小时覆盖全部在售品。
  if (!disableCurveBackfill && gate('ccb_curve_backfill', 10 * 60 * 1000)) {
    const rows = await rotatingOpenKeys(db, 'ccb', 'cursor:ccb_curve_backfill', 40, kvWrites);
    for (const pk of rows) {
      const code = pk.slice(pk.indexOf(':') + 1);
      if (code) newJobs.push(simpleJob('ccb', 'ccb_curve', `bf_${code}`, { code, full: true }, 33, nowMs));
    }
  }

  // 3. CMB finprod cross-section: open status='1' every 60 min; full status='0' cursor in low-peak hours.
  if (gate('cmb_open', isHighFreq ? 30 * 60 * 1000 : 120 * 60 * 1000)) {
    const cRow = await db.prepare('SELECT v FROM col_kv WHERE k = ?').bind('cursor:cmb_open_page').first();
    let cur = Number(cRow && cRow.v || 1) || 1;
    const totalPages = 52;
    for (let k = 0; k < 8; k++) {
      const p = cur;
      cur = cur % totalPages + 1;
      newJobs.push(simpleJob('cmb', 'cmb_list_page', `s1_p${p}`, { status: '1', pages: [p] }, isHighFreq ? 25 : 40));
    }
    kvWrites.push(['cursor:cmb_open_page', String(cur)]);
  }
  if (isIdleWindow && gate('cmb_all', 40 * 60 * 1000)) {
    const cRow = await db.prepare('SELECT v FROM col_kv WHERE k = ?').bind('cursor:cmb_all_page').first();
    let cur = Number(cRow && cRow.v || 1) || 1;
    for (let k = 0; k < 12; k++) {
      const p = cur;
      cur = cur % 214 + 1;
      newJobs.push(simpleJob('cmb', 'cmb_list_page', `s0_p${p}`, { status: '0', pages: [p] }, 50));
    }
    kvWrites.push(['cursor:cmb_all_page', String(cur)]);
  }

  // 4. ICBC: retail catalog + priority/user holdings every 2h; idle-window curve-tail continuation (00:30-07:00).
  if (gate('icbc_cycle', 2 * 3600 * 1000)) {
    const userIcbc = await kvGetJson(db, 'user_codes:icbc', []);
    const priorityCodes = Array.from(new Set([...SEED_ICBC, ...(Array.isArray(userIcbc) ? userIcbc : [])])).slice(0, 40);
    for (const code of priorityCodes) {
      newJobs.push(simpleJob('icbc', 'icbc_nav', `pri_${code}`, { code, pageSize: 300 }, 18, nowMs));
    }
    const tpRow = await db.prepare('SELECT v FROM col_kv WHERE k = ?').bind('icbc_total_pages_retail').first();
    const totalPages = Math.max(1, Math.min(400, Number(tpRow && tpRow.v || 129) || 129));
    const cRow = await db.prepare('SELECT v FROM col_kv WHERE k = ?').bind('cursor:icbc_list_page').first();
    let cur = Number(cRow && cRow.v || 1) || 1;
    for (let k = 0; k < 8; k++) {
      const p = cur;
      cur = cur % totalPages + 1;
      newJobs.push(simpleJob('icbc', 'icbc_list_page', `retail_p${p}`, { page: p, saleTarget: '2,3,5,6,7', retailOnly: true, pageSize: 50 }, 35));
    }
    kvWrites.push(['cursor:icbc_list_page', String(cur)]);
  }
  // 4.1 工行在售产品最新净值/万份收益轮转刷新：每 15 分钟约 120 只，覆盖全部在售品
  if (gate('icbc_quote_refresh', bankQuoteInterval)) {
    const cRow = await db.prepare('SELECT v FROM col_kv WHERE k = ?').bind('cursor:icbc_quote_refresh').first();
    let lastKey = (cRow && cRow.v) || '';
    const q = lastKey
      ? await db.prepare("SELECT provider_key FROM col_cross_section WHERE group_name='icbc' AND json_extract(item_json,'$[10]')='open' AND provider_key > ? ORDER BY provider_key ASC LIMIT 120").bind(lastKey).all()
      : await db.prepare("SELECT provider_key FROM col_cross_section WHERE group_name='icbc' AND json_extract(item_json,'$[10]')='open' ORDER BY provider_key ASC LIMIT 120").all();
    let rows = (q && q.results) || [];
    if (!rows.length && lastKey) {
      const q2 = await db.prepare("SELECT provider_key FROM col_cross_section WHERE group_name='icbc' AND json_extract(item_json,'$[10]')='open' ORDER BY provider_key ASC LIMIT 120").all();
      rows = (q2 && q2.results) || [];
    }
    for (const row of rows) {
      const pk = String(row.provider_key || '');
      const code = pk.slice(pk.indexOf(':') + 1);
      if (code) newJobs.push(simpleJob('icbc', 'icbc_quote', `rot_${code}`, { code, quoteOnly: true, pageSize: 120 }, 30, nowMs));
    }
    if (rows.length) kvWrites.push(['cursor:icbc_quote_refresh', rows[rows.length - 1].provider_key]);
  }
  // 4.1.1 工行在售全量历史曲线回填轮转（建行之后的第二优先）：每 10 分钟 30 只，约 3~4 小时覆盖全部在售品
  if (!disableCurveBackfill && gate('icbc_curve_backfill', 10 * 60 * 1000)) {
    const rows = await rotatingOpenKeys(db, 'icbc', 'cursor:icbc_curve_backfill', 30, kvWrites);
    for (const pk of rows) {
      const code = pk.slice(pk.indexOf(':') + 1);
      if (code) newJobs.push(simpleJob('icbc', 'icbc_nav', `bf_${code}`, { code, pageSize: 300 }, 33, nowMs));
    }
  }
  if (m >= 30 && m < 7 * 60 && gate('icbc_tail', 20 * 60 * 1000)) {
    const cRow = await db.prepare('SELECT v FROM col_kv WHERE k = ?').bind('cursor:icbc_curve_tail').first();
    let lastKey = (cRow && cRow.v) || '';
    const r = await db.prepare(`SELECT provider_key FROM col_curves WHERE provider_key LIKE 'icbc:%' AND provider_key > ? ORDER BY provider_key ASC LIMIT 6`).bind(lastKey).all();
    let rows = r.results || [];
    if (!rows.length) {
      const r2 = await db.prepare(`SELECT provider_key FROM col_curves WHERE provider_key LIKE 'icbc:%' ORDER BY provider_key ASC LIMIT 6`).all();
      rows = r2.results || [];
    }
    for (const row of rows) {
      const code = row.provider_key.slice(5);
      newJobs.push(simpleJob('icbc', 'icbc_nav', `tail_${code}`, { code, pageSize: 300 }, 45));
    }
    kvWrites.push(['cursor:icbc_curve_tail', rows.length ? rows[rows.length - 1].provider_key : '']);
  }

  // 4.5 中银理财曲线/目录与腾讯 ETF 周期刷新（此前仅在 bootstrap 跑过一次会停更）
  if (gate('bocwm_curve', 6 * 3600 * 1000)) {
    const userBoc = await kvGetJson(db, 'user_codes:bocwm', []);
    const codes = Array.from(new Set([...(Array.isArray(userBoc) ? userBoc : []), ...SEED_BOCWM])).filter(Boolean).slice(0, 40);
    for (const code of codes) {
      newJobs.push(simpleJob('bocwm', 'bocwm_curve', `cyc_${code}`, { code, pages: 2 }, 45, nowMs));
    }
  }
  if (gate('bocwm_catalog', 24 * 3600 * 1000)) {
    newJobs.push(simpleJob('bocwm', 'bocwm_catalog_start', 'daily', {}, 50, nowMs));
  }
  if (gate('tencent_quote', 30 * 60 * 1000)) {
    newJobs.push(simpleJob('tencent', 'tencent_quote', 'cyc', {}, 30, nowMs));
    for (let i = 0; i < ETF_SEEDS.length; i += 4) {
      const ids = ETF_SEEDS.slice(i, i + 4).map((e) => e.secid).filter(Boolean);
      if (ids.length) newJobs.push(simpleJob('tencent', 'tencent_kline', `cyc_g${i}`, { secids: ids }, 35, nowMs));
    }
    const userT = await kvGetJson(db, 'user_codes:tencent', []);
    if (Array.isArray(userT) && userT.length) {
      for (let i = 0; i < Math.min(userT.length, 40); i += 4) {
        newJobs.push(simpleJob('tencent', 'tencent_kline', `cyc_u${i}`, { secids: userT.slice(i, i + 4) }, 38, nowMs));
      }
    }
  }

  // 5. Periodic shard export every 30 min when no export chain currently in flight.
  if (gate('export_shards', 30 * 60 * 1000)) {
    const exportState = await kvGetJson(db, 'export_state', null);
    // 超过 2 小时仍未收尾视为孤立导出（链中任务曾失败耗尽重试），允许重启恢复
    const startedMs = exportState ? Number(exportState.started_at_ms || Date.parse(exportState.started_at) || 0) : 0;
    const isStale = exportState && (!startedMs || (nowMs - startedMs) > 2 * 3600 * 1000);
    if (!exportState || isStale) {
      newJobs.push(simpleJob('internal', 'export_start', 'periodic', isStale ? { force: true } : {}, 40, nowMs + 5000));
    }
  }

  if (newJobs.length) await enqueueJobs(db, newJobs, nowMs);
  if (kvWrites.length) await kvSetBatch(db, kvWrites);
  return { bootstrapQueued, synQueued: syn.queued, enqueued: newJobs.length, isHighFreq, isIdleWindow };
}

// 在售池轮转游标：按 provider_key 顺序取 limit 只 open 产品，取到尾部自动回绕到开头。
async function rotatingOpenKeys(db, group, cursorKey, limit, kvWrites) {
  const cRow = await db.prepare('SELECT v FROM col_kv WHERE k = ?').bind(cursorKey).first();
  const lastKey = (cRow && cRow.v) || '';
  const baseSql = "SELECT provider_key FROM col_cross_section WHERE group_name = ? AND json_extract(item_json,'$[10]')='open'";
  const q = lastKey
    ? await db.prepare(baseSql + ' AND provider_key > ? ORDER BY provider_key ASC LIMIT ?').bind(group, lastKey, limit).all()
    : await db.prepare(baseSql + ' ORDER BY provider_key ASC LIMIT ?').bind(group, limit).all();
  let rows = (q && q.results) || [];
  if (!rows.length && lastKey) {
    const q2 = await db.prepare(baseSql + ' ORDER BY provider_key ASC LIMIT ?').bind(group, limit).all();
    rows = q2.results || [];
  }
  const keys = rows.map((r) => String(r.provider_key || '')).filter(Boolean);
  if (keys.length && kvWrites) kvWrites.push([cursorKey, keys[keys.length - 1]]);
  return keys;
}
