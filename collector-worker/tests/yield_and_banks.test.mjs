import test from 'node:test';
import assert from 'node:assert/strict';
import { computeSeriesReturns, mergeExArray } from '../src/lib/yieldCalc.js';
import { ICBC_CONSIGNMENT_ORGS, isIcbcRetailItem } from '../src/parsers/icbc.js';
import { parseCcbNlcq11Payload } from '../src/parsers/ccb.js';
import { executeJobByKind } from '../src/lib/jobs.js';
import { createD1Shim } from './helpers/d1Shim.mjs';
import { dayNum, isoFromDayNum } from '../src/lib/codec.js';

const AS_OF = '2026-12-31';
const NOW_MS = Date.parse('2026-12-31T04:00:00Z'); // 12:00 Beijing on 2026-12-31
const round2 = (v) => {
  const r = Math.round(v * 100) / 100;
  return r === 0 ? 0 : r;
};

function isoOffset(endIso, offsetDays) {
  return isoFromDayNum(dayNum(endIso) + offsetDays);
}

function makeNavPoints(asOf, specs) {
  return specs.map(([off, nav]) => ({ date: isoOffset(asOf, off), unit_nav: nav }));
}

test('computeSeriesReturns: nav compound annualization picks exact in-window spans & ignores tiny spans', () => {
  const pts = makeNavPoints(AS_OF, [
    [-365, 1.0],
    [-300, 1.02],
    [-90, 1.02],
    [-30, 1.05],
    [-7, 1.09],
    [-2, 1.099], // span 2 is outside ret7d 5~14d window
    [0, 1.1],
  ]);
  const r = computeSeriesReturns(pts, 'nav', AS_OF);
  assert.equal(r.ret7d, round2(((1.1 / 1.09) ** (365 / 7) - 1) * 100));
  assert.equal(r.ret1m, round2(((1.1 / 1.05) ** (365 / 30) - 1) * 100));
  assert.equal(r.ret3m, round2(((1.1 / 1.02) ** (365 / 90) - 1) * 100));
  assert.equal(r.ret1y, 10); // exact 365-day span chosen over 300-day span -> (1.1/1.0 - 1)*100 = 10%
  assert.equal(r.drawdown60d, 0);
  assert.equal(r.calcY7Compound, null);
});

test('computeSeriesReturns: filters future holiday pre-disclosed points by asOfDate (defaults to last point date when omitted)', () => {
  const base = makeNavPoints(AS_OF, [
    [-365, 1.0], [-90, 1.02], [-30, 1.05], [-7, 1.09], [0, 1.1],
  ]);
  const withFuture = base.concat([{ date: isoOffset(AS_OF, 4), unit_nav: 0.5 }]);
  const clean = computeSeriesReturns(base, 'nav', AS_OF);
  const guarded = computeSeriesReturns(withFuture, 'nav', AS_OF);
  assert.deepEqual(guarded, clean);

  const unguarded = computeSeriesReturns(withFuture, 'nav', undefined);
  // Without asOfDate, last date of points is used -> future crash point becomes anchor
  assert.ok(unguarded.drawdown60d < 0);
  assert.equal(unguarded.drawdown60d, -54.55); // (0.5 / 1.1 - 1) * 100 = -54.5454...
});

test('computeSeriesReturns: rejects >300% dirty annualized outliers, leaves short-history ret1y null, computes max drawdown <=0', () => {
  const spike = makeNavPoints(AS_OF, [
    [-30, 0.5], [-14, 0.5], [-7, 0.5], [0, 1.0], // 100% jump in 7d -> annualized >> 300%
  ]);
  const rSpike = computeSeriesReturns(spike, 'nav', AS_OF);
  assert.equal(rSpike.ret7d, null);
  assert.equal(rSpike.ret1y, null); // span far below 240d -> null, never faked

  const ddPts = makeNavPoints(AS_OF, [
    [-100, 1.0], [-50, 1.2], [-20, 0.9], [0, 1.1],
  ]);
  const rDd = computeSeriesReturns(ddPts, 'nav', AS_OF);
  assert.equal(rDd.drawdown60d, -25); // (0.9 / 1.2 - 1) * 100 = -25
  assert.ok(rDd.drawdown60d <= 0);

  assert.deepEqual(computeSeriesReturns([], 'nav', AS_OF), {
    ret7d: null, ret1m: null, ret3m: null, ret1y: null, drawdown60d: null, calcY7Compound: null,
  });
});

test('computeSeriesReturns: income y7 compound backfill from wanshou and 7/30/90d windows', () => {
  const pts = [];
  for (let off = -39; off <= 0; off++) {
    pts.push({ date: isoOffset(AS_OF, off), wanshou: 0.4, yield7d_pct: null });
  }
  const r = computeSeriesReturns(pts, 'income', AS_OF);
  const expectedY7 = (Math.pow(1 + 0.4 / 10000, 365) - 1) * 100;
  assert.ok(r.calcY7Compound !== null);
  assert.ok(Math.abs(r.calcY7Compound - expectedY7) < 0.001);
  assert.ok(r.ret7d !== null && r.ret1m !== null && r.ret3m !== null);
  assert.equal(r.ret7d, r.ret1m); // constant daily wanshou -> identical daily-rate annualized

  // Official y7 present -> do not override with self-calc
  const officialPts = pts.slice();
  officialPts[officialPts.length - 1] = { date: AS_OF, wanshou: 0.4, yield7d_pct: 1.55 };
  assert.equal(computeSeriesReturns(officialPts, 'income', AS_OF).calcY7Compound, null);

  // Fewer than 5 wanshou points -> null
  const few = pts.slice(-4);
  assert.equal(computeSeriesReturns(few, 'income', AS_OF).calcY7Compound, null);
  assert.equal(computeSeriesReturns(few, 'income', AS_OF).ret7d, null);
});

test('mergeExArray: 7-slot safe merge keeps old non-empty and overwrites with new non-empty (including 0)', () => {
  const out = mergeExArray(['REG1', '180天', 1000, 1.2, 2.0, 3.0, 4.0], [null, '', undefined, 2.5, NaN, null, 0]);
  assert.deepEqual(out, ['REG1', '180天', 1000, 2.5, 2.0, 3.0, 0]);
  assert.equal(out.length, 7);

  const objMerged = mergeExArray(['R0', '7天', 100], { ret1m: 1.1, ret3m: 2.2, ret1y: 3.3, ret7d: 1.05 });
  assert.deepEqual(objMerged, ['R0', '7天', 100, 1.1, 2.2, 3.3, 1.05]);

  assert.equal(mergeExArray(null, null), null);
  assert.deepEqual(mergeExArray(undefined, [null, null, null, 1.23]), [null, null, null, 1.23, null, null, null]);
});

test('isIcbcRetailItem & ICBC_CONSIGNMENT_ORGS: keep 12 consignment orgs under saleTarget=7, exclude GY private & empty enroFrid', () => {
  assert.equal(ICBC_CONSIGNMENT_ORGS.length, 12);
  assert.deepEqual(ICBC_CONSIGNMENT_ORGS, ['Y3', 'ZY1', 'Y05', 'YZX', 'GW', 'PAWM', 'Y04', 'MS', 'EW', 'PY8', 'PWM', 'Y88']);
  for (const org of ICBC_CONSIGNMENT_ORGS) {
    assert.equal(isIcbcRetailItem({ saleTarget: '7', enroFrid: org }), true, `org ${org} must be retail`);
  }
  assert.equal(isIcbcRetailItem({ saleTarget: '7', enroFrid: 'GY' }), false);
  assert.equal(isIcbcRetailItem({ saleTarget: '7', enroFrid: '' }), false);
  assert.equal(isIcbcRetailItem({ saleTarget: '7' }), false);
  for (const st of ['2', '3', '5', '6', 2, 6]) assert.equal(isIcbcRetailItem({ saleTarget: st }), true);
  for (const st of ['1', '4']) assert.equal(isIcbcRetailItem({ saleTarget: st, enroFrid: '' }), false);
  assert.equal(isIcbcRetailItem(null), false);
});

test('parseCcbNlcq11Payload: R1..R5 risk, termText, minBuy and Pft_Pcsg_Mod annualized mappings', () => {
  const payload = {
    SUCCESS: 'true',
    PROD_INFO_GRP: [
      { IvsmPd_ECD: 'RK01', Fnd_Nm: '风险1', Rsk_Grd_Cd: '01', Ivs_Trm: '90', Txn_Num_GRP: [{ Per_Txn_LwrLmt: '1000.00' }] },
      { IvsmPd_ECD: 'RK02', Fnd_Nm: '风险2', Rsk_Grd_Cd: '02', Ivs_Trm: '180' },
      { IvsmPd_ECD: 'RK03', Fnd_Nm: '风险3', Rsk_Grd_Cd: '03', Ivs_Trm: '99999', ChnBnd_Bsn_Trm: '30' },
      { IvsmPd_ECD: 'RK04', Fnd_Nm: '风险4', Rsk_Grd_Cd: '04', ChnBnd_Bsn_Trm: '365' },
      { IvsmPd_ECD: 'RK05', Fnd_Nm: '风险5', Rsk_Grd_Cd: '05' },
      {
        IvsmPd_ECD: 'CASH07', Fnd_Nm: '现金类', SubTp_ID: '07', Rsk_Grd_Cd: '01',
        Ivs_Trm: '999999', LCS_Cd: '01', Txn_Num_GRP: [{ Per_Txn_LwrLmt: '1' }],
        Pft_Pcsg_GRP: [
          { Pft_Pcsg_Mod: '3', Exg_Pft_Cmnt: '1.28%' },
          { Pft_Pcsg_Mod: '1006', Exg_Pft_Cmnt: '1.31%' },
          { Pft_Pcsg_Mod: '4', Exg_Pft_Cmnt: '2.50%' },
          { Pft_Pcsg_Mod: '5', Exg_Pft_Cmnt: '3.10%' },
          { Pft_Pcsg_Mod: '7', Exg_Pft_Cmnt: '4.20%' },
          { Pft_Pcsg_Mod: '9', Exg_Pft_Cmnt: '5.60%' },
        ],
      },
      {
        IvsmPd_ECD: 'NAVM1', Fnd_Nm: '净值近1月', SubTp_ID: '01', Rsk_Grd_Cd: '2',
        Pft_Pcsg_Mod: '4', Exg_Pft_Cmnt: '3.45%',
      },
    ],
  };
  const res = parseCcbNlcq11Payload(payload);
  const items = res.items || res;
  assert.equal(items.length, 7);
  assert.deepEqual(items.slice(0, 5).map((x) => x.rk), ['R1', 'R2', 'R3', 'R4', 'R5']);
  assert.equal(items[0].termText, '90天');
  assert.equal(items[0].minBuy, 1000);
  assert.equal(items[1].termText, '180天');
  assert.ok(String(items[2].termText).includes('30')); // 最低持有 30 天
  assert.ok(String(items[3].termText).includes('365'));

  const cash = items.find((x) => x.code === 'CASH07');
  assert.equal(cash.uk, 'income');
  assert.equal(cash.y7, 1.28); // official 7d annualized on income
  assert.equal(cash.ret7d, 1.31); // 1006 近1周年化
  assert.equal(cash.ret1m, 2.5);
  assert.equal(cash.ret3m, 3.1);
  assert.equal(cash.ret1y, 4.2);
  assert.equal(cash.retSinceInception, 5.6); // 9 = 成立以来年化，不塞入 ret1y
  assert.equal(cash.minBuy, 1);
  assert.deepEqual(cash.ex.slice(3), [2.5, 3.1, 4.2, 1.31]);

  const navM1 = items.find((x) => x.code === 'NAVM1');
  assert.equal(navM1.rk, 'R2');
  assert.equal(navM1.uk, 'nav');
  assert.equal(navM1.y7, null); // never put non-income y7 into y7
  assert.equal(navM1.ret1m, 3.45);
  assert.equal(navM1.ex[3], 3.45);
  assert.equal(navM1.st, 'open');

  // Raw JSON string input also works
  const fromStr = parseCcbNlcq11Payload(JSON.stringify({ PROD_INFO_GRP: payload.PROD_INFO_GRP.slice(0, 1) }));
  assert.equal((fromStr.items || fromStr)[0].rk, 'R1');
});

test('jobs icbc_list_page keeps 12-org consignment & retail targets while dropping GY/empty st=7 and corporate st=1', async () => {
  const db = createD1Shim();
  const list = [
    { prodId: 'P_RET2', prodName: '个人2', enroFrid: '', saleTarget: '2' },
    { prodId: 'P_CS1', prodName: '中银代销', enroFrid: 'Y3', saleTarget: '7' },
    { prodId: 'P_CS2', prodName: '招银代销', enroFrid: 'ZY1', saleTarget: '7' },
    { prodId: 'P_GY7', prodName: '工银私募', enroFrid: 'GY', saleTarget: '7' },
    { prodId: 'P_EMPTY7', prodName: '空机构7', enroFrid: '', saleTarget: '7' },
    { prodId: 'P_CORP1', prodName: '法人1', enroFrid: '', saleTarget: '1' },
  ];
  const http = {
    async requestJson() {
      return { code: 0, data: { total: list.length, pages: 1, list } };
    },
  };
  const out = await executeJobByKind('icbc_list_page', { page: 1 }, { db, http, nowMs: NOW_MS });
  assert.equal(out.count, 3);
  const rows = await db.prepare("SELECT provider_key FROM col_cross_section WHERE group_name = 'icbc' ORDER BY provider_key").all();
  const keys = (rows.results || []).map((r) => r.provider_key);
  assert.deepEqual(keys, ['icbc:P_CS1', 'icbc:P_CS2', 'icbc:P_RET2']);
});

test('jobs icbc_nav dual-channel: enroFrid empty tries general/getNetValue first with pageSize=120 and fills ex returns', async () => {
  const db = createD1Shim();
  const calls = [];
  const rows = [];
  for (let i = 0; i < 100; i++) {
    const d = isoOffset(AS_OF, -(99 - i));
    rows.push({ prodId: '21GS2637', prodName: '工银自营净值', tableType: '3', workDate: d.replace(/-/g, ''), value: String(1.0 + i * 0.0004) });
  }
  const http = {
    async requestJson(domain, url, opts) {
      calls.push({ url, body: opts.jsonBody });
      if (url.endsWith('/finance/deposit/general/getNetValue')) {
        return { code: 0, data: { list: rows } };
      }
      return { code: 0, data: { list: [] } };
    },
  };
  const res = await executeJobByKind('icbc_nav', { code: '21GS2637', enroFrid: '' }, { db, http, nowMs: NOW_MS });
  assert.equal(res.channel, 'general');
  assert.equal(calls.length, 1, 'general hit first should not need consignment fallback');
  assert.ok(calls[0].url.endsWith('/finance/deposit/general/getNetValue'));
  assert.equal(calls[0].body.pageSize, 300);

  const row = await db.prepare("SELECT item_json FROM col_cross_section WHERE provider_key = 'icbc:21GS2637'").first();
  const item = JSON.parse(row.item_json);
  assert.equal(item[4], 'nav');
  assert.equal(item[8], null); // y7 stays null for nav
  assert.ok(Math.abs(item[6] - 1.0396) < 1e-9, `unit nav in col 6, got ${item[6]}`);
  assert.ok(item[12][6] !== null && item[12][3] !== null && item[12][4] !== null); // ex ret7d/ret1m/ret3m

  // quoteOnly also passes pageSize: 120
  calls.length = 0;
  await executeJobByKind('icbc_nav', { code: '21GS2637', enroFrid: '', quoteOnly: true }, { db, http, nowMs: NOW_MS });
  assert.equal(calls[0].body.pageSize, 120);
});

test('jobs icbc_nav dual-channel fallback fills missing income y7 via wanshou compound and keeps nav null', async () => {
  const db = createD1Shim();
  const calls = [];
  const incomeRows = [];
  for (let i = 0; i < 30; i++) {
    const d = isoOffset(AS_OF, -(29 - i));
    incomeRows.push({ prodId: '20G2901B', prodName: '工银现金', tableType: '0', workDate: d, value: '0.3681', totValue: '' });
  }
  const http = {
    async requestJson(domain, url, opts) {
      calls.push({ url, body: opts.jsonBody });
      if (url.endsWith('/finance/deposit/general/getNetValue')) return { code: 0, data: { list: [] } };
      if (url.endsWith('/finance/deposit/consignment/getNetValueList')) return { code: 0, data: { list: incomeRows } };
      throw new Error(`unexpected url ${url}`);
    },
  };
  const res = await executeJobByKind('icbc_nav', { code: '20G2901B', enroFrid: '' }, { db, http, nowMs: NOW_MS });
  assert.equal(res.channel, 'consignment');
  assert.equal(calls.length, 2);
  assert.ok(calls[0].url.endsWith('general/getNetValue'));
  assert.ok(calls[1].url.endsWith('consignment/getNetValueList'));
  assert.equal(calls[1].body.pageSize, 300);

  const row = await db.prepare("SELECT item_json FROM col_cross_section WHERE provider_key = 'icbc:20G2901B'").first();
  const item = JSON.parse(row.item_json);
  assert.equal(item[4], 'income');
  assert.equal(item[6], null, 'wanshou must never be placed into nav');
  assert.equal(item[7], 0.3681);
  assert.ok(item[8] !== null && item[8] > 1 && item[8] < 2, `compound y7 expected, got ${item[8]}`);
  assert.ok(item[12][6] !== null);

  // Consignment enroFrid non-empty tries consignment first
  calls.length = 0;
  await executeJobByKind('icbc_nav', { code: '20G2901B', enroFrid: 'Y3' }, { db, http, nowMs: NOW_MS });
  assert.ok(calls[0].url.endsWith('consignment/getNetValueList'));
});

test('jobs ccb_curve direct GETs static history txt, saves curve and writes computed ex into cross-section', async () => {
  const db = createD1Shim();
  const urls = [];
  const group09 = [];
  for (let i = 0; i < 100; i++) {
    group09.push({ Qtn_Dt: isoOffset(AS_OF, -(99 - i)).replace(/-/g, ''), Exp_YldRto: String(1.0 + i * 0.0005) });
  }
  const http = {
    async request(domain, url) {
      urls.push(url);
      if (url.includes('NLCZST')) throw new Error('NLCZST should not be needed when static txt GET succeeds');
      assert.ok(url.endsWith('4009.txt'));
      return { status: 200, text: JSON.stringify({ Index_Group: group09 }) };
    },
  };
  const res = await executeJobByKind('ccb_curve', {
    code: 'AF263548B00000000', marketId: '01', agencyId: 'A1', subType: '01', name: '建信固收',
  }, { db, http, nowMs: NOW_MS });
  assert.equal(res.points, 100);
  assert.equal(urls.length, 1);
  assert.ok(urls[0].includes('/newsinfo/finance/AF263548B0000000001A14009.txt') || urls[0].endsWith('4009.txt'));

  const curve = await db.prepare("SELECT curve_json FROM col_curves WHERE provider_key = 'ccb:AF263548B00000000'").first();
  assert.ok(curve, 'ccb curve saved');
  const row = await db.prepare("SELECT item_json FROM col_cross_section WHERE provider_key = 'ccb:AF263548B00000000'").first();
  const item = JSON.parse(row.item_json);
  assert.equal(item[4], 'nav');
  assert.equal(item[8], null);
  assert.equal(item[2], '建信固收');
  assert.ok(item[12][6] !== null && item[12][3] !== null && item[12][4] !== null, `ex returns filled: ${JSON.stringify(item[12])}`);
});
