// 纯 Web Crypto 实现 RFC 8291 (aes128gcm) + RFC 8292 (VAPID ES256 JWT) Web Push 协议
// 零第三方依赖，可在 Cloudflare Workers / Pages Functions / Node 22 直接运行

export function b64uToBytes(s) {
  let b = String(s || '').replace(/-/g, '+').replace(/_/g, '/');
  while (b.length % 4) b += '=';
  const bin = atob(b);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToB64u(u8) {
  let bin = '';
  for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, Array.from(u8.subarray(i, i + 0x8000)));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function concatBytes(...arrays) {
  let total = 0;
  for (const a of arrays) total += a.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) { out.set(a, off); off += a.length; }
  return out;
}

async function hkdfDerive(ikmBytes, saltBytes, infoBytes, lengthBytes) {
  const key = await crypto.subtle.importKey('raw', ikmBytes, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: saltBytes, info: infoBytes }, key, lengthBytes * 8);
  return new Uint8Array(bits);
}

// RFC 8291 Section 3 + RFC 8188 aes128gcm 内容编码（单记录）
export async function encryptPushPayload(plaintextBytes, uaPublicB64u, authSecretB64u, saltOverride, ephemeralKeyPairOverride) {
  const subtle = crypto.subtle;
  const uaPubU8 = typeof uaPublicB64u === 'string' ? b64uToBytes(uaPublicB64u) : uaPublicB64u;
  const authU8 = typeof authSecretB64u === 'string' ? b64uToBytes(authSecretB64u) : authSecretB64u;

  // 接收方（用户浏览器）P-256 公钥
  const uaJwk = {
    kty: 'EC', crv: 'P-256',
    x: bytesToB64u(uaPubU8.slice(1, 33)),
    y: bytesToB64u(uaPubU8.slice(33, 65)),
  };
  const uaPubKey = await subtle.importKey('jwk', uaJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, []);

  // 应用服务器临时 P-256 密钥对（允许测试注入固定值）
  const asKeyPair = ephemeralKeyPairOverride || await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPubRaw = new Uint8Array(await subtle.exportKey('raw', asKeyPair.publicKey));

  // ECDH shared secret
  const ecdhSecret = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: uaPubKey }, asKeyPair.privateKey, 256));

  // 1. IKM = HKDF(salt=auth_secret, ikm=ecdh_secret, info="WebPush: info\0"||ua_public||as_public)
  const keyInfo = concatBytes(new TextEncoder().encode('WebPush: info'), new Uint8Array([0]), uaPubU8, asPubRaw);
  const ikm = await hkdfDerive(ecdhSecret, authU8, keyInfo, 32);

  // 2. CEK & Nonce（RFC 8188）
  const salt = saltOverride ? (saltOverride instanceof Uint8Array ? saltOverride : new Uint8Array(saltOverride)) : crypto.getRandomValues(new Uint8Array(16));
  const cekInfo = concatBytes(new TextEncoder().encode('Content-Encoding: aes128gcm'), new Uint8Array([0]));
  const nonceInfo = concatBytes(new TextEncoder().encode('Content-Encoding: nonce'), new Uint8Array([0]));
  const cek = await hkdfDerive(ikm, salt, cekInfo, 16);
  const nonce = await hkdfDerive(ikm, salt, nonceInfo, 12);

  // 明文 + 0x02 分隔符 + 可选 padding（单记录不加额外 padding）
  const padded = concatBytes(plaintextBytes, new Uint8Array([2]));
  const aesKey = await subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['encrypt']);
  const cipherBuf = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, aesKey, padded));

  // 头：salt(16) || rs(4 BE = 4096) || keyid_len(1 = 65) || as_public(65) = 86 字节
  const header = new Uint8Array(86);
  header.set(salt, 0);
  const rsView = new DataView(header.buffer, 16, 4);
  rsView.setUint32(0, 4096, false);
  header[20] = 65;
  header.set(asPubRaw, 21);

  return concatBytes(header, cipherBuf);
}

export async function generateVapidKeyPair() {
  const subtle = crypto.subtle;
  const kp = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const publicRaw = new Uint8Array(await subtle.exportKey('raw', kp.publicKey));
  const privateJwk = await subtle.exportKey('jwk', kp.privateKey);
  return { publicKey: bytesToB64u(publicRaw), privateJwk };
}

export async function buildVapidAuthHeader(endpointUrl, vapidPublicKeyB64u, privateJwk, subject = 'mailto:navpulse-notify@users.noreply.github.com') {
  const u = new URL(endpointUrl);
  const audience = u.origin;
  const nowSec = Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();
  const headerB64 = bytesToB64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payloadB64 = bytesToB64u(enc.encode(JSON.stringify({ aud: audience, exp: nowSec + 12 * 3600, sub: subject })));
  const signingInput = `${headerB64}.${payloadB64}`;

  const subtle = crypto.subtle;
  const key = await subtle.importKey('jwk', Object.assign({}, privateJwk, { key_ops: ['sign'] }), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sigBuf = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(signingInput));
  // WebCrypto 的 P-256 ECDSA 签名输出就是 64 字节 R||S 原始格式（JWS ES256 要求的格式）
  const sigB64 = bytesToB64u(new Uint8Array(sigBuf));
  return `vapid t=${signingInput}.${sigB64}, k=${vapidPublicKeyB64u}`;
}

export async function sendWebPush(subscription, payloadObj, vapidPublicKeyB64u, vapidPrivateJwk) {
  const endpoint = subscription.endpoint;
  const p256dh = (subscription.keys && subscription.keys.p256dh) || subscription.p256dh;
  const auth = (subscription.keys && subscription.keys.auth) || subscription.auth;
  const bodyStr = JSON.stringify(payloadObj);
  const encrypted = await encryptPushPayload(new TextEncoder().encode(bodyStr), p256dh, auth);
  const authHeader = await buildVapidAuthHeader(endpoint, vapidPublicKeyB64u, vapidPrivateJwk);

  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Authorization': authHeader,
      'Content-Type': 'application/octet-stream',
      'Content-Encoding': 'aes128gcm',
      'TTL': '3600',
      'Urgency': 'normal',
    },
    body: encrypted,
  });
  return { ok: resp.ok, status: resp.status, gone: resp.status === 404 || resp.status === 410 };
}
