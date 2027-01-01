/* NavPulse 前端纯逻辑与静态账本 Node 单测。
 * 仅使用 Node 内置 assert / vm / fs / path：不启动浏览器、不访问网络、不向磁盘写任何文件。
 * 运行：node tests/frontend_node_test.js
 */
"use strict";

const assert = require("assert");
const vm = require("vm");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const DOMAIN_CODE = fs.readFileSync(path.join(ROOT, "frontend/js/domain.js"), "utf8");
const API_CODE = fs.readFileSync(path.join(ROOT, "frontend/js/api.js"), "utf8");

const r2 = (x) => Math.round(x * 100) / 100;
const r4 = (x) => Math.round(x * 10000) / 10000;
const plain = (x) => JSON.parse(JSON.stringify(x));

function makeStorage() {
  const m = new Map();
  return {
    _map: m,
    getItem(k) { return m.has(String(k)) ? m.get(String(k)) : null; },
    setItem(k, v) { m.set(String(k), String(v)); },
    removeItem(k) { m.delete(String(k)); },
    clear() { m.clear(); },
    key(i) { return Array.from(m.keys())[i] || null; },
    get length() { return m.size; },
  };
}

function buildSnapshot(D) {
  const today = D.todayIso();
  const dayAt = (off) => D.fromDayNum(D.dparse(today) + off);
  const navSeries = [];
  for (let i = 44; i >= 0; i--) {
    navSeries.push({ date: dayAt(-i), unit_nav: Math.round((1.0 + (44 - i) * 0.002) * 10000) / 10000, acc_nav: Math.round((1.0 + (44 - i) * 0.002) * 10000) / 10000 });
  }
  const incSeries = [];
  for (let i = 39; i >= 0; i--) {
    incSeries.push({ date: dayAt(-i), wanshou: i === 3 ? 0 : 0.55, yield7d_pct: 2.01 });
  }
  const mktSeries = [];
  for (let i = 29; i >= 0; i--) {
    mktSeries.push({ date: dayAt(-i), unit_nav: Math.round((4.0 + (29 - i) * 0.004) * 10000) / 10000 });
  }
  return {
    generated_at: D.nowLocalIso(),
    provider_health: [],
    instruments: [
      {
        provider_key: "fund:000198", name: "沪深300联接A", asset_type: "fund", unit_kind: "nav",
        share_code: "000198", fund_code: "000198", manager_org: "示例基金", channel_org: "天天基金",
        confirm_t: 1, currency: "CNY", meta: {}, series: navSeries,
      },
      {
        provider_key: "fund:000199", name: "货币宝A", asset_type: "money_fund", unit_kind: "income",
        share_code: "000199", fund_code: "000199", manager_org: "示例货币", channel_org: "微众银行",
        confirm_t: 1, currency: "CNY", meta: {}, series: incSeries,
      },
      {
        provider_key: "mkt:510300", name: "沪深300ETF场内", asset_type: "etf", unit_kind: "nav",
        share_code: "510300", fund_code: "", secid: "1.510300", manager_org: "示例基金", channel_org: "券商",
        confirm_t: 1, currency: "CNY", meta: {}, series: mktSeries,
      },
    ],
  };
}

const BOC_CATALOG = [
  ["QQ2696J", "同名理财A", "中银理财"],
  ["QQ2696K", "同名理财A", "中银理财"],
  ["LXTT54A", "乐享天天54期A", "中银理财"],
];

async function makeEnv(search) {
  const localStorage = makeStorage();
  const sessionStorage = makeStorage();
  const listeners = {};
  const fetchCalls = [];
  const snapHolder = { current: null };

  const windowObj = {
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    removeEventListener() {},
    dispatchEvent() { return true; },
    NavMotion: { animate() {}, cancel() {} },
  };

  const sandbox = {
    window: windowObj,
    self: windowObj,
    localStorage,
    sessionStorage,
    location: { search: search || "?mode=snapshot", hash: "", href: "http://127.0.0.1/", reload() {} },
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
    console,
    fetch: async (url, opts) => {
      fetchCalls.push({ url: String(url), opts: opts || {} });
      const u = String(url);
      if (u.indexOf("data/snapshot.json") === 0) {
        const body = JSON.parse(JSON.stringify(snapHolder.current));
        return { ok: true, status: 200, headers: { get: () => "application/json" }, json: async () => body };
      }
      if (u === "data/bocwm_catalog.json") {
        return { ok: true, status: 200, headers: { get: () => "application/json" }, json: async () => JSON.parse(JSON.stringify(BOC_CATALOG)) };
      }
      if (u.indexOf("api/") === 0) {
        return { ok: false, status: 404, headers: { get: () => "application/json" }, json: async () => ({ detail: "not found" }) };
      }
      throw new Error("测试中禁止未预期的外网请求: " + u);
    },
  };
  sandbox.globalThis = sandbox;

  const ctx = vm.createContext(sandbox);
  vm.runInContext(DOMAIN_CODE, ctx, { filename: "domain.js" });
  const Domain = windowObj.NavDomain;
  assert.ok(Domain && typeof Domain.computePortfolio === "function", "domain.js 应在 window 上导出 NavDomain");
  snapHolder.current = buildSnapshot(Domain);

  vm.runInContext(API_CODE, ctx, { filename: "api.js" });
  const Api = windowObj.NavApi;
  assert.ok(Api, "api.js 应在 window 上导出 NavApi");
  const mode = await Api.init();
  assert.strictEqual(mode, "snapshot", "location ?mode=snapshot 应进入静态模式");

  return {
    Api, Domain, localStorage, sessionStorage, windowObj, listeners, fetchCalls, snapHolder,
    day: (off) => Domain.fromDayNum(Domain.dparse(Domain.todayIso()) + off),
    today: () => Domain.todayIso(),
  };
}

async function expectReject(promise, re, label) {
  let threw = false, err = null;
  try { await promise; } catch (e) { threw = true; err = e; }
  assert.ok(threw, (label || "应拒绝的 Promise") + " 未抛出错误");
  const msg = String((err && err.message) || err);
  if (re) assert.ok(re.test(msg), (label || "") + " 错误消息不符合预期: " + msg);
  return err;
}

function balanceBasedInst(env, code, name) {
  return env.Api.addInstrument({ share_code: code, name: name || code, asset_type: "bank_wealth", unit_kind: "balance", channel_org: "银行理财" });
}

const scenarios = [];
function scenario(name, fn) { scenarios.push({ name, fn }); }

/* ---------- 一、四节要求的 13 个核心场景 + 静态接口契约 ---------- */

scenario("01 备份深拷贝隔离、恢复交易与 external_ref 去重（契约7、四.1）", async () => {
  const env = await makeEnv();
  const { Api } = env;
  await Api.addAccount({ name: "主账户", channel_org: "主渠道" });
  await Api.addTx({ instrument_id: "fund:000198", side: "BUY", order_date: env.day(-5), confirm_date: env.day(-5), amount: 1000, nav: 1.0, channel_org: "主渠道" });
  const b = await Api.exportBackup();
  assert.strictEqual(b.app, "NavPulseLocal");
  const origLen = b.local.transactions.length;
  assert.strictEqual(origLen, 1);
  const snapTx = plain(b.local.transactions[0]);
  snapTx.external_ref = "undo-ext-1";
  await Api.deleteTx(snapTx.id);
  assert.strictEqual(Api.state.transactions.length, 0);
  assert.strictEqual(b.local.transactions.length, origLen, "删除账本后备份 b.local.transactions 长度必须不变");

  const r1 = await Api.restoreDeletedTx(snapTx);
  assert.ok(r1.ok && r1.transaction, "恢复应返回交易对象");
  assert.strictEqual(r1.transaction.external_ref, "undo-ext-1");
  assert.strictEqual(r1.transaction.net_amount, snapTx.net_amount);
  const r2res = await Api.restoreDeletedTx(snapTx);
  assert.strictEqual(r2res.deduplicated, true, "同 external_ref 重复恢复必须去重");
  assert.strictEqual(Api.state.transactions.length, 1, "恢复两次账本里仍只有一条");

  b.local.transactions[0].note = "篡改备份不影响账本";
  b.local.transactions.push({ id: 99999 });
  assert.strictEqual(b.local.transactions.length, 2);
  assert.strictEqual(Api.state.transactions.length, 1, "改备份对象不影响内存账本");
  assert.notStrictEqual(Api.state.transactions[0].note, "篡改备份不影响账本");
  assert.strictEqual(JSON.parse(env.localStorage.getItem("navpulse_local_v1")).transactions.length, 1, "改备份对象不影响 localStorage");
});

scenario("02 余额型超额取款拒绝且交易与余额完全不变（契约6、四.2）", async () => {
  const env = await makeEnv();
  const { Api } = env;
  const inst = await balanceBasedInst(env, "BAL001", "余额理财一号");
  await Api.addTx({ instrument_id: inst.provider_key, side: "BUY", order_date: env.day(-3), amount: 100 });
  const beforeRaw = env.localStorage.getItem("navpulse_local_v1");
  const beforeTx = Api.state.transactions.length;
  await expectReject(
    Api.addTx({ instrument_id: inst.provider_key, side: "SELL", order_date: env.day(-1), amount: 150 }),
    /取出金额超过当日可用余额/
  );
  assert.strictEqual(Api.state.transactions.length, beforeTx, "超额取款失败后 transactions 不能新增");
  assert.strictEqual(Api.state.balances.length, 0, "余额型记账绝不写 balances");
  assert.strictEqual(env.localStorage.getItem("navpulse_local_v1"), beforeRaw, "拒绝后 localStorage 完全未变");

  // 同日还有一笔更大余额把净额拉平也不行：当日结束余额必须非负
  await expectReject(
    Api.addTx({ instrument_id: inst.provider_key, side: "SELL", order_date: env.day(-3), amount: 120 }),
    /取出金额超过当日可用余额/
  );
  // 合法赎回 100 成功，且 field 为 amount / net_amount、shares=null
  const ok = await Api.addTx({ instrument_id: inst.provider_key, side: "SELL", order_date: env.day(-2), amount: 100 });
  assert.strictEqual(ok.transaction.side, "SELL");
  assert.strictEqual(ok.transaction.status, "confirmed");
  assert.strictEqual(ok.transaction.amount, 100);
  assert.strictEqual(ok.transaction.net_amount, 100);
  assert.strictEqual(ok.transaction.shares, null);
  assert.strictEqual(ok.transaction.nav, null);
});

scenario("03 删除与恢复余额型交易：市值归零与精确恢复不翻倍（契约6、四.3）", async () => {
  const env = await makeEnv();
  const { Api } = env;
  const inst = await balanceBasedInst(env, "BAL002", "余额理财二号");
  const added = await Api.addTx({ instrument_id: inst.provider_key, side: "BUY", order_date: env.day(-4), amount: 1000 });
  let ov = await Api.getOverview();
  assert.strictEqual(ov.totals.confirmed_market_value, 1000);
  assert.strictEqual(ov.positions[0].market_value, 1000);
  assert.strictEqual(Api.state.balances.length, 0);

  await Api.deleteTx(added.transaction.id);
  ov = await Api.getOverview();
  assert.strictEqual(ov.totals.confirmed_market_value, 0, "删掉唯一存款交易后余额市值应归零，不靠 BalanceSnapshot");
  assert.strictEqual(ov.positions.length, 0);

  await Api.restoreDeletedTx(added.transaction);
  ov = await Api.getOverview();
  assert.strictEqual(ov.totals.confirmed_market_value, 1000);
  assert.strictEqual(ov.positions.length, 1);
  assert.strictEqual(Api.state.transactions.length, 1);
  assert.strictEqual(Api.state.balances.length, 0);

  // 显式手工快照 addBalance 与流水共存时按契约校准差额，且删除流水不动手工快照
  await Api.addBalance({ instrument_id: inst.provider_key, balance: 1200, snapshot_date: env.day(-1), account_id: added.transaction.account_id });
  ov = await Api.getOverview();
  assert.strictEqual(ov.totals.confirmed_market_value, 1200);
  assert.strictEqual(Api.state.balances.length, 1);
});

scenario("04 历史日期补录重放：先存后补，锚点市值自动更新（契约3、四.4）", async () => {
  const env = await makeEnv();
  const { Api } = env;
  const inst = await balanceBasedInst(env, "BAL003", "余额理财三号");
  const d1 = env.day(-2), d2 = env.day(-1);
  await Api.addTx({ instrument_id: inst.provider_key, side: "BUY", order_date: d2, amount: 100 });
  await Api.addTx({ instrument_id: inst.provider_key, side: "BUY", order_date: d1, amount: 50 });
  const start = env.day(-10);
  const ovD2 = await Api.getOverview(start, d2);
  assert.strictEqual(ovD2.totals.confirmed_market_value, 150);
  assert.strictEqual(ovD2.positions[0].market_value, 150);
  const ovD1 = await Api.getOverview(start, d1);
  assert.strictEqual(ovD1.totals.confirmed_market_value, 50, "历史锚点只重放锚点及以前的流水");
  assert.strictEqual(Api.state.balances.length, 0);
});

scenario("05 多账户余额隔离：同产品不同账户互不争用余额（契约3、四.5）", async () => {
  const env = await makeEnv();
  const { Api } = env;
  const inst = await balanceBasedInst(env, "BAL004", "多账户理财");
  const a = await Api.addAccount({ name: "账户甲A", channel_org: "渠道甲" });
  const b = await Api.addAccount({ name: "账户乙B", channel_org: "渠道乙" });
  const d1 = env.day(-5), d2 = env.day(-2);
  await Api.addTx({ instrument_id: inst.provider_key, account_id: a.id, channel_org: a.channel_org, side: "BUY", order_date: d1, amount: 100 });
  await Api.addTx({ instrument_id: inst.provider_key, account_id: b.id, channel_org: b.channel_org, side: "BUY", order_date: d1, amount: 50 });
  let ov = await Api.getOverview(env.day(-10), env.today());
  assert.strictEqual(ov.positions.length, 2, "两个账户各生成一条 position");
  const pA = ov.positions.find((p) => p.account_id === a.id);
  const pB = ov.positions.find((p) => p.account_id === b.id);
  assert.strictEqual(pA.market_value, 100);
  assert.strictEqual(pB.market_value, 50);
  assert.strictEqual(ov.totals.confirmed_market_value, 150);

  await Api.addTx({ instrument_id: inst.provider_key, account_id: a.id, side: "SELL", order_date: d2, amount: 30 });
  ov = await Api.getOverview(env.day(-10), env.today());
  assert.strictEqual(ov.positions.find((p) => p.account_id === a.id).market_value, 70);
  assert.strictEqual(ov.positions.find((p) => p.account_id === b.id).market_value, 50, "A 账户赎回不能扣 B 账户余额");
});

scenario("06 同名不同份额 preferredKey 精确选择：点 J 不加成 K（契约11、四.6）", async () => {
  const env = await makeEnv();
  const { Api } = env;
  const s = await Api.searchUnified("同名理财A");
  const candJ = s.items.find((x) => x.code_label === "QQ2696J");
  const candK = s.items.find((x) => x.code_label === "QQ2696K");
  assert.ok(candJ && candK && candJ.provider_key !== candK.provider_key, "目录里两个同名不同代码份额应分别出现");

  // 模拟 addCandidate 传 provider_key 给 quickAdd 第三参
  const r = await Api.quickAdd(candJ.title, "中银渠道", candJ.provider_key);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.added.share_code, "QQ2696J");
  assert.strictEqual(r.added.provider_key, "bocwm:QQ2696J");
  const extraJ = Api.state.instruments_extra.find((i) => i.provider_key === "bocwm:QQ2696J");
  assert.ok(extraJ, "不在快照池的目录项也应写入 instruments_extra");
  assert.strictEqual(extraJ.share_code, "QQ2696J", "share_code 必须是份额代码而非中文长名称");
  assert.ok(!Api.state.instruments_extra.some((i) => i.provider_key === "bocwm:QQ2696K"), "绝不能误加 QQ2696K");
  assert.ok(Api.state.watchlist.includes("bocwm:QQ2696J"));
  assert.ok(!Api.state.watchlist.includes("bocwm:QQ2696K"));

  // 已在快照池里的产品给 preferredKey 时只进自选，不乱建 extra
  const rSnap = await Api.quickAdd("000198", "", "fund:000198");
  assert.strictEqual(rSnap.ok, true);
  assert.ok(Api.state.watchlist.includes("fund:000198"));
});

scenario("07 CSV 双引号/千分位/英文方向 SELL 与备注内逗号解析（契约9、四.7）", async () => {
  const env = await makeEnv();
  const { Api } = env;
  const d1 = env.day(-4), d2 = env.day(-2);
  const csv = [
    "代码,产品名称,方向,申请日,确认日,金额,份额,净值,手续费,备注",
    `000199,货币宝A,BUY,${d1},${d1},"5,000",,,0,"本金,含费"`,
    `000199,货币宝A,"sell",${d2},${d2},"1,000",,,0,"手续费,含税"`,
    `000199,货币宝A,申购,${d2},${d2},200,,,0,"含""引号""与\n换行"`,
  ].join("\r\n");
  const res = await Api.importCsv(csv, null);
  assert.strictEqual(res.ok, true, "合法 CSV 不应有 errors: " + JSON.stringify(res.errors));
  assert.strictEqual(res.imported, 3);
  assert.strictEqual(res.skipped, 0);
  const txs = Api.state.transactions.slice().sort((a, b) => a.id - b.id);
  assert.strictEqual(txs.length, 3);
  assert.strictEqual(txs[0].amount, 5000);
  assert.strictEqual(txs[0].net_amount, 5000);
  assert.strictEqual(txs[1].side, "SELL", '英文 "sell" 必须识别为卖出，不能落成 BUY');
  assert.strictEqual(txs[1].amount, 1000);
  assert.strictEqual(txs[1].note, "手续费,含税");
  assert.ok(txs.every((t) => t.instrument_id === "fund:000199"), "CSV 代码 000199 命中公开快照货币基金");
  assert.strictEqual(txs[2].note, '含"引号"与\n换行', "双引号转义 \"\" 与引号内换行必须正确还原");
  const ov = await Api.getOverview(env.day(-10), env.today());
  assert.strictEqual(ov.totals.confirmed_market_value, 4200, "5000 买入 - 1000 卖出 + 200 买入 = 4200");
  const csvAccs = Api.state.accounts.filter((a) => a.name === "CSV 导入账户");
  assert.strictEqual(csvAccs.length, 1, "默认自动创建且复用同一个 CSV 导入账户");

  // 指定已存在账户
  const customAcc = await Api.addAccount({ name: "指定导入户", channel_org: "指定渠道" });
  const res2 = await Api.importCsv("代码,方向,申请日,金额,净值\n000199,BUY," + d2 + ",300,1", customAcc.id);
  assert.strictEqual(res2.imported, 1);
  assert.strictEqual(Api.state.transactions[Api.state.transactions.length - 1].account_id, customAcc.id);

  // 不存在 accountId 回退默认 CSV 导入账户
  const res3 = await Api.importCsv("代码,方向,申请日,金额,净值\n000199,BUY," + d2 + ",310,1", 987654);
  assert.strictEqual(res3.imported, 1);
  const fallbackAcc = Api.state.accounts.find((a) => a.name === "CSV 导入账户");
  assert.strictEqual(Api.state.transactions[Api.state.transactions.length - 1].account_id, fallbackAcc.id);
});

scenario("08 CSV 同日同额两笔都入账、重复导入幂等跳过 2 笔（契约9、四.8）", async () => {
  const env = await makeEnv();
  const { Api } = env;
  const d = env.day(-3);
  const line = `000198,沪深300联接A,买入,${d},${d},1000,1000,1,0,定投`;
  const csv = "代码,产品名称,方向,申请日,确认日,金额,份额,净值,手续费,备注\n" + line + "\n" + line + "\n";
  const r1 = await Api.importCsv(csv, null);
  assert.deepStrictEqual(plain({ imported: r1.imported, skipped: r1.skipped, ok: r1.ok }), { imported: 2, skipped: 0, ok: true });
  assert.strictEqual(Api.state.transactions.length, 2, "同一 CSV 内两笔相同 1000 元真实交易都应保留");
  const refs = Api.state.transactions.map((t) => t.external_ref).sort();
  assert.notStrictEqual(refs[0], refs[1]);
  assert.ok(refs[0].endsWith(":0") && refs[1].endsWith(":1"), "第 k 次出现拼入 external_ref 后缀");

  const r2 = await Api.importCsv(csv, null);
  assert.strictEqual(r2.imported, 0);
  assert.strictEqual(r2.skipped, 2);
  assert.strictEqual(r2.skipped_duplicates, 2);
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(Api.state.transactions.length, 2, "重复导入同一 CSV 不得新增交易");
});

scenario("09 CSV 坏行回报精确行号、回滚孤儿产品与部分成功", async () => {
  const env = await makeEnv();
  const { Api } = env;
  const d = env.day(-4);
  const csv = [
    "代码,产品名称,方向,申请日,确认日,金额,份额,净值,备注",
    `QQ2696J,同名理财A,BUY,${d},${d},1050,1000,1.05,好行`,
    `NEW999,失败新产品,BUY,${d},${d},abc,100,1,坏金额`,
    `QQ2696J,同名理财方向,FOOBAR,${d},${d},100,100,1,坏方向`,
  ].join("\n");
  const res = await Api.importCsv(csv, null);
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.imported, 1);
  assert.strictEqual(res.errors.length, 2);
  assert.strictEqual(res.errors[0].row, 3);
  assert.ok(res.errors[0].reason.length > 0);
  assert.strictEqual(res.errors[1].row, 4);
  assert.ok(/方向/.test(res.errors[1].reason));
  assert.ok(Api.state.instruments_extra.some((x) => x.share_code === "QQ2696J" && x.instruments_extra === undefined));
  assert.ok(!Api.state.instruments_extra.some((x) => x.share_code === "NEW999"), "失败行新建的产品必须回滚，不留孤儿 instruments_extra");
  assert.strictEqual(Api.state.transactions.length, 1, "只有好行进账本");
  assert.strictEqual(Api.state.transactions[0].note, "好行");

  // 新代码直接 SELL 超卖也应回滚该产品
  const csv2 = `代码,方向,申请日,确认日,金额,份额,净值\nQQ9999,SELL,${d},${d},100,100,1`;
  const res2 = await Api.importCsv(csv2, null);
  assert.strictEqual(res2.imported, 0);
  assert.strictEqual(res2.errors.length, 1);
  assert.ok(/超过/.test(res2.errors[0].reason));
  assert.ok(!Api.state.instruments_extra.some((x) => x.share_code === "QQ9999"));
});

scenario("10 静态设置白名单与备份剔除外部密钥（契约12、四.9）", async () => {
  const env = await makeEnv();
  const { Api } = env;
  await Api.saveSettings({
    notify_channel: "email", theme: "dark", color_scheme: "cn",
    smtp_pass: "smtp_secret_xyz", smtp_host: "smtp.secret.example", smtp_user: "me@x.com",
    wework_webhook: "https://qyapi.weixin.qq.com/hook_secret_abc", ntfy_url: "https://ntfy.secret.example/topic",
  });
  const raw = env.localStorage.getItem("navpulse_local_v1");
  assert.ok(raw.indexOf("smtp_secret_xyz") === -1);
  assert.ok(raw.indexOf("hook_secret_abc") === -1);
  assert.ok(raw.indexOf("ntfy.secret.example") === -1);
  assert.ok(raw.indexOf("smtp_host") === -1);
  const s = await Api.getSettings();
  assert.deepStrictEqual(plain(s), { theme: "dark", color_scheme: "cn", notify_channel: "inapp" }, "静态强制 notify_channel=inapp 且不返回密钥键");

  // 即使 localStorage 被预注入脏 settings，exportBackup 也清洗
  const poisoned = JSON.parse(raw);
  poisoned.settings.smtp_pass = "poison_smtp_777";
  poisoned.settings.wework_webhook = "https://poison_webhook_888";
  env.localStorage.setItem("navpulse_local_v1", JSON.stringify(poisoned));
  await Api.getSettings();
  await Api.saveSettings({ theme: "light" });
  assert.ok(env.localStorage.getItem("navpulse_local_v1").indexOf("poison_smtp_777") === -1, "saveSettings 后旧脏密钥被清除");

  const b = await Api.exportBackup();
  const bStr = JSON.stringify(b);
  assert.ok(bStr.indexOf("poison_webhook_888") === -1);
  assert.deepStrictEqual(Object.keys(b.local.settings).sort(), ["color_scheme", "notify_channel", "theme"]);
  const afterImport = await Api.importBackup(JSON.parse(JSON.stringify(b).replace('"light"', '"light"').replace(/"settings":\{[^}]*\}/, '"settings":{"smtp_pass":"inj_999","theme":"dark"}')));
  assert.strictEqual(afterImport.ok, true);
  assert.ok(env.localStorage.getItem("navpulse_local_v1").indexOf("inj_999") === -1, "导入备份也不能把外部密钥写进静态存储");
});

scenario("11 多标签防覆盖：写前重读 localStorage 合并 + storage 事件同步（契约8、四.10）", async () => {
  const env = await makeEnv();
  const { Api } = env;
  await Api.addTx({ instrument_id: "fund:000198", side: "BUY", order_date: env.day(-2), amount: 1000, nav: 1, channel_org: "本页渠道" });
  assert.ok(Api.state._rev >= 1);

  // 模拟另一标签页直接改 localStorage（本页内存 state 尚未更新）
  const otherRaw = JSON.parse(env.localStorage.getItem("navpulse_local_v1"));
  otherRaw.transactions.push({
    id: 77777, account_id: otherRaw.accounts[0] ? otherRaw.accounts[0].id : 1, instrument_id: "fund:000198",
    side: "BUY", status: "confirmed", order_date: env.day(-1), confirm_date: env.day(-1), amount: 222,
    shares: 222, nav: 1, fee: 0, net_amount: 222, external_ref: "from-other-tab", is_transfer: false, note: "另一标签页写入",
  });
  otherRaw._rev = 50;
  env.localStorage.setItem("navpulse_local_v1", JSON.stringify(otherRaw));

  // 本页再写一笔或加自选，不能把另一标签页写入的交易覆盖掉
  await Api.addTx({ instrument_id: "fund:000199", side: "BUY", order_date: env.day(-1), amount: 66, channel_org: "本页渠道" });
  const afterRaw = JSON.parse(env.localStorage.getItem("navpulse_local_v1"));
  assert.ok(afterRaw.transactions.some((t) => t.external_ref === "from-other-tab"), "另一标签页的交易必须仍然存在");
  assert.strictEqual(afterRaw.transactions.filter((t) => t.instrument_id === "fund:000199").length, 1);
  assert.ok(afterRaw._rev > 50, "每次变更递增 _rev");

  // storage 事件触发内存重读
  const syncJson = JSON.parse(env.localStorage.getItem("navpulse_local_v1"));
  syncJson.watchlist.push("fund:000198");
  env.localStorage.setItem("navpulse_local_v1", JSON.stringify(syncJson));
  (env.listeners.storage || []).forEach((fn) => fn({ key: "navpulse_local_v1" }));
  assert.ok(Api.state.watchlist.includes("fund:000198"), "storage 事件后 this.state 应从 localStorage 重读");
  (env.listeners.storage || []).forEach((fn) => fn({ key: "unrelated_key" }));
});

scenario("12 七日年化反推日均万份收益公式互逆（契约20、四.11）", async () => {
  const { Domain } = await makeEnv();
  const target7d = 2.0;
  const targetW = (Math.pow(1 + target7d / 100, 1 / 365) - 1) * 10000;
  assert.ok(Math.abs(targetW - 0.543) < 0.001, "2.0% 年化反推万份收益应约 0.543，实际 " + targetW);
  const arr = [targetW, targetW, targetW, targetW, targetW, targetW, targetW];
  const back = Domain.wanshouTo7dPct(arr);
  assert.ok(Math.abs(back - target7d) < 0.001, "反推值喂回 wanshouTo7dPct 应约等于 2.0%，实际 " + back);
});

scenario("13 resolveConfirmedFields 全分支舍入与参数校验（契约1、四.12）", async () => {
  const { Domain } = await makeEnv();
  const b1 = Domain.resolveConfirmedFields("BUY", 1000, null, 1.0234, 1);
  const sh1 = r2(Math.max(0, 1000 - 1) / 1.0234);
  assert.strictEqual(b1.shares, r4(sh1));
  assert.strictEqual(b1.shares, sh1);
  assert.strictEqual(b1.net_amount, 1000);
  assert.strictEqual(b1.nav, 1.0234);

  const b2 = Domain.resolveConfirmedFields("BUY", undefined, 12.3456, 2, 1);
  assert.strictEqual(b2.shares, 12.3456);
  assert.strictEqual(b2.net_amount, r2(12.3456 * 2 + 1));

  const s1 = Domain.resolveConfirmedFields("SELL", 500, undefined, 1.0234, 1);
  const shS = r4(500 / 1.0234);
  assert.strictEqual(s1.shares, shS);
  assert.strictEqual(s1.net_amount, Math.max(0, r2(shS * 1.0234 - 1)));
  assert.strictEqual(s1.nav, 1.0234);

  const s2 = Domain.resolveConfirmedFields("SELL", 999, 10, 2, 0.5);
  assert.strictEqual(s2.shares, 10);
  assert.strictEqual(s2.net_amount, r2(10 * 2 - 0.5), "SELL 给份额时 net_amount = shares*nav-fee 而非 amount");

  assert.deepStrictEqual(plain(Domain.resolveConfirmedFields("DIVIDEND", 66.666, null, null, 0)), { shares: 0, net_amount: 66.67, nav: null });
  for (const bad of [
    ["BUY", 100, null, 0, 0], ["BUY", 100, null, -1, 0], ["SELL", 100, null, 0, 0],
    ["BUY", null, null, 1.0, 0], ["BUY", -10, null, 1.0, 0], ["SELL", null, 0, 1.0, 0],
    ["DIVIDEND", 0, null, null, 0], ["DIVIDEND", -3, null, null, 0], ["DIVIDEND", "", null, null, 0],
  ]) {
    assert.throws(() => Domain.resolveConfirmedFields.apply(null, bad), /./, "非法参数应 throw: " + JSON.stringify(bad));
  }
});

scenario("14 checkNoOversell 按 (confirm_date, String(id)) 排序与账户隔离（契约2、四.13）", async () => {
  const { Domain } = await makeEnv();
  const d1 = "2026-12-10", d2 = "2026-12-12", d0 = "2026-12-08";
  const base = { instrument_id: "fund:X", account_id: 1, status: "confirmed", confirm_date: d1 };
  const exist = [
    Object.assign({}, base, { id: "10", side: "BUY", shares: 100, net_amount: 100 }),
    Object.assign({}, base, { id: "2", side: "SELL", shares: 60, net_amount: 60 }),
  ];
  // String('10') < String('2')，同日先买 100 再卖 60 → 剩 40；再卖 60 第二笔超卖
  assert.deepStrictEqual(plain(Domain.checkNoOversell(exist, Object.assign({}, base, { id: "11", confirm_date: d2, side: "SELL", shares: 40 }))), { ok: true });
  const bad = Domain.checkNoOversell(exist, Object.assign({}, base, { id: "12", confirm_date: d2, side: "SELL", shares: 60 }));
  assert.strictEqual(bad.ok, false);
  assert.ok(/卖出份额超过当时可用持仓/.test(bad.message));
  // 候选发生在 BUY 之前也判超卖（日期排序生效）
  assert.strictEqual(Domain.checkNoOversell(exist, Object.assign({}, base, { id: "13", confirm_date: d0, side: "SELL", shares: 1 })).ok, false);
  // 其他账户/其他产品不继承 account 1 的持仓：在 account 2 或 fund:OTHER 卖 50 仍因 0 可用而超卖
  assert.strictEqual(Domain.checkNoOversell(exist, Object.assign({}, base, { account_id: 2, confirm_date: d2, side: "SELL", shares: 50 })).ok, false);
  assert.strictEqual(Domain.checkNoOversell(exist, Object.assign({}, base, { instrument_id: "fund:OTHER", confirm_date: d2, side: "SELL", shares: 50 })).ok, false);
});

scenario("15 额度规则语义：quota_status_ok 忽略操作符、过期跳过；quota_amount_gte 跳过 null（契约4、四.12）", async () => {
  const { Domain } = await makeEnv();
  const now = "2027-01-01T12:00:00";
  const inst = { id: "bocwm:Q1", provider_key: "bocwm:Q1", name: "测试理财", unit_kind: "nav", asset_type: "bank_wealth", price_map: { "2026-12-31": 1.0 }, income_map: {} };
  const fresh = "2027-01-01T11:40:00", stale = "2027-01-01T10:00:00";
  const quotas = [
    { instrument_id: "bocwm:Q1", channel: "渠道可买", status: "available", quota_amount: null, captured_at: fresh, ttl_minutes: 60 },
    { instrument_id: "bocwm:Q1", channel: "渠道充足", status: "ample", quota_amount: 0, captured_at: fresh, ttl_minutes: 60 },
    { instrument_id: "bocwm:Q1", channel: "渠道售罄", status: "sold_out", quota_amount: 50000, captured_at: fresh, ttl_minutes: 60 },
    { instrument_id: "bocwm:Q1", channel: "渠道限额", status: "limited", quota_amount: 20000, captured_at: fresh, ttl_minutes: 60 },
    { instrument_id: "bocwm:Q1", channel: "渠道过期", status: "available", quota_amount: 999999, captured_at: stale, ttl_minutes: 60 },
    { instrument_id: "bocwm:Q1", channel: "渠道金额达标", status: "sold_out", quota_amount: 20000, captured_at: fresh, ttl_minutes: 60 },
  ];
  const pres = { anchor_date: "2026-12-31", positions: [] };
  const rules = [
    { id: 1, enabled: true, metric: "quota_status_ok", operator: "lt", threshold: 0, instrument_id: "bocwm:Q1" },
    { id: 2, enabled: true, metric: "quota_amount_gte", operator: "gte", threshold: 10000, instrument_id: "bocwm:Q1" },
    { id: 3, enabled: false, metric: "quota_status_ok", operator: "eq", threshold: 1, instrument_id: "bocwm:Q1" },
  ];
  const hits = Domain.evaluateRules({ instruments: [inst], quotas, rules, now }, pres, now);
  const h1 = hits.filter((h) => h.rule_id === 1);
  assert.strictEqual(h1.length, 2, "operator='lt' 也不可误伤 quota_status_ok，只触发 available/ample 且在有效期内");
  assert.ok(h1.some((h) => h.dedup_suffix.indexOf("渠道可买") >= 0));
  assert.ok(h1.some((h) => h.dedup_suffix.indexOf("渠道充足") >= 0));
  const h2 = hits.filter((h) => h.rule_id === 2);
  assert.strictEqual(h2.length, 3, "quota_amount_gte 命中所有新鲜且 >=10000 的渠道（50000/20000/20000），跳过 null 与过期");
  assert.ok(!h2.some((h) => h.dedup_suffix.indexOf("渠道过期") >= 0));
  assert.ok(h2.some((h) => h.dedup_suffix.indexOf("渠道限额") >= 0));
  assert.ok(!hits.some((h) => h.rule_id === 3), "enabled=false 规则不触发");
});

scenario("16 refOf 按 live/snapshot 模式返回正确主键与引用（契约5）", async () => {
  const env = await makeEnv();
  const { Api } = env;
  Api.mode = "live";
  assert.strictEqual(Api.refOf({ db_id: 5, id: 99, provider_key: "fund:000198" }), 5);
  assert.strictEqual(Api.refOf({ id: "12", provider_key: "fund:000198" }), 12);
  assert.strictEqual(Api.refOf({ id: 7, instrument_id: "34", side: "BUY" }), 34, "live 交易对象优先 instrument_id 数字键");
  assert.strictEqual(Api.refOf({ id: "88", side: "BUY", instrument_id: "fund:000198" }), 88, "instrument_id 非数字时回退数字 id");
  Api.mode = "snapshot";
  assert.strictEqual(Api.refOf({ id: 5, provider_key: "fund:000198" }), "fund:000198");
  assert.strictEqual(Api.refOf({ instrument_key: "fund:K", id: 1 }), "fund:K");
});

scenario("17 份额型 addTx 金额反算份额与 confirmTx 同步更新 amount（契约6）", async () => {
  const env = await makeEnv();
  const { Api, Domain } = env;
  const p1 = await Api.addTx({ instrument_id: "fund:000198", side: "BUY", order_date: env.day(-6), confirm_date: env.day(-5), amount: 1000, nav: 2.5, fee: 1, channel_org: "份额渠道" });
  const t1 = p1.transaction;
  assert.strictEqual(t1.status, "confirmed");
  const expB = Domain.resolveConfirmedFields("BUY", 1000, null, 2.5, 1);
  assert.strictEqual(t1.shares, expB.shares);
  assert.strictEqual(t1.net_amount, 1000);

  // 留空净值的申购为 pending，confirmTx 只给净值即可确认且金额同步
  const pend = await Api.addTx({ instrument_id: "fund:000198", side: "BUY", order_date: env.day(-2), amount: 2000, channel_org: "份额渠道" });
  assert.strictEqual(pend.transaction.status, "pending");
  assert.ok(pend.transaction.expected_confirm_date >= pend.transaction.order_date);
  const conf = await Api.confirmTx(pend.transaction.id, { nav: 1.25, amount: 1600, confirm_date: env.day(-1) });
  assert.strictEqual(conf.status, "confirmed");
  assert.strictEqual(conf.amount, 1600, "用户改 amount 时 tx.amount 必须同步更新");
  assert.strictEqual(conf.net_amount, 1600);
  assert.strictEqual(conf.shares, r2(1600 / 1.25));
  assert.strictEqual(conf.confirm_date, env.day(-1));

  const div = await Api.addTx({ instrument_id: "fund:000198", side: "DIVIDEND", order_date: env.day(-1), amount: 25.5, channel_org: "份额渠道" });
  assert.strictEqual(div.transaction.status, "confirmed");
  assert.strictEqual(div.transaction.shares, 0);
  assert.strictEqual(div.transaction.net_amount, 25.5);
});

scenario("18 confirmTx 超卖拒绝后原 pending 流水不变、备份恢复备份幂等（契约6、8）", async () => {
  const env = await makeEnv();
  const { Api } = env;
  await Api.addTx({ instrument_id: "fund:000198", side: "BUY", order_date: env.day(-10), confirm_date: env.day(-10), amount: 100, shares: 100, nav: 1, channel_org: "超卖渠道" });
  const ps = await Api.addTx({ instrument_id: "fund:000198", side: "SELL", order_date: env.day(-3), shares: 80, channel_org: "超卖渠道" });
  assert.strictEqual(ps.transaction.status, "pending");
  // 另有一笔已确认赎回 60，使该 pending 确认时只剩 40 可用
  await Api.addTx({ instrument_id: "fund:000198", side: "SELL", order_date: env.day(-4), confirm_date: env.day(-4), amount: 60, shares: 60, nav: 1, channel_org: "超卖渠道" });
  const rawBefore = env.localStorage.getItem("navpulse_local_v1");
  await expectReject(Api.confirmTx(ps.transaction.id, { nav: 1.1, confirm_date: env.day(-2) }), /超过当时可用持仓/);
  assert.strictEqual(env.localStorage.getItem("navpulse_local_v1"), rawBefore, "confirmTx 失败回滚 localStorage");
  const stillPend = Api.state.transactions.find((t) => t.id === ps.transaction.id);
  assert.strictEqual(stillPend.status, "pending");
  await expectReject(Api.confirmTx(9999999, { nav: 1 }), /流水不存在/);

  // 非 confirmed 状态流水恢复时保留原状态字段（如 cancelled/pending）
  const snap = plain(ps.transaction);
  snap.status = "cancelled";
  snap.external_ref = "restore-cancelled";
  const rr = await Api.restoreDeletedTx(snap);
  assert.strictEqual(rr.transaction.status, "cancelled");
  assert.strictEqual(rr.transaction.external_ref, "restore-cancelled");
});

scenario("19 静态 addInstrument 真正手动建档：同名不同代码不串、不转发 quickAdd（契约10）", async () => {
  const env = await makeEnv();
  const { Api } = env;
  const p1 = await Api.addInstrument({ name: "同名债基", share_code: "MAN001", asset_type: "fund", unit_kind: "nav", channel_org: "银行X" });
  const p2 = await Api.addInstrument({ name: "同名债基", share_code: "MAN002", asset_type: "fund", unit_kind: "nav", channel_org: "银行Y" });
  assert.ok(p1.provider_key !== p2.provider_key);
  assert.strictEqual(p1.name, "同名债基");
  assert.strictEqual(p1.share_code, "MAN001");
  assert.strictEqual(p1.asset_type, "fund");
  assert.ok(/^manual:MAN001:\d+$/.test(p1.provider_key), "provider_key 符合 manual:code:next_id，实际 " + p1.provider_key);
  assert.ok(Api.state.watchlist.includes(p1.provider_key) && Api.state.watchlist.includes(p2.provider_key), "默认加入自选");

  // 显式 p.provider_key 优先
  const p3 = await Api.addInstrument({ provider_key: "fund:009999", name: "指定键基金", share_code: "009999", fund_code: "009999", watchlisted: false });
  assert.strictEqual(p3.provider_key, "fund:009999");
  assert.ok(!Api.state.watchlist.includes("fund:009999"), "watchlisted=false 不加自选");

  const list = await Api.listInstruments();
  const got1 = list.find((i) => i.provider_key === p1.provider_key);
  const got2 = list.find((i) => i.provider_key === p2.provider_key);
  assert.ok(got1 && got2 && got1.share_code === "MAN001" && got2.share_code === "MAN002");
  assert.ok(got1.metrics && Object.prototype.hasOwnProperty.call(got1.metrics, "as_of"));
});

scenario("20 公开快照行情优先于本地旧副本，custom_navs 只覆盖明确补录日期（契约13）", async () => {
  const env = await makeEnv();
  const { Api, Domain } = env;
  const d0 = env.day(-2), d1 = env.day(-1), dOld = env.day(-60);
  const snapItem = env.Api.snapshot.instruments.find((i) => i.provider_key === "fund:000198");
  const snapNavD0 = snapItem.series.find((s) => s.date === d0).unit_nav;
  assert.ok(snapNavD0);

  // 往 instruments_extra 塞同 provider_key 的旧副本价格
  const st = plain(Api.state);
  st.instruments_extra.push({
    provider_key: "fund:000198", id: "fund:000198", share_code: "000198", name: "沪深300联接A",
    unit_kind: "nav", asset_type: "fund", price_map: { [d0]: 99.99, [dOld]: 0.88 }, income_map: {},
  });
  env.localStorage.setItem("navpulse_local_v1", JSON.stringify(st));
  Api.state = Api._loadLocal();

  const gs1 = await Api.getSeries("fund:000198");
  assert.strictEqual(gs1.series.find((s) => s.date === d0).unit_nav, snapNavD0, "公开快照 price_map 必须优先于本地旧副本同日期价格");
  assert.strictEqual(gs1.series.find((s) => s.date === dOld).unit_nav, 0.88, "快照缺失的历史日期可由本地副本补齐");

  await Api.manualNavUpsert("fund:000198", d0, 3.21);
  const gs2 = await Api.getSeries("fund:000198");
  assert.strictEqual(gs2.series.find((s) => s.date === d0).unit_nav, 3.21, "明确补录日期由 custom_navs 覆盖");
  assert.strictEqual(gs2.series.find((s) => s.date === d1).unit_nav, snapItem.series.find((s) => s.date === d1).unit_nav, "未补录日期仍保持快照净值");
  assert.ok(typeof Domain.computeInstrumentMetrics(gs2.instrument, env.today()).as_of === "string");
});

scenario("21 静态 syncWatchlist 带 ?t= 重新拉取公开快照并刷新自选行情（契约13）", async () => {
  const env = await makeEnv();
  const { Api } = env;
  await Api.quickAdd("000198", "", "fund:000198");
  const nextSnap = plain(env.snapHolder.current);
  const lastIdx = nextSnap.instruments[0].series.length - 1;
  nextSnap.instruments[0].series[lastIdx].unit_nav = 7.6543;
  env.snapHolder.current = nextSnap;
  const res = await Api.syncWatchlist();
  assert.strictEqual(res.ok, true);
  assert.ok(env.fetchCalls.some((c) => c.url.indexOf("data/snapshot.json?t=") === 0), "syncWatchlist 必须请求带时间戳的 data/snapshot.json");
  assert.strictEqual(Api.snapshot.instruments[0].series[lastIdx].unit_nav, 7.6543, "this.snapshot 已更新为新快照");
  const gs = await Api.getSeries("fund:000198");
  assert.strictEqual(gs.series[gs.series.length - 1].unit_nav, 7.6543);
});

scenario("22 seedDemo 固定演示账户与真实份额、幂等、clearDemo 只删 is_demo（契约14、三.26）", async () => {
  const env = await makeEnv();
  const { Api } = env;
  // 预存用户自己的交易、手工余额快照、额度与规则
  await Api.addAccount({ name: "用户真实账户", channel_org: "真实银行" });
  await Api.addTx({ instrument_id: "fund:000198", side: "BUY", order_date: env.day(-15), confirm_date: env.day(-15), amount: 500, shares: 500, nav: 1, channel_org: "真实银行" });
  await Api.addBalance({ instrument_id: "fund:000199", balance: 888, snapshot_date: env.day(-5), account_id: Api.state.accounts[0].id });
  await Api.addQuota({ instrument_id: "fund:000198", channel: "真实银行", status: "available", quota_amount: 500 });

  const r1 = await Api.seedDemo();
  assert.strictEqual(r1.ok, true);
  const demoAccs = Api.state.accounts.filter((a) => a.name.indexOf("演示·") === 0);
  assert.strictEqual(demoAccs.length, 3, "创建固定 3 个演示账户");
  const demoTxs = Api.state.transactions.filter((t) => t.is_demo === true);
  assert.strictEqual(demoTxs.length, 2);
  assert.ok(demoTxs.some((t) => t.status === "confirmed" && t.shares > 0), "演示买入有真实份额");
  assert.ok(demoTxs.some((t) => t.status === "pending"), "保留一笔今日在途申购");
  assert.strictEqual(Api.state.balances.filter((b) => b.is_demo === true).length, 2);

  const counts = [Api.state.transactions.length, Api.state.balances.length, Api.state.accounts.length];
  const r2res = await Api.seedDemo();
  assert.strictEqual(r2res.already, true, "重复 seedDemo 幂等返回 already");
  assert.deepStrictEqual([Api.state.transactions.length, Api.state.balances.length, Api.state.accounts.length], counts);

  const ovWithDemo = await Api.getOverview();
  assert.ok(ovWithDemo.positions.some((p) => p.in_transit > 0), "演示账本在途可在 overview 查到");

  await Api.clearDemo();
  assert.strictEqual(Api.state.transactions.filter((t) => t.is_demo === true).length, 0);
  assert.strictEqual(Api.state.balances.filter((b) => b.is_demo === true).length, 0);
  assert.strictEqual(Api.state.quotas.filter((q) => q.is_demo === true).length, 0);
  assert.strictEqual(Api.state.rules.filter((r) => r.is_demo === true).length, 0);
  assert.strictEqual(Api.state.accounts.filter((a) => a.name.indexOf("演示·") === 0).length, 0, "无引用的演示账户被移除");
  assert.strictEqual(Api.state.transactions.length, 1, "用户自己的交易保留");
  assert.strictEqual(Api.state.transactions[0].note, "");
  assert.strictEqual(Api.state.balances.length, 1, "用户手工 addBalance 快照保留");
  assert.strictEqual(Api.state.balances[0].balance, 888);
  assert.strictEqual(Api.state.quotas.length, 1, "用户自己的额度保留");
  assert.strictEqual(Api.state.accounts.some((a) => a.name === "用户真实账户"), true);
});

scenario("23 manualNavUpsert 自动确认到期在途单，超卖跳过并写 alert_event（契约14）", async () => {
  const env = await makeEnv();
  const { Api, Domain } = env;
  const inst = await Api.addInstrument({ name: "手动净值专测", share_code: "MNAV01", unit_kind: "nav", asset_type: "fund", confirm_t: 1, watchlisted: false });
  const pk = inst.provider_key;
  const accA = await Api.addAccount({ name: "自动确认买账户", channel_org: "手动净值渠道A" });
  const accB = await Api.addAccount({ name: "自动确认卖账户", channel_org: "手动净值渠道B" });
  const d0 = env.day(-30);
  await Api.manualNavUpsert(pk, d0, 1.0);
  // 账户 B 持仓 100，先录在途卖 80（不超卖），之后再确认一笔卖 60，使其确认时点可用份额只剩 40
  await Api.addTx({ instrument_id: pk, side: "BUY", order_date: d0, confirm_date: d0, shares: 100, nav: 1.0, amount: 100, account_id: accB.id, channel_org: accB.channel_org });

  const pOrd = env.day(-28);
  const pendBuy = await Api.addTx({ instrument_id: pk, side: "BUY", order_date: pOrd, amount: 450, account_id: accA.id, channel_org: accA.channel_org });
  const pendSell = await Api.addTx({ instrument_id: pk, side: "SELL", order_date: pOrd, shares: 80, account_id: accB.id, channel_org: accB.channel_org });
  assert.strictEqual(pendBuy.transaction.status, "pending");
  assert.strictEqual(pendSell.transaction.status, "pending");
  assert.strictEqual(pendSell.transaction.expected_confirm_date, pendBuy.transaction.expected_confirm_date);
  assert.ok(Domain.dparse(pendSell.transaction.expected_confirm_date) > Domain.dparse(d0));

  // 在 exp 之后、dNav 之前放一笔已确认卖出 60 → 届时剩余可确认持仓只有 40 < 80
  const d1 = env.day(-20);
  assert.ok(Domain.dparse(d1) > Domain.dparse(pendSell.transaction.expected_confirm_date));
  await Api.addTx({ instrument_id: pk, side: "SELL", order_date: d1, confirm_date: d1, shares: 60, nav: 1.0, amount: 60, account_id: accB.id, channel_org: accB.channel_org });

  const dNav = env.day(-15);
  const res = await Api.manualNavUpsert(pk, dNav, 1.5);
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.auto_confirmed, 1, "应自动确认 1 笔买入，跳过 1 笔超卖赎回");
  const txs = Api.state.transactions;
  const buyNow = txs.find((t) => t.id === pendBuy.transaction.id);
  const sellNow = txs.find((t) => t.id === pendSell.transaction.id);
  assert.strictEqual(buyNow.status, "confirmed");
  assert.strictEqual(buyNow.confirm_date, dNav);
  assert.strictEqual(buyNow.nav, 1.5);
  assert.strictEqual(buyNow.shares, r2(450 / 1.5));
  assert.strictEqual(sellNow.status, "pending", "超卖在途单必须保持 pending，绝不硬崩或强卖");
  const alerts = Api.state.alert_events.filter((a) => a.title === "自动确认跳过：超卖风险");
  assert.strictEqual(alerts.length, 1);
  assert.ok(alerts[0].message.indexOf(String(sellNow.id)) >= 0);
});

/* ---------- 二、domain.js 纯计算契约（与 Python calc_pure.py 对齐） ---------- */

function domainFixture(over) {
  const pm = {};
  for (let d = "2026-11-25"; d <= "2026-12-31"; d = addOneDay(d)) pm[d] = 1.0;
  function addOneDay(iso) {
    const t = Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10) + 1);
    return new Date(t).toISOString().slice(0, 10);
  }
  const base = {
    anchor_date: "2026-12-31",
    start_date: "2026-12-01",
    now: "2026-12-31T12:00:00",
    accounts: [{ id: 1, name: "甲账户", channel_org: "渠道甲" }, { id: 2, name: "乙账户", channel_org: "渠道乙" }],
    instruments: [
      { id: "fund:F1", asset_type: "fund", unit_kind: "nav", name: "基金F1", channel_org: "渠道甲", currency: "CNY", price_map: pm, income_map: {} },
      { id: "bal:B1", asset_type: "bank_wealth", unit_kind: "balance", name: "余额B1", channel_org: "渠道乙", currency: "CNY", price_map: {}, income_map: {} },
    ],
    transactions: [],
    balances: [],
    quotas: [],
    rules: [],
  };
  Object.assign(base, over || {});
  return base;
}

scenario("24 computePortfolio 锚点截断、cancelled 忽略、pending 在途与未来分组隔离（契约3）", () => {
  const Domain = requireDomainInNode();
  const data = domainFixture({
    transactions: [
      { id: 1, instrument_id: "fund:F1", account_id: 1, side: "BUY", status: "confirmed", confirm_date: "2026-11-15", shares: 100, net_amount: 100, amount: 100 },
      { id: 2, instrument_id: "fund:F1", account_id: 1, side: "BUY", status: "confirmed", confirm_date: "2026-12-10", shares: 50, net_amount: 50, amount: 50 },
      { id: 3, instrument_id: "fund:F1", account_id: 1, side: "BUY", status: "confirmed", confirm_date: "2027-01-02", shares: 999, net_amount: 999, amount: 999 },
      { id: 4, instrument_id: "fund:F1", account_id: 1, side: "BUY", status: "pending", order_date: "2026-12-30", confirm_date: null, amount: 200, net_amount: 200, shares: null },
      { id: 5, instrument_id: "fund:F1", account_id: 1, side: "BUY", status: "pending", order_date: "2027-01-01", confirm_date: null, amount: 500, net_amount: 500, shares: null },
      { id: 6, instrument_id: "fund:F1", account_id: 1, side: "BUY", status: "cancelled", confirm_date: "2026-12-12", shares: 888, net_amount: 888, amount: 888 },
      { id: 7, instrument_id: "fund:FUT", account_id: 1, side: "BUY", status: "pending", order_date: "2027-01-05", amount: 777, net_amount: 777 },
    ],
    balances: [
      { instrument_id: "bal:B1", account_id: 2, snapshot_date: "2026-12-20", balance: 500, flow_amount: 500 },
      { instrument_id: "bal:B1", account_id: 2, snapshot_date: "2027-01-01", balance: 9999, flow_amount: 9499 },
    ],
  });
  data.instruments.push({ id: "fund:FUT", asset_type: "fund", unit_kind: "nav", name: "未来基金", price_map: {}, income_map: {} });
  const pres = Domain.computePortfolio(data);
  const p = pres.positions.find((x) => x.instrument_id === "fund:F1" && x.account_id === 1);
  assert.strictEqual(p.shares, 150, "只计入 anchor 前已确认份额，忽略未来与 cancelled");
  assert.strictEqual(p.cost_total, 150);
  assert.strictEqual(p.in_transit, 200, "在途只统计 order_date <= anchor 的 pending BUY");
  assert.ok(!pres.positions.some((x) => x.instrument_id === "fund:FUT"), "仅未来 pending 订单的分组不进入 positions");
  const pb = pres.positions.find((x) => x.instrument_id === "bal:B1");
  assert.strictEqual(pb.market_value, 500, "手工快照只统计 snapshot_date <= anchor");
  assert.strictEqual(pb.shares, 1);
  assert.strictEqual(pres.totals.in_transit, 200);
  assert.strictEqual(pres.totals.confirmed_market_value, p.market_value + 500);
});

scenario("25 份额型 cf/cf_ext：transfer 资本流含划转但不计外部投入、不制造假收益（契约3）", () => {
  const Domain = requireDomainInNode();
  const pm = {};
  for (let i = 25; i <= 31; i++) pm["2026-12-" + String(i).padStart(2, "0")] = 1.0;
  const data = domainFixture({
    instruments: [{ id: "fund:T", asset_type: "fund", unit_kind: "nav", name: "转账基", currency: "CNY", channel_org: "渠道甲", price_map: pm, income_map: {} }],
    transactions: [
      { id: 1, instrument_id: "fund:T", account_id: 1, side: "BUY", status: "confirmed", confirm_date: "2026-12-05", shares: 100, net_amount: 100, amount: 100, is_transfer: false },
      { id: 2, instrument_id: "fund:T", account_id: 1, side: "BUY", status: "confirmed", confirm_date: "2026-12-10", shares: 200, net_amount: 200, amount: 200, is_transfer: true },
    ],
  });
  const pos = Domain.computePortfolio(data).positions[0];
  assert.strictEqual(pos.shares, 300);
  assert.strictEqual(pos.net_invested, 300, "net_invested 保持全周期 sum(cf) 含划转");
  assert.strictEqual(pos.external_net_invested, 100, "external_net_invested 不含 is_transfer");
  assert.strictEqual(pos.period_external_flow, 100, "窗口期外部净投入不含 transfer");
  assert.strictEqual(pos.market_value, 300);
  assert.strictEqual(pos.period_gain, 0, "纯划转资本变动不算收益");
  assert.strictEqual(pos.float_pnl, 0);
  assert.ok(Math.abs(pos.reconcile_diff) < 1e-6);
});

scenario("26 分位差伸缩：sum(series.gain) 严格对齐 period_gain（契约3、Codex #47）", () => {
  const Domain = requireDomainInNode();
  const pm = {};
  for (let i = 0; i <= 45; i++) {
    const dt = new Date(Date.UTC(2026, 10, 15 + i)).toISOString().slice(0, 10);
    pm[dt] = 1.0 + Math.sin(i * 1.7) * 0.013 + i * 0.0007;
  }
  const data = domainFixture({
    instruments: [
      { id: "fund:C1", asset_type: "fund", unit_kind: "nav", name: "碎分C1", currency: "CNY", channel_org: "渠道甲", price_map: pm, income_map: {} },
      { id: "fund:C2", asset_type: "fund", unit_kind: "nav", name: "碎分C2", currency: "CNY", channel_org: "渠道乙", price_map: pm, income_map: {} },
    ],
    transactions: [
      { id: 1, instrument_id: "fund:C1", account_id: 1, side: "BUY", status: "confirmed", confirm_date: "2026-11-20", shares: 333.33, net_amount: 330.12 },
      { id: 2, instrument_id: "fund:C2", account_id: 2, side: "BUY", status: "confirmed", confirm_date: "2026-11-25", shares: 777.77, net_amount: 811.11 },
    ],
  });
  const pres = Domain.computePortfolio(data);
  assert.strictEqual(pres.series.length, 31);
  pres.positions.forEach((p) => {
    const sumG = p.series.reduce((a, s) => a + s.gain, 0);
    assert.ok(Math.abs(sumG - p.period_gain) < 1e-6, p.key + " sum(gain)=" + sumG + " period_gain=" + p.period_gain);
    assert.strictEqual(r2(sumG), p.period_gain);
    assert.strictEqual(p.series[p.series.length - 1].cum_gain, p.period_gain);
  });
  const sumP = pres.series.reduce((a, s) => a + s.gain, 0);
  assert.ok(Math.abs(sumP - pres.totals.period_gain) < 1e-6, "组合 series 收益和与 totals.period_gain 一致");
  assert.strictEqual(r2(sumP), pres.totals.period_gain);
});

scenario("27 币种隔离：totals 只汇总 CNY，外币进 other_currencies 且不进 period_gain（契约3）", () => {
  const Domain = requireDomainInNode();
  const pmCny = {}, pmUsd = {};
  pmCny["2026-12-01"] = 1; pmCny["2026-12-31"] = 1;
  pmUsd["2026-11-30"] = 1; pmUsd["2026-12-01"] = 1; pmUsd["2026-12-31"] = 1.2;
  const data = domainFixture({
    instruments: [
      { id: "fund:CN", asset_type: "fund", unit_kind: "nav", name: "人民币基", currency: "CNY", channel_org: "渠道甲", price_map: pmCny, income_map: {} },
      { id: "fund:US", asset_type: "fund", unit_kind: "nav", name: "美元基", currency: "USD", channel_org: "渠道甲", price_map: pmUsd, income_map: {} },
    ],
    transactions: [
      { id: 1, instrument_id: "fund:CN", account_id: 1, side: "BUY", status: "confirmed", confirm_date: "2026-12-01", shares: 1000, net_amount: 1000 },
      { id: 2, instrument_id: "fund:US", account_id: 1, side: "BUY", status: "confirmed", confirm_date: "2026-11-30", shares: 100, net_amount: 100 },
    ],
  });
  const pres = Domain.computePortfolio(data);
  const usdPos = pres.positions.find((p) => p.currency === "USD");
  assert.ok(usdPos, "USD position 照常出现在 positions");
  assert.strictEqual(usdPos.market_value, 120);
  assert.strictEqual(usdPos.period_gain, 20);
  assert.strictEqual(pres.totals.confirmed_market_value, 1000, "CNY 市值不含 USD");
  assert.strictEqual(pres.totals.cost_total, 1000);
  assert.strictEqual(pres.totals.holding_count, 1);
  assert.strictEqual(pres.totals.period_gain, 0, "CNY totals.period_gain 不计 USD 的 20 美元收益");
  assert.strictEqual(pres.totals.net_invested, 1000);
  assert.deepStrictEqual(plain(pres.totals.other_currencies), [{ currency: "USD", market_value: 120, total_pnl: 20 }]);
  // CNY 组合 series 与 totals 一致
  assert.ok(Math.abs(pres.series.reduce((a, s) => a + s.gain, 0) - pres.totals.period_gain) < 1e-6);
});

scenario("28 纯展示重放容错：脏数据超卖不抛错并标 has_oversell_anomaly（契约3）", () => {
  const Domain = requireDomainInNode();
  const data = domainFixture({
    transactions: [
      { id: "10", instrument_id: "fund:F1", account_id: 1, side: "BUY", status: "confirmed", confirm_date: "2026-12-05", shares: 100, net_amount: 100 },
      { id: "2", instrument_id: "fund:F1", account_id: 1, side: "SELL", status: "confirmed", confirm_date: "2026-12-06", shares: 150, net_amount: 150 },
    ],
  });
  let pres;
  assert.doesNotThrow(() => { pres = Domain.computePortfolio(data); });
  const p = pres.positions[0];
  assert.strictEqual(p.has_oversell_anomaly, true);
  assert.strictEqual(p.shares, 0, "按 Math.max(0, st.shares) 卖出后份额归零不取负");
  assert.ok(isFinite(p.realized_pnl) && isFinite(p.total_pnl));

  // 同日 id '10' 与 '2' 按 String(id) 字典序：BUY('10') 在 SELL('2') 之前，不算超卖
  const lexData = domainFixture({
    transactions: [
      { id: "2", instrument_id: "fund:F1", account_id: 1, side: "SELL", status: "confirmed", confirm_date: "2026-12-05", shares: 60, net_amount: 60 },
      { id: "10", instrument_id: "fund:F1", account_id: 1, side: "BUY", status: "confirmed", confirm_date: "2026-12-05", shares: 100, net_amount: 100 },
    ],
  });
  const lp = Domain.computePortfolio(lexData).positions[0];
  assert.strictEqual(lp.shares, 40);
  assert.strictEqual(lp.has_oversell_anomaly, false, "String(id) 排序 '10' < '2' 与 Python str 排序一致");
});

scenario("29 period_xirr_pct 区间口径、保留全周期 xirr_pct 与已清仓收益贡献分组（契约3）", () => {
  const Domain = requireDomainInNode();
  const pm = { "2026-11-20": 1.0, "2026-11-30": 1.0, "2026-12-01": 1.1, "2026-12-31": 1.1 };
  const pmCl = { "2026-12-01": 1.1, "2026-12-05": 1.1, "2026-12-19": 1.1, "2026-12-20": 1.2, "2026-12-31": 1.2 };
  const data = domainFixture({
    instruments: [
      { id: "fund:PX", asset_type: "fund", unit_kind: "nav", name: "区间基", currency: "CNY", channel_org: "渠道甲", price_map: pm, income_map: {} },
      { id: "fund:CL", asset_type: "fund", unit_kind: "nav", name: "清仓基", currency: "CNY", channel_org: "渠道丙", price_map: pmCl, income_map: {} },
    ],
    transactions: [
      { id: 1, instrument_id: "fund:PX", account_id: 1, side: "BUY", status: "confirmed", confirm_date: "2026-11-20", shares: 1000, net_amount: 1000 },
      { id: 2, instrument_id: "fund:CL", account_id: 1, side: "BUY", status: "confirmed", confirm_date: "2026-12-05", shares: 1000, net_amount: 1100 },
      { id: 3, instrument_id: "fund:CL", account_id: 1, side: "SELL", status: "confirmed", confirm_date: "2026-12-20", shares: 1000, net_amount: 1200 },
    ],
  });
  const pres = Domain.computePortfolio(data);
  const px = pres.positions.find((p) => p.instrument_id === "fund:PX");
  // baseline = 2026-11-30，base_mv = 1000*1.0 = 1000；窗口无外部流；期末 mv = 1000*1.1 = 1100
  const expX = Domain.xirr([["2026-11-30", -1000], ["2026-12-31", 1100]]);
  assert.ok(expX !== null);
  assert.strictEqual(px.period_xirr_pct, r4(expX * 100));
  assert.ok(px.period_xirr_pct > 0);
  assert.notStrictEqual(px.xirr_pct, undefined, "position 保留全周期 xirr_pct");

  const cl = pres.positions.find((p) => p.instrument_id === "fund:CL");
  assert.strictEqual(cl.shares, 0);
  assert.strictEqual(cl.market_value, 0);
  assert.strictEqual(cl.in_transit, 0);
  assert.ok(Math.abs(cl.period_gain) > 0.005, "窗口内有买卖价差与资本流，验证清仓贡献入选条件");
  const ch = pres.by_channel.find((b) => b.key === "渠道丙");
  assert.ok(ch && ch.count === 1, "已清仓但有区间收益的产品计入 by_channel 收益贡献");

  // 完全无现金流也无期末市值时 period_xirr_pct 为 null
  const zeroPres = Domain.computePortfolio(domainFixture({
    transactions: [{ id: 9, instrument_id: "fund:F1", account_id: 1, side: "BUY", status: "confirmed", confirm_date: "2026-12-05", shares: 100, net_amount: 100 }],
  }));
  // 有 buy 100 与期末 mv 100 → xirr 可求根；构造零份额快照验证无正现金流场景
  const emptyPres = Domain.computePortfolio(domainFixture({ balances: [{ instrument_id: "bal:B1", account_id: 1, snapshot_date: "2026-12-05", balance: 0, flow_amount: 0 }] }));
  assert.strictEqual(emptyPres.totals.period_xirr_pct, null);
  assert.ok(zeroPres.positions[0].period_xirr_pct !== undefined);
});

scenario("30 份额型 DIVIDEND 计入 dividend_income 与 total_pnl、reconcile_diff 归零（契约3）", () => {
  const Domain = requireDomainInNode();
  const pm = {};
  for (let i = 0; i <= 45; i++) {
    const iso = new Date(Date.UTC(2026, 10, 15 + i)).toISOString().slice(0, 10);
    pm[iso] = 1.0;
  }
  const data = domainFixture({
    instruments: [{ id: "fund:DV", asset_type: "fund", unit_kind: "nav", name: "分红基", currency: "CNY", channel_org: "渠道甲", price_map: pm, income_map: {} }],
    transactions: [
      { id: 1, instrument_id: "fund:DV", account_id: 1, side: "BUY", status: "confirmed", confirm_date: "2026-11-20", shares: 1000, net_amount: 1000 },
      { id: 2, instrument_id: "fund:DV", account_id: 1, side: "DIVIDEND", status: "confirmed", confirm_date: "2026-12-15", shares: 0, net_amount: 66, amount: 66 },
    ],
  });
  const pres = Domain.computePortfolio(data);
  const p = pres.positions[0];
  assert.strictEqual(p.dividend_income, 66);
  assert.strictEqual(p.float_pnl, 0);
  assert.strictEqual(p.total_pnl, 66);
  assert.strictEqual(p.net_invested, 934, "分红作为现金流出减少净投入");
  assert.strictEqual(p.reconcile_diff, 0, "reconcile_diff = (mv - netInvestedAll) - total_pnl 必须为 0");
  assert.strictEqual(p.period_gain, 66, "窗口内现金分红计入区间收益");
  assert.strictEqual(pres.totals.dividend_income, 66);
  assert.strictEqual(pres.totals.total_pnl, 66);
  assert.strictEqual(pres.totals.reconcile_diff, 0);

  // 与 parity fixture 结构对齐的余额型手工快照校准：差额归 day_cf，gain=0，float_pnl=0
  const balPres = Domain.computePortfolio(domainFixture({
    balances: [
      { id: 1, instrument_id: "bal:B1", account_id: 1, snapshot_date: "2026-11-28", balance: 20000, flow_amount: 20000 },
      { id: 2, instrument_id: "bal:B1", account_id: 1, snapshot_date: "2026-12-08", balance: 20040, flow_amount: 0 },
      { id: 3, instrument_id: "bal:B1", account_id: 1, snapshot_date: "2026-12-16", balance: 23060, flow_amount: 3000 },
    ],
  }));
  const bp = balPres.positions[0];
  assert.strictEqual(bp.market_value, 23060);
  assert.strictEqual(bp.cost_total, 23060);
  assert.strictEqual(bp.net_invested, 23060);
  assert.strictEqual(bp.float_pnl, 0);
  assert.strictEqual(bp.total_pnl, 0);
  assert.strictEqual(bp.reconcile_diff, 0);
  assert.strictEqual(bp.period_gain, 0, "手工校准差额计入 day_cf 不冒充收益");
});

scenario("31 静态 testNotify 单写一条站内消息、收益日历 positions 序列同源可用（契约24/25）", async () => {
  const env = await makeEnv();
  const { Api } = env;
  const before = Api.state.alert_events.length;
  const r = await Api.testNotify();
  assert.strictEqual(r.ok, true);
  assert.strictEqual(Api.state.alert_events.length, before + 1, "testNotify 只写一条（app.js 不重复手写第二条）");
  assert.strictEqual(Api.state.alert_events[0].title, "推送测试（站内演示）");

  // loadCalendar 用 getOverview(first, last) 的 positions[].series 作为日历当日明细数据源（契约25）
  const first = env.day(-40), last = env.today();
  const calData = await Api.getOverview(first, last);
  assert.ok(Array.isArray(calData.positions));
  assert.ok(Array.isArray(calData.series) && calData.series.length >= 30);
  const ov = await Api.getOverview();
  assert.ok(Array.isArray(ov.positions));
});

let cachedDomain = null;
function requireDomainInNode() {
  if (cachedDomain) return cachedDomain;
  const sandbox = { module: { exports: {} }, self: undefined };
  sandbox.window = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(DOMAIN_CODE + "\n;globalThis.__D = (typeof module !== 'undefined' && module.exports) ? module.exports : (self || this).NavDomain;", ctx, { filename: "domain.js" });
  cachedDomain = ctx.__D || sandbox.module.exports;
  return cachedDomain;
}

(async function main() {
  const t0 = Date.now();
  let passed = 0, failed = 0;
  for (const sc of scenarios) {
    try {
      await sc.fn();
      passed++;
      console.log("PASS " + sc.name);
    } catch (e) {
      failed++;
      console.error("FAIL " + sc.name);
      console.error("     " + (e && e.stack ? e.stack.split("\n").slice(0, 4).join("\n     ") : e));
    }
  }
  console.log("------------------------------------------------");
  console.log("前端 Node 单测合计: " + scenarios.length + " 个场景，通过 " + passed + " 个，失败 " + failed + " 个（耗时 " + (Date.now() - t0) + "ms）");
  if (failed > 0) process.exitCode = 1;
})();
