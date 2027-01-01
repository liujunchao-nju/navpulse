import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveKEK, generateDEK, wrapDEK, unwrapDEK, exportDEK, importDEK,
  encryptOpsPayload, decryptOpsPayload,
} from '../../src/sync/index.js';
import { nextHLC, compareHLC } from '../../src/sync/hlc.js';

test('DEK wrap/unwrap 往返、错口令失败、改密码重 wrap DEK 后旧密文仍可解密、CryptoKey 与口令双模式', async () => {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const kek1 = await deriveKEK('old-password-1', salt, 210000);
  const dek = await generateDEK();
  assert.equal(dek.extractable, true);

  const env1 = await wrapDEK(dek, kek1);
  assert.equal(typeof env1.salt, 'string');
  assert.equal(typeof env1.iv, 'string');
  assert.equal(typeof env1.ct, 'string');
  assert.ok(!/[+/=]/.test(env1.iv + env1.ct + env1.salt), 'base64url without + / =');

  // CryptoKey 方式 unwrap 往返
  const dekRound = await unwrapDEK(env1, kek1);
  assert.equal(await exportDEK(dekRound), await exportDEK(dek));

  // 口令字符串方式 wrap + unwrap 往返
  const envByPass = await wrapDEK(dek, 'passphrase-A', { iterations: 210000 });
  const dekFromPass = await unwrapDEK(envByPass, 'passphrase-A');
  assert.equal(await exportDEK(dekFromPass), await exportDEK(dek));
  await assert.rejects(() => unwrapDEK(envByPass, 'wrong-passphrase'), /口令|解包|decrypt|OperationError|DataError/i);

  // 加密历史操作密文
  const opsPlain = { op_id: 'op-1', fields: { note: '中文测试🙂', shares: 1234.56 }, ts: 123 };
  const enc = await encryptOpsPayload(opsPlain, dek);
  assert.equal(typeof enc, 'string');
  assert.ok(enc.length >= 20);
  assert.ok(!/[+/=]/.test(enc));
  assert.deepEqual(await decryptOpsPayload(enc, dek), opsPlain);
  // 每次随机 12B IV -> 同明文两次密文不同
  const enc2 = await encryptOpsPayload(opsPlain, dek);
  assert.notEqual(enc, enc2);

  // 改密码：只需用新 KEK 重 wrap 同一个 DEK，旧操作密文无需重加密仍可解开
  const salt2 = crypto.getRandomValues(new Uint8Array(16));
  const kek2 = await deriveKEK('new-password-2', salt2, 210000);
  const env2 = await wrapDEK(dek, kek2);
  const dekAfterRotate = await unwrapDEK(env2, kek2);
  assert.deepEqual(await decryptOpsPayload(enc, dekAfterRotate), opsPlain);

  // 旧口令 KEK 或错口令 unwrap 新包应失败
  await assert.rejects(() => unwrapDEK(env2, kek1));
  await assert.rejects(() => unwrapDEK(env2, 'new-password-2-wrong'));

  // base64url 导出导入 DEK 辅助可用
  const exported = await exportDEK(dek);
  assert.equal(typeof exported, 'string');
  const reImported = await importDEK(exported);
  assert.deepEqual(await decryptOpsPayload(enc, reImported), opsPlain);
});

test('base64url 纯 JS 编解码边界长度（0..64 字节及中文 JSON），源码零 Buffer 依赖', async () => {
  const { bytesToBase64url, base64urlToBytes } = await import('../../src/sync/crypto.js');
  const { readFileSync } = await import('node:fs');
  const srcCode = readFileSync(new URL('../../src/sync/crypto.js', import.meta.url), 'utf8');
  assert.ok(!/\bBuffer\b/.test(srcCode), 'src/sync/crypto.js 不得引用 Buffer');
  for (let n = 0; n <= 64; n++) {
    const b = crypto.getRandomValues(new Uint8Array(n));
    const s = bytesToBase64url(b);
    assert.ok(!/[+/=\s]/.test(s));
    assert.deepEqual(Array.from(base64urlToBytes(s)), Array.from(b));
  }
});

test('HLC：慢时钟回拨 120,000ms 仍严格递增，compareHLC 按 wallMs/counter/deviceId 全序比较', () => {
  const base = 1800000000000;
  const h1 = nextHLC(null, base, 'devA');
  const h2 = nextHLC(h1, base - 120000, 'devA');
  assert.ok(compareHLC(h2, h1) > 0, `h2(${h2}) must > h1(${h1})`);
  const h3 = nextHLC(h2, base - 999999, 'devA');
  assert.ok(compareHLC(h3, h2) > 0);
  const h4 = nextHLC(h3, base, 'devB');
  assert.ok(compareHLC(h4, h3) > 0);

  // 跨设备同 wallMs/counter 按 deviceId 字典序
  assert.ok(compareHLC('100.0.devB', '100.0.devA') > 0);
  assert.ok(compareHLC('100.1.devA', '100.0.devZ') > 0);
  assert.ok(compareHLC('101.0.devA', '100.9.devZ') > 0);
  assert.ok(compareHLC('1000.0.devA', '999.99.devZ') > 0);
  assert.equal(compareHLC('100.2.a', '100.2.a'), 0);
});
