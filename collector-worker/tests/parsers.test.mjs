import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFundValuationLast, parseLsjz, parsePingzhongdata, parseRankHandlerHb, parseFundCatalogChunk } from '../src/parsers/fund.js';
import { parseIcbcProductList, parseIcbcNavList } from '../src/parsers/icbc.js';
import { ccbToIsoDate, parseCcbListPayload, parseCcbHistoryTxt, buildCcbHistorySeries } from '../src/parsers/ccb.js';
import { normalizeCmbFinprodRow, parseCmbFinprodPage, parseCmbSaValue, parseCmbNonSaValue } from '../src/parsers/cmb.js';
import { parseBocwmNavApi, parseBocwmCatalogChunk } from '../src/parsers/bocwm.js';
import { parseTencentQuoteText, parseTencentKline } from '../src/parsers/tencent.js';

test('FundValuationLast separates non-money NAV from money wanshou', () => {
  const payload = {
    success: true,
    data: [
      { FCODE: '110022', SHORTNAME: '易方达消费行业股票A', NAV: 3.1234, PDATE: '2026-12-31', GSZ: 3.125, GSZZL: 0.12, GZTIME: '2026-12-31 15:00' },
      { FCODE: '000198', SHORTNAME: '天弘余额宝货币', NAV: 0.2056, PDATE: '2027-01-03', GSZ: null, GSZZL: null },
    ],
  };
  const moneySet = new Set(['000198']);
  const out = parseFundValuationLast(payload, moneySet);
  assert.equal(out.length, 2);
  assert.equal(out[0].uk, 'nav');
  assert.equal(out[0].nav, 3.1234);
  assert.equal(out[0].w, null);
  assert.equal(out[1].uk, 'income');
  assert.equal(out[1].w, 0.2056);
  assert.equal(out[1].nav, null); // NAV of money fund must never leak into nav
  assert.equal(out[1].nd, '2027-01-03'); // pre-disclosure future date preserved
  const defaultNotMoney = parseFundValuationLast(payload, new Set());
  assert.equal(defaultNotMoney[1].uk, 'nav');
});

test('lsjz parses SYType income vs nav with growth pct', () => {
  const inc = parseLsjz({
    ErrCode: 0,
    Data: {
      SYType: '每万份收益',
      LSJZList: [
        { FSRQ: '2026-12-30', DWJZ: '0.3123', LJJZ: '1.21', JZZZL: '0.01' },
        { FSRQ: '2026-12-31', DWJZ: '0.3163', LJJZ: '1.253', JZZZL: '0.01' },
      ],
    },
  });
  assert.equal(inc.uk, 'income');
  assert.equal(inc.points.length, 2);
  assert.equal(inc.points[1].wanshou, 0.3163);
  assert.equal(inc.points[1].yield7d_pct, 1.253);

  const nav = parseLsjz({
    ErrCode: 0,
    Data: { SYType: '', LSJZList: [{ FSRQ: '2026-12-31', DWJZ: '3.1545', LJJZ: '4.1234', JZZZL: '0.19', FHFCZ: '' }] },
  });
  assert.equal(nav.uk, 'nav');
  assert.equal(nav.points[0].unit_nav, 3.1545);
  assert.equal(nav.points[0].change_pct, 0.19);
});

test('pingzhongdata converts ms timestamps with Beijing UTC+8 to match lsjz dates', () => {
  // 2026-12-31 00:00:00 Beijing = 2026-12-30 16:00:00 UTC = 1767106800000? compute via Date.UTC
  const ms1 = Date.UTC(2026, 11, 30, 16, 0, 0);
  const ms2 = Date.UTC(2026, 11, 31, 16, 0, 0);
  const navJs = `
var fS_name = "易方达消费行业股票A";
var Data_netWorthTrend = [{"x":${ms1},"y":3.1200,"equityReturn":-0.21,"unitMoney":""},{"x":${ms2},"y":3.1545,"equityReturn":1.11,"unitMoney":""}];
var Data_millionCopiesIncome = [];
var Data_sevenDaysYearIncome = [];
`;
  const nav = parsePingzhongdata(navJs);
  assert.equal(nav.uk, 'nav');
  assert.equal(nav.points[0].date, '2026-12-31');
  assert.equal(nav.points[1].date, '2027-01-01');
  assert.equal(nav.points[1].change_pct, 1.11);

  const monJs = `
var fS_name = "天弘余额宝货币";
var Data_netWorthTrend = [{"x":${ms2},"y":1.0,"equityReturn":0,"unitMoney":""}];
var Data_millionCopiesIncome = [[${ms1},0.1988],[${ms2},0.2056]];
var Data_sevenDaysYearIncome = [[${ms1},1.22],[${ms2},1.25]];
`;
  const mon = parsePingzhongdata(monJs);
  assert.equal(mon.uk, 'income');
  assert.equal(mon.points.length, 2);
  assert.equal(mon.points[1].date, '2027-01-01');
  assert.equal(mon.points[1].wanshou, 0.2056);
  assert.equal(mon.points[1].yield7d_pct, 1.25);
});

test('rankhandler money parse extracts indices 0,1,3,4,5 accurately', () => {
  const text = 'var rankData = {datas:["004121,银华日利ETF联接,XYRL,2026-12-31,0.3163,1.253,1.2,0.3","000198,天弘余额宝,THYEB,2026-12-31,0.2056,1.25,1.1,0.2"],allRecords:868,pages:9,curpage:1};';
  const r = parseRankHandlerHb(text);
  assert.equal(r.total, 868);
  assert.equal(r.items.length, 2);
  assert.equal(r.items[0].code, '004121');
  assert.equal(r.items[0].uk, 'income');
  assert.equal(r.items[0].nd, '2026-12-31');
  assert.equal(r.items[0].w, 0.3163);
  assert.equal(r.items[0].y7, 1.253);
  assert.equal(r.items[0].nav, null);
});

test('fundcode_search.js incremental chunk parser spans slices without missing records', () => {
  const rows = [];
  for (let i = 1; i <= 3000; i++) {
    const code = String(i).padStart(6, '0');
    const type = i % 10 === 0 ? '货币型' : '混合型-灵活';
    rows.push(`["${code}","PY${i}","测试基金名称${i}号","${type}","PINYIN"]`);
  }
  const full = `var r = [${rows.join(',')}];`;
  assert.ok(full.length > 32768 * 2);

  // Simulate 64KB KV slices + 32KB parse jobs exactly like the Worker job chain
  const sliceLen = 65536;
  const maxBytes = 32768;
  const seen = new Map();
  let pos = 0;
  let guard = 0;
  while (pos < full.length && guard++ < 200) {
    const sliceIdx = Math.floor(pos / sliceLen);
    const sEnd = sliceIdx * sliceLen + sliceLen >= full.length ? full.length : (sliceIdx + 1) * sliceLen + 8192;
    const sliceText = full.slice(sliceIdx * sliceLen, sEnd);
    const localPos = pos - sliceIdx * sliceLen;
    const parsed = parseFundCatalogChunk(sliceText, localPos, maxBytes);
    for (const it of parsed.items) seen.set(it.code, it);
    const absNext = sliceIdx * sliceLen + parsed.nextPos;
    if (parsed.done || absNext >= full.length - 2) break;
    assert.ok(absNext > pos, `cursor must advance from ${pos}`);
    pos = absNext;
  }
  assert.equal(seen.size, 3000);
  assert.equal(seen.get('000010').uk, 'income');
  assert.equal(seen.get('000011').uk, 'nav');
});

test('ICBC productList dedup & manager map and getNetValueList tableType=0 income', () => {
  const list = parseIcbcProductList({
    code: 0,
    data: {
      total: 3, pages: 1, pageIndex: 1,
      list: [
        { prodId: '120034GH', prodName: '招银添金4号', sysTitle: '标题', enroFrid: 'ZY1', saleTarget: '1' },
        { prodId: '120034GH', prodName: '重复份额', enroFrid: 'ZY1', saleTarget: '2' },
        { prodId: '21GS2637', prodName: '工银天天鑫', enroFrid: 'GY', saleTarget: '1' },
        { prodId: 'WFDY1D1A', prodName: '中银稳富', enroFrid: 'Y3', saleTarget: '1' },
      ],
    },
  });
  assert.equal(list.items.length, 3);
  assert.equal(list.items[0].mgr, '招银理财');
  assert.equal(list.items[1].mgr, '工银理财');
  assert.equal(list.items[2].mgr, '中银理财');

  const inc = parseIcbcNavList({
    code: 0,
    data: {
      list: [
        { prodId: '20G2901B', prodName: '工银现金', tableType: '0', workDate: '2026-12-31', value: '0.3681', totValue: '1.416600%' },
        { prodId: '20G2901B', tableType: '0', workDate: '2026-12-30', value: '0.35', totValue: '1.40%' },
      ],
    },
  });
  assert.equal(inc.uk, 'income');
  assert.equal(inc.points.length, 2);
  assert.equal(inc.points[1].wanshou, 0.3681);
  assert.equal(inc.points[1].yield7d_pct, 1.4166);

  const nav = parseIcbcNavList({
    code: 0,
    data: { list: [{ prodId: '120034GH', tableType: '3', workDate: '2026-12-30', value: '1.023456', totValue: '1.2045' }] },
  });
  assert.equal(nav.uk, 'nav');
  assert.equal(nav.points[0].unit_nav, 1.023456);
  assert.equal(nav.latest.date, '2026-12-30');
});

test('CCB date, SubTp_ID=07 income, non-cash 0.0000 placeholder ignored', () => {
  assert.equal(ccbToIsoDate('20261229'), '2026-12-29');
  assert.equal(ccbToIsoDate('2026-12-29'), '2026-12-29');
  assert.equal(ccbToIsoDate('bad'), '');

  const res = parseCcbListPayload({
    SUCCESS: 'true', TOTAL_REC: 3, TOTAL_PAGE: 410,
    PROD_MARKET_LIST: [
      { IvsmPd_ECD: 'JXJXZDCY7D0529065', Fnd_Nm: '建信现金7天', Inst_Nm: '建信理财', SubTp_ID: '07', Valt_Dt: '20261230', Unit_Ast_NetVal: '1.0', CrFd_7_Day_AnulRtRet: '1.32', Each_TenThsnd_Pft_Amt: '0.3521', Txn_Mkt_ID: '01', FndCo_Agnc_Sale_InsID: 'A1' },
      { IvsmPd_ECD: 'AF263548B00000000', Fnd_Nm: '建信固收', Inst_Nm: '建信理财', SubTp_ID: '01', Valt_Dt: '2026-12-29', Unit_Ast_NetVal: '1.0512', Each_TenThsnd_Pft_Amt: '0.0000', CrFd_7_Day_AnulRtRet: '0' },
      { IvsmPd_ECD: 'CLOSED04CODE0001', Fnd_Nm: '封闭产品', SubTp_ID: '04', Valt_Dt: '20261229', Unit_Ast_NetVal: '1.02', Each_TenThsnd_Pft_Amt: '0.0000' },
    ],
  });
  assert.equal(res.totalPage, 410);
  const [inc, nonCash, closed] = res.items;
  assert.equal(inc.uk, 'income');
  assert.equal(inc.w, 0.3521);
  assert.equal(inc.y7, 1.32);
  assert.equal(inc.nav, null);
  assert.equal(nonCash.uk, 'nav');
  assert.equal(nonCash.nav, 1.0512);
  assert.equal(nonCash.w, null); // never attach '0.0000' placeholder as wanshou!
  assert.equal(nonCash.y7, null);
  assert.equal(closed.st, 'unopen');

  const w01 = parseCcbHistoryTxt({ Index_Group: [{ Qtn_Dt: '20261230', Exp_YldRto: '0.0132' }] }, '01');
  const w15 = parseCcbHistoryTxt({ Index_Group: [{ Qtn_Dt: '20261230', Exp_YldRto: '0.3521' }] }, '15');
  assert.ok(Math.abs(w01.get('2026-12-30') - 1.32) < 1e-9);
  const series = buildCcbHistorySeries(w01, w15, new Map(), '07');
  assert.equal(series.uk, 'income');
  assert.equal(series.points[0].wanshou, 0.3521);
  assert.ok(Math.abs(series.points[0].yield7d_pct - 1.32) < 1e-9);
});

test('CMB finprod zprfDat, prdsts, dnvflg, pastPerf filter and ex indices', () => {
  // Modeled on live finprod response captured 2027-01-01
  const row = {
    code: '100608A', shortName: '招睿添利', name: '招睿添利全称', orgName: '招银理财', risk: 'R3(中风险)',
    prdsts: '1', dnvval: '1.0234', dnvflg: 'Y', zprfDat: '2026年12月29日', buynfq: '1000', saacod: 'D07',
    pastPerf: {
      tqilstw4z3: [
        { zripCod: 'OTHER1', zprfTyp: 'A', znavYld: '99.99', zyeaYld: '99.99' }, // other share must be ignored
        { zripCod: '100608A', zprfTyp: 'A', znavYld: '0.37', zyeaYld: '4.18' },
        { zripCod: '100608A', zprfTyp: 'B', znavYld: '-0.99', zyeaYld: '-3.98' },
        { zripCod: '100608A', zprfTyp: 'C', znavYld: '-1.62', zyeaYld: '-3.24' },
        { zripCod: '100608A', zprfTyp: 'D', znavYld: '-100.00', zyeaYld: '-100.00' },
        { zripCod: '100608A', zprfTyp: 'G', znavYld: '0.05', zyeaYld: '2.6' },
      ],
    },
  };
  const it = normalizeCmbFinprodRow(row);
  assert.equal(it.nd, '2026-12-29');
  assert.equal(it.st, 'open');
  assert.equal(it.rk, 'R3');
  assert.equal(it.uk, 'nav');
  assert.equal(it.nav, 1.0234);
  // ex = [regCode, term, minBuy, ret1m, ret3m, ret1y, ret7d]
  assert.equal(it.ex[2], 1000);
  assert.equal(it.ex[3], 0.37); // A near 1m, znavYld not zyeaYld
  assert.equal(it.ex[4], -0.99); // B near 3m
  assert.equal(it.ex[5], null); // D -100.00 -> null
  assert.equal(it.ex[6], 0.05); // G near 1w

  const p2 = parseCmbFinprodPage({
    data: { totalSize: 2590, list: [
      { ...row, code: 'U1', prdsts: 2, dnvflg: 'N' },
      { ...row, code: 'U2', prdsts: 99, risk: '' },
    ] },
  });
  assert.equal(p2.totalSize, 2590);
  assert.equal(p2.items[0].st, 'unopen');
  assert.equal(p2.items[0].nav, null);
  assert.equal(p2.items[1].st, 'unknown');
  assert.equal(p2.items[1].rk, '');

  // SA rhtAmt==0 placeholder must NOT produce wanshou=0
  const saPlaceholder = parseCmbSaValue({ body: { data: [
    { znavDat: '20261230', znavVal: '1.0000', rhtAmt: '0', rhtYld: '0' },
    { znavDat: '20261229', znavVal: '1.0000', rhtAmt: '0', rhtYld: '0' },
  ] } }, '现金管理类');
  assert.equal(saPlaceholder.uk, 'nav');
  assert.equal(saPlaceholder.points[0].unit_nav, 1.0);

  const saIncome = parseCmbSaValue({ body: { data: [
    { znavDat: '20261230', znavVal: '1.0000', rhtAmt: '0.41', rhtYld: '1.32' },
    { znavDat: '20261229', znavVal: '1.0000', rhtAmt: '0.39', rhtYld: '1.31' },
  ] } }, '现金');
  assert.equal(saIncome.uk, 'income');
  assert.equal(saIncome.points[1].wanshou, 0.41);
  assert.equal(saIncome.points[1].yield7d_pct, 1.32);
});

test('BOCWM nav api & catalog slice parser', () => {
  const inc = parseBocwmNavApi({
    productType: '03',
    data: [
      { productCode: 'LXTT54A', releaseDate: '2026-12-30', productType: '03', eachTenThousandProfit: '0.4021', sevenDayAnnualization: '1.45', registrationCode: 'Z70000' },
      { productCode: 'LXTT54A', releaseDate: '2026-12-29', productType: '03', eachTenThousandProfit: '0.399', sevenDayAnnualization: '1.44' },
    ],
  });
  assert.equal(inc.uk, 'income');
  assert.equal(inc.points[1].wanshou, 0.4021);
  assert.equal(inc.points[1].yield7d_pct, 1.45);
  assert.equal(inc.regCode, 'Z70000');

  const html = `<html><body>
    <a href="/html/1/198/201/netWorth/1001.html" title="中银理财-稳富固收-LXTT54A">中银理财-稳富固收</a>
    <a href="/html/1/198/201/netWorth/1002.html">中银理财-纯中文尾缀产品</a>
  </body></html>`;
  const c = parseBocwmCatalogChunk(html, 0, 32768);
  assert.equal(c.items.length, 2);
  assert.equal(c.items[0].shareCode, 'LXTT54A');
  assert.equal(c.items[0].name, '中银理财-稳富固收');
  assert.equal(c.items[1].code, '1002');
  assert.ok(c.nextPos > 0);
});

test('Tencent quote & kline parser', () => {
  const fields = new Array(40).fill('0');
  fields[0] = '1'; fields[1] = '沪深300ETF华泰柏瑞'; fields[2] = '510300'; fields[3] = '4.123';
  fields[4] = '4.100'; fields[30] = '20261231160005'; fields[31] = '0.023'; fields[32] = '0.56';
  const text = `v_sh510300="${fields.join('~')}";`;
  const q = parseTencentQuoteText(text);
  assert.equal(q.length, 1);
  assert.equal(q[0].key, 'tencent:sh510300');
  assert.equal(q[0].nav, 4.123);
  assert.equal(q[0].changePct, 0.56);
  assert.equal(q[0].nd, '2026-12-31');

  const k = parseTencentKline({ data: { sh510300: { qfqday: [['2026-12-31', '4.10', '4.123', '4.13', '4.09', '1000']] } } }, 'sh510300');
  assert.equal(k.length, 1);
  assert.equal(k[0].unit_nav, 4.123);
});
