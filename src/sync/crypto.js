const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64_LOOKUP = (() => {
  const t = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64_ALPHABET.length; i++) t[B64_ALPHABET.charCodeAt(i)] = i;
  t['+'.charCodeAt(0)] = 62;
  t['/'.charCodeAt(0)] = 63;
  return t;
})();

export function bytesToBase64url(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = '';
  for (let i = 0; i < b.length; i += 3) {
    const b0 = b[i], b1 = i + 1 < b.length ? b[i + 1] : 0, b2 = i + 2 < b.length ? b[i + 2] : 0;
    const tri = (b0 << 16) | (b1 << 8) | b2;
    out += B64_ALPHABET[(tri >> 18) & 63] + B64_ALPHABET[(tri >> 12) & 63];
    if (i + 1 < b.length) out += B64_ALPHABET[(tri >> 6) & 63];
    if (i + 2 < b.length) out += B64_ALPHABET[tri & 63];
  }
  return out;
}

export function base64urlToBytes(str) {
  const s = String(str || '').replace(/[\s=]/g, '');
  const out = new Uint8Array(Math.floor((s.length * 3) / 4));
  let acc = 0, bits = 0, idx = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    const v = code < 128 ? B64_LOOKUP[code] : -1;
    if (v < 0) throw new Error('非法 base64url 字符');
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      if (idx < out.length) out[idx++] = (acc >> bits) & 0xff;
    }
  }
  return idx === out.length ? out : out.subarray(0, idx);
}

function toU8(v) {
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (typeof v === 'string') return base64urlToBytes(v);
  throw new Error('需要 Uint8Array 或 base64url 字符串');
}

function subtle() {
  const s = globalThis.crypto && globalThis.crypto.subtle;
  if (!s) throw new Error('当前运行环境缺少 Web Crypto (globalThis.crypto.subtle)');
  return s;
}

function randomBytes(n) {
  const b = new Uint8Array(n);
  globalThis.crypto.getRandomValues(b);
  return b;
}

function randomUuid() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') return globalThis.crypto.randomUUID();
  const b = randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
}

export function isCryptoKey(v) {
  return !!v && typeof v === 'object' && typeof v.type === 'string' && typeof v.algorithm === 'object';
}

export async function deriveKEK(passphrase, saltBytes, iterations = 210000) {
  const salt = typeof saltBytes === 'string' ? base64urlToBytes(saltBytes) : toU8(saltBytes);
  const baseKey = await subtle().importKey('raw', new TextEncoder().encode(String(passphrase)), 'PBKDF2', false, ['deriveKey']);
  return subtle().deriveKey(
    { name: 'PBKDF2', salt, iterations: Number(iterations) || 210000, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function generateDEK() {
  return subtle().generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

export async function exportDEK(dek) {
  const raw = await subtle().exportKey('raw', dek);
  return bytesToBase64url(new Uint8Array(raw));
}

export async function importDEK(b64urlOrRaw) {
  const raw = typeof b64urlOrRaw === 'string' ? base64urlToBytes(b64urlOrRaw) : toU8(b64urlOrRaw);
  return subtle().importKey('raw', raw, { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

export async function wrapDEK(dek, kekOrPassphrase, options) {
  const opts = options || {};
  const saltBytes = opts.salt ? toU8(opts.salt) : randomBytes(16);
  const iterations = Number(opts.iterations) || 210000;
  const kek = isCryptoKey(kekOrPassphrase)
    ? kekOrPassphrase
    : await deriveKEK(kekOrPassphrase, saltBytes, iterations);
  const iv = randomBytes(12);
  const rawDek = await subtle().exportKey('raw', dek);
  const ct = await subtle().encrypt({ name: 'AES-GCM', iv }, kek, rawDek);
  return {
    salt: bytesToBase64url(saltBytes),
    iv: bytesToBase64url(iv),
    ct: bytesToBase64url(new Uint8Array(ct)),
    iterations,
  };
}

export async function unwrapDEK(env, passphraseOrKek) {
  if (!env || !env.iv || !env.ct) throw new Error('无效的密钥包装结构');
  let kek = passphraseOrKek;
  if (!isCryptoKey(kek)) {
    if (!env.salt) throw new Error('密钥包装缺少 salt，无法按口令解包');
    kek = await deriveKEK(passphraseOrKek, base64urlToBytes(env.salt), env.iterations || 210000);
  }
  const iv = base64urlToBytes(env.iv);
  const ct = base64urlToBytes(env.ct);
  try {
    // wrapDEK 使用 AES-GCM encrypt 加密原始 DEK，此处对称用 decrypt + importKey（兼容仅有 encrypt/decrypt 权限的 KEK）
    const raw = await subtle().decrypt({ name: 'AES-GCM', iv }, kek, ct);
    return await subtle().importKey('raw', raw, { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  } catch (e) {
    throw new Error('口令错误或密钥解包失败');
  }
}

export async function encryptOpsPayload(plaintextObj, dek) {
  const iv = randomBytes(12);
  const data = new TextEncoder().encode(typeof plaintextObj === 'string' ? plaintextObj : JSON.stringify(plaintextObj));
  const ct = await subtle().encrypt({ name: 'AES-GCM', iv }, dek, data);
  const merged = new Uint8Array(iv.length + ct.byteLength);
  merged.set(iv, 0);
  merged.set(new Uint8Array(ct), iv.length);
  return bytesToBase64url(merged);
}

export async function decryptOpsPayload(encStr, dek) {
  if (typeof encStr !== 'string' || encStr.length < 20) throw new Error('密文格式无效或过短');
  const all = base64urlToBytes(encStr);
  if (all.length < 13) throw new Error('密文字节长度不足');
  const iv = all.subarray(0, 12);
  const ct = all.subarray(12);
  const plain = await subtle().decrypt({ name: 'AES-GCM', iv }, dek, ct);
  return JSON.parse(new TextDecoder().decode(new Uint8Array(plain)));
}

export { randomUuid };
