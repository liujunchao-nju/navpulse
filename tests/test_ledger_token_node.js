/* 账本口令编码/加密往返与防错测试（Node >=18 内置 WebCrypto / CompressionStream，零网络） */
"use strict";
const fs = require("fs");
const path = require("path");
const assert = require("assert");
const vm = require("vm");

const ROOT = path.resolve(__dirname, "..");
const store = new Map();
const sandbox = {
  console, TextEncoder, TextDecoder, CompressionStream, DecompressionStream,
  Uint8Array, Array, JSON, Date, Math, Promise, Set, Object, String, Number, Boolean, RegExp, Error, TypeError, parseInt, parseFloat, isFinite,
  btoa: (s) => Buffer.from(s, "binary").toString("base64"),
  atob: (s) => Buffer.from(s, "base64").toString("binary"),
  crypto: require("crypto").webcrypto,
  localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
  sessionStorage: { getItem: () => null, setItem: () => {} },
  location: { search: "?mode=snapshot", hostname: "liujunchao-nju.github.io", protocol: "https:" },
  URLSearchParams, AbortController, setTimeout, clearTimeout,
  fetch: async () => ({ ok: false, status: 404, json: async () => ({}) }),
};
sandbox.window = sandbox;
sandbox.self = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);

(async () => {
  // 加载最小真实快照供 init
  const snap = { instruments: [], repo_rates: { items: [] }, provider_health: [] };
  sandbox.fetch = async (url) => ({ ok: String(url).indexOf("snapshot.json") >= 0, status: 200, json: async () => JSON.parse(JSON.stringify(snap)) });
  vm.runInContext(fs.readFileSync(path.join(ROOT, "frontend/js/domain.js"), "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, "frontend/js/api.js"), "utf8"), sandbox);
  const Api = sandbox.NavApi || sandbox.window.NavApi;
  assert.ok(Api, "api.js 应导出 NavApi");
  await Api.init();

  Api.state.transactions.push({ id: 101, instrument_id: "icbc:18G0101J", account_id: 1, side: "BUY", status: "confirmed", confirm_date: "2026-12-29", amount: 5000, net_amount: 5000 });
  Api.state.watchlist.push("icbc:18G0101J");

  const plain = await Api.exportLedgerToken("");
  assert.ok(plain.token.startsWith("NP1.") || plain.token.startsWith("NP0."));
  const dPlain = await Api.decodeLedgerTokenPreview(plain.token);
  assert.strictEqual(dPlain.summary.txCount, 1);

  const enc = await Api.exportLedgerToken("my-secret-123");
  assert.ok(enc.token.startsWith("NPE1.") && enc.encrypted);
  await assert.rejects(() => Api.decodeLedgerTokenPreview(enc.token, "wrong-password"), /密码/);
  await assert.rejects(() => Api.decodeLedgerTokenPreview(enc.token, ""), /密码/);

  const dEnc = await Api.decodeLedgerTokenPreview("请保管好：" + enc.token + "（勿外传）", "my-secret-123");
  assert.strictEqual(dEnc.summary.txCount, 1);
  assert.strictEqual(dEnc.summary.watchCount, 1);

  // 密文尾部篡改一字节也必须解密失败（GCM 完整性认证）
  const tampered = enc.token.slice(0, -4) + (enc.token.slice(-4) === "AAAA" ? "BBBB" : "AAAA");
  await assert.rejects(() => Api.decodeLedgerTokenPreview(tampered, "my-secret-123"));

  console.log("PASS 加密与压缩账本口令 5 项断言全部通过 (plain=" + plain.token.slice(0, 4) + ", enc=NPE1.)");
})().catch((e) => { console.error("FAIL:", e); process.exit(1); });
