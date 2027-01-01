// 完全向后兼容的账本口令与 #np_pack 导入包编解码（NP0 / NP1 / NPE1 与旧版逐字节兼容）
const te = new TextEncoder();
const td = new TextDecoder('utf-8');

function bytesToB64Url(bytes) {
  let bin = '';
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < u8.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, Array.prototype.slice.call(u8, i, i + 0x8000));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64UrlToBytes(b64) {
  let s = String(b64 || '').replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function gzipBytes(u8) {
  if (typeof CompressionStream === 'undefined') return null;
  const cs = new CompressionStream('gzip');
  const w = cs.writable.getWriter();
  w.write(u8); w.close();
  return new Uint8Array(await new Response(cs.readable).arrayBuffer());
}

async function gunzipBytes(u8) {
  if (typeof DecompressionStream === 'undefined') throw new Error('当前环境不支持解压口令，请换新版 Safari/Chrome');
  const ds = new DecompressionStream('gzip');
  const stream = new Blob([u8]).stream().pipeThrough(ds);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function deriveAesKey(password, salt, iterations) {
  const subtle = (typeof globalThis !== 'undefined' && globalThis.crypto && globalThis.crypto.subtle) || null;
  if (!subtle) throw new Error('当前环境不支持安全加密（请在 HTTPS 或安全上下文打开）');
  return subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    await subtle.importKey('raw', te.encode(String(password)), 'PBKDF2', false, ['deriveKey']),
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function encodeLedgerToken(payloadObj, password) {
  const raw = te.encode(JSON.stringify(payloadObj));
  let outBytes = raw;
  let prefix = 'NP0.';
  try {
    const gz = await gzipBytes(raw);
    if (gz && gz.length < raw.length) { outBytes = gz; prefix = 'NP1.'; }
  } catch (e) {}

  if (password && String(password).length > 0) {
    const subtle = globalThis.crypto.subtle;
    const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveAesKey(password, salt, 100000);
    const enc = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, key, outBytes));
    const packed = new Uint8Array(salt.length + iv.length + enc.length);
    packed.set(salt, 0); packed.set(iv, 16); packed.set(enc, 28);
    outBytes = packed;
    prefix = 'NPE1.';
  }
  return { token: prefix + bytesToB64Url(outBytes), bytes: outBytes.length, rawBytes: raw.length, encrypted: prefix === 'NPE1.' };
}

export async function decodeLedgerToken(tokenText, password) {
  const m = String(tokenText || '').match(/NPE1\.[A-Za-z0-9_-]+|NP[01]\.[A-Za-z0-9_-]+/);
  if (!m) throw new Error('未识别到有效口令格式（应以 NPE1.、NP1. 或 NP0. 开头，请完整粘贴）');
  const token = m[0];
  const isEnc = token.indexOf('NPE1.') === 0;
  const prefix = isEnc ? 'NPE1.' : token.slice(0, 4);
  let bytes = b64UrlToBytes(token.slice(prefix.length));

  if (isEnc) {
    if (!password) throw new Error('这是一段加密口令（NPE1.），请输入备份密码后重试');
    if (bytes.length < 29) throw new Error('加密口令长度不完整');
    const salt = bytes.slice(0, 16), iv = bytes.slice(16, 28), ct = bytes.slice(28);
    const key = await deriveAesKey(password, salt, 100000);
    try {
      const dec = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
      bytes = new Uint8Array(dec);
    } catch (e) {
      throw new Error('解密失败：密码不正确或口令不完整');
    }
  }
  // 按 gzip 魔数自动解压（兼容加密与未压缩分支）
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    bytes = await gunzipBytes(bytes);
  }
  let obj;
  try { obj = JSON.parse(td.decode(bytes)); } catch (e) { throw new Error('口令内容不是有效的 JSON 备份'); }
  const loc = (obj && (obj.local || obj)) || {};
  if (!obj || (!Array.isArray(loc.transactions) && !Array.isArray(obj.transactions))) {
    throw new Error('口令内容不是本应用的账本备份（缺少交易流水）');
  }
  return {
    payload: obj.local ? obj : { app: 'NavPulseLocal', exported_at: obj.exported_at || '', local: obj },
    summary: {
      exportedAt: (obj && obj.exported_at) || '未知时间',
      txCount: Array.isArray(loc.transactions) ? loc.transactions.length : 0,
      watchCount: Array.isArray(loc.watchlist) ? loc.watchlist.length : 0,
      ruleCount: Array.isArray(loc.rules) ? loc.rules.length : 0,
      sizeKb: Math.round((bytes.length / 1024) * 10) / 10,
      encrypted: isEnc,
    },
  };
}

export function extractFragmentParam(hashText, name) {
  const re = new RegExp('(?:^#|[#?&])' + name + '=([A-Za-z0-9_-]+)');
  const m = String(hashText || '').match(re);
  return m ? m[1] : null;
}

export async function decodeFragmentPack(hashText) {
  const p = extractFragmentParam(hashText, 'np_pack');
  if (!p) return null;
  let bytes = b64UrlToBytes(p);
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = await gunzipBytes(bytes);
  const obj = JSON.parse(td.decode(bytes));
  if (!obj || typeof obj !== 'object') throw new Error('导入包格式不完整');
  if (!Array.isArray(obj.transactions) && !(obj.local && typeof obj.local === 'object' && Array.isArray(obj.local.transactions))) {
    throw new Error('导入包缺少流水记录字段（transactions），已拒绝以防清空账本');
  }
  return obj.local ? obj : { app: 'NavPulsePack', local: obj };
}

export async function encodeFragmentPack(localState) {
  const obj = { app: 'NavPulsePack', exported_at: new Date().toISOString(), local: localState };
  const raw = te.encode(JSON.stringify(obj));
  let bytes = raw;
  try { const gz = await gzipBytes(raw); if (gz && gz.length < raw.length) bytes = gz; } catch (e) {}
  return bytesToB64Url(bytes);
}

// 设备配对包：包含 endpoint, vault_id, DEK 原始字节(base64url), 新设备 id/token 与同步口令信封(可选)
export function encodePairBundle(bundleObj) {
  return bytesToB64Url(te.encode(JSON.stringify(bundleObj)));
}
export function decodePairBundle(text) {
  const s = String(text || '').trim();
  let b64 = s;
  const m = s.match(/np_pair=([A-Za-z0-9_-]+)/);
  if (m) b64 = m[1];
  try {
    const obj = JSON.parse(td.decode(b64UrlToBytes(b64)));
    if (!obj || obj.v !== 2 || !obj.vault_id || !obj.device_token || !obj.dek) throw new Error('配对包字段不完整');
    return obj;
  } catch (e) {
    throw new Error('配对链接或配对码格式不正确，请完整复制原设备生成的配对内容');
  }
}

export { bytesToB64Url, b64UrlToBytes };
