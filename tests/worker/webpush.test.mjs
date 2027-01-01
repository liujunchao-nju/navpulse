import test from 'node:test';
import assert from 'node:assert/strict';
import { encryptPushPayload, b64uToBytes, bytesToB64u, generateVapidKeyPair, buildVapidAuthHeader } from '../../pages-sync/lib/webpush.js';

const RFC = {
  plaintext: 'V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24',
  as_public: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  as_private: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  ua_public: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcx' + 'aOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  expected_body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml' +
    'mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT' +
    'pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};

test('RFC 8291 aes128gcm encryption matches official vector byte-for-byte', async () => {
  // 由 RFC 给出的裸 P-256 私钥构造 ephemeral KeyPair（publicKey 用导出 JWK 从私钥导入推导）
  const subtle = crypto.subtle;
  const privRaw = b64uToBytes(RFC.as_private);
  // 导出 JWK 需要 x, y，从 as_public 取坐标
  const pubRaw = b64uToBytes(RFC.as_public);
  const jwk = { kty: 'EC', crv: 'P-256', d: RFC.as_private, x: bytesToB64u(pubRaw.slice(1, 33)), y: bytesToB64u(pubRaw.slice(33, 65)) };
  const privKey = await subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const pubKey = await subtle.importKey('raw', pubRaw, { name: 'ECDH', namedCurve: 'P-256' }, true, []);
  const ephemeral = { privateKey: privKey, publicKey: pubKey };

  const body = await encryptPushPayload(b64uToBytes(RFC.plaintext), RFC.ua_public, RFC.auth, b64uToBytes(RFC.salt), ephemeral);
  assert.equal(bytesToB64u(body), RFC.expected_body);
});

test('VAPID keypair generation and JWT header verifiable with WebCrypto', async () => {
  const kp = await generateVapidKeyPair();
  const jwtAuth = await buildVapidAuthHeader('https://web.push.apple.com/some/device/token', kp.publicKey, kp.privateJwk);
  assert.match(jwtAuth, /^vapid t=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+, k=[A-Za-z0-9_-]+$/);
  // 校验签名真实有效（用公钥验证 JWT 签名通过）
  const m = jwtAuth.match(/t=([^,]+),/);
  const token = m[1];
  const [h, p, s] = token.split('.');
  const pubRaw = b64uToBytes(kp.publicKey);
  const pubKey = await crypto.subtle.importKey('raw', pubRaw, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const valid = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pubKey, b64uToBytes(s), new TextEncoder().encode(`${h}.${p}`));
  assert.equal(valid, true);
  // 不同 endpoint origin 生成不同 audience
  const tokenStr = new TextDecoder().decode(b64uToBytes(p));
  assert.ok(tokenStr.includes('https://web.push.apple.com'));
  assert.ok(jwtAuth.endsWith(', k=' + kp.publicKey));
});
