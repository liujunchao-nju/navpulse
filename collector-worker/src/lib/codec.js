// Shard encoding / hashing / compression helpers (pure functions, SHARDS.md compliant).

export const DAY_MS = 86400000;
export const CS_GROUP_NAMES = ['funds', 'ccb', 'cmb', 'icbc', 'bocwm', 'etfs'];

export function bucketOf(key) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h % 256;
}

export function fnv1aHex(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export function toNum(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v).trim().replace(/,/g, '');
  if (!s || s === '--' || s === '-' || s.toLowerCase() === 'null' || s.toLowerCase() === 'nan') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export function toPct(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (!s) return null;
  return toNum(s.endsWith('%') ? s.slice(0, -1).trim() : s);
}

export function isIsoDate(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z'));
}

export function dayNum(iso) {
  const y = Number(iso.slice(0, 4));
  const m = Number(iso.slice(5, 7));
  const d = Number(iso.slice(8, 10));
  return Math.floor(Date.UTC(y, m - 1, d) / DAY_MS);
}

export function isoFromDayNum(n) {
  const dt = new Date(n * DAY_MS);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function tsToBeijingIso(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

export function bjParts(nowMs) {
  const d = new Date(nowMs + 8 * 3600 * 1000);
  return {
    y: d.getUTCFullYear(),
    m: d.getUTCMonth() + 1,
    d: d.getUTCDate(),
    hh: d.getUTCHours(),
    mm: d.getUTCMinutes(),
    minutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
    dateStr: d.toISOString().slice(0, 10),
  };
}

export function formatBjDateTime(nowMs) {
  const d = new Date(nowMs + 8 * 3600 * 1000);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

export function packOnePoint(t, p) {
  if (!p || !isIsoDate(p.date)) return null;
  if (t === 'income') {
    const w = toNum(p.wanshou !== undefined ? p.wanshou : p.w);
    if (w === null) return null;
    const y7raw = p.yield7d_pct !== undefined ? p.yield7d_pct : (p.y7 !== undefined ? p.y7 : p.yield7d);
    const y7 = toNum(y7raw);
    return [0, Math.round(w * 10000), null, y7 === null ? null : Math.round(y7 * 10000)];
  }
  const u = toNum(p.unit_nav !== undefined ? p.unit_nav : (p.nav !== undefined ? p.nav : p.close));
  if (u === null || u <= 0) return null;
  const c = toNum(p.change_pct !== undefined ? p.change_pct : p.changePct);
  return [0, Math.round(u * 100000), c === null ? null : Math.round(c * 100), null];
}

// Merge new raw points ({date, unit_nav, change_pct, wanshou, yield7d_pct}) into packedCurve.
// Keeps maxPoints latest disclosure dates, sorted ascending by date.
export function mergeCurvePoints(existing, newPoints, typeHint, maxPoints = 150) {
  let t = typeHint || (existing && existing.t) || 'nav';
  // Never let a generic NAV cross-section estimate downgrade an authoritative income/market curve type.
  if (existing && existing.t === 'income' && t === 'nav') t = 'income';
  if (existing && existing.t === 'market' && t !== 'income') t = 'market';
  const map = new Map();
  if (existing && existing.d0 && Array.isArray(existing.rows)) {
    const d0n = dayNum(existing.d0);
    for (const r of existing.rows) {
      const d = isoFromDayNum(d0n + r[0]);
      map.set(d, [r[1], r[2] === undefined ? null : r[2], r[3] === undefined ? null : r[3]]);
    }
  }
  let added = 0;
  for (const p of newPoints || []) {
    const row = packOnePoint(t, p);
    if (!row) continue;
    const had = map.has(p.date);
    map.set(p.date, [row[1], row[2], row[3]]);
    if (!had) added++;
  }
  if (map.size === 0) return { curve: existing || null, changed: false, added: 0, latestDate: null, count: 0 };
  const dates = Array.from(map.keys()).sort();
  const kept = dates.length > maxPoints ? dates.slice(dates.length - maxPoints) : dates;
  const d0 = kept[0];
  const d0n = dayNum(d0);
  const rows = kept.map((d) => {
    const v = map.get(d);
    return [d0n + 0 - d0n + (dayNum(d) - d0n), v[0], v[1], v[2]];
  });
  const curve = { t, d0, rows };
  const changed = JSON.stringify(curve) !== JSON.stringify(existing || null);
  return { curve, changed, added, latestDate: kept[kept.length - 1], count: kept.length };
}

export function unpackCurve(packed) {
  if (!packed || !packed.d0 || !Array.isArray(packed.rows)) return { t: packed ? packed.t : null, points: [] };
  const d0n = dayNum(packed.d0);
  const points = packed.rows.map((r) => {
    const date = isoFromDayNum(d0n + r[0]);
    if (packed.t === 'income') {
      return {
        date,
        wanshou: r[1] / 10000,
        yield7d_pct: r[3] === null || r[3] === undefined ? null : r[3] / 10000,
      };
    }
    return {
      date,
      unit_nav: r[1] / 100000,
      change_pct: r[2] === null || r[2] === undefined ? null : r[2] / 100,
    };
  });
  return { t: packed.t, d0: packed.d0, points };
}

const VALID_UK = new Set(['nav', 'income', 'market']);
const VALID_ST = new Set(['open', 'unopen', 'closed', 'unknown']);
const VALID_SRC = new Set(['fund', 'icbc', 'ccb', 'cmb', 'bocwm', 'tencent']);

// Normalize and encode a 13-column cross-section item [key, code, name, mgr, uk, nd, nav, w, y7, rk, st, src, ex].
export function encodeCrossSectionItem(rec) {
  const key = String(rec.key || rec.provider_key || '').trim();
  if (!key) throw new Error('cross-section key required');
  const src = VALID_SRC.has(rec.src) ? rec.src : (key.includes(':') ? key.split(':')[0] : '');
  if (!VALID_SRC.has(src)) throw new Error(`invalid cross-section src for key ${key}`);
  const code = String(rec.code || key.slice(key.indexOf(':') + 1) || '').trim();
  const uk = VALID_UK.has(rec.uk) ? rec.uk : 'nav';
  const name = String(rec.name || code).trim() || code;
  const mgr = rec.mgr === null || rec.mgr === undefined ? '' : String(rec.mgr).trim();
  const ndRaw = rec.nd || rec.nav_date || '';
  const nd = isIsoDate(ndRaw) ? ndRaw : (typeof ndRaw === 'string' && /^\d{4}-\d{2}-\d{2}/.test(ndRaw) ? ndRaw.slice(0, 10) : '');
  let nav = toNum(rec.nav !== undefined ? rec.nav : rec.unit_nav);
  const w = toNum(rec.w !== undefined ? rec.w : rec.wanshou);
  const y7 = toNum(rec.y7 !== undefined ? rec.y7 : rec.yield7d_pct);
  if (uk === 'income') nav = null; // never put wanshou into nav
  const rkRaw = rec.rk !== undefined ? rec.rk : rec.risk;
  let rk = rkRaw ? String(rkRaw).trim() : '';
  const mRk = rk.match(/R[1-5]/i);
  rk = mRk ? mRk[0].toUpperCase() : '';
  const stRaw = rec.st !== undefined ? rec.st : rec.status;
  const st = VALID_ST.has(stRaw) ? stRaw : 'unknown';
  let ex = null;
  if (Array.isArray(rec.ex)) {
    ex = new Array(7);
    for (let i = 0; i < 7; i++) {
      const v = rec.ex[i];
      if (i === 0 || i === 1) ex[i] = v === null || v === undefined || v === '' ? null : String(v);
      else ex[i] = toNum(v);
    }
    const dd60 = toNum(rec.ex[7]);
    if (dd60 !== null) ex.push(dd60);
    if (ex.every((v) => v === null)) ex = null;
  }
  return [key, code, name, mgr, uk, nd, nav, w, y7, rk, st, src, ex];
}

export function decodeCrossSectionItem(row) {
  return { key: row[0], code: row[1], name: row[2], mgr: row[3], uk: row[4], nd: row[5], nav: row[6], w: row[7], y7: row[8], rk: row[9], st: row[10], src: row[11], ex: row[12] };
}

// ---- Binary / gzip / sha256 helpers ----

export function toArrayBuffer(val) {
  if (val instanceof ArrayBuffer) return val;
  if (ArrayBuffer.isView(val)) {
    return val.buffer.slice(val.byteOffset, val.byteOffset + val.byteLength);
  }
  if (Array.isArray(val)) return new Uint8Array(val).buffer;
  throw new Error(`unsupported BLOB value type: ${typeof val}`);
}

export function bufToHex(buf) {
  const u8 = new Uint8Array(buf);
  return bytesToHexLocal(u8);
}

function bytesToHexLocal(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i++) s += u8[i].toString(16).padStart(2, '0');
  return s;
}

export async function sha256Hex(data) {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : toArrayBuffer(data);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return bufToHex(digest);
}

export async function gzipCompressString(str) {
  const bytes = new TextEncoder().encode(str);
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  const ab = await new Response(stream).arrayBuffer();
  const sha256 = await sha256Hex(ab);
  return { ab, sha256, byteLen: ab.byteLength };
}

export async function gunzipToString(blobVal) {
  const ab = toArrayBuffer(blobVal);
  const stream = new Blob([ab]).stream().pipeThrough(new DecompressionStream('gzip'));
  return await new Response(stream).text();
}

export async function writeShard(db, path, jsonValue) {
  const str = typeof jsonValue === 'string' ? jsonValue : JSON.stringify(jsonValue);
  const { ab, sha256, byteLen } = await gzipCompressString(str);
  const res = await db.prepare(
    'INSERT INTO pub_shards(path, bytes, sha256, byte_len, updated_at) VALUES(?,?,?,?,?) ' +
    'ON CONFLICT(path) DO UPDATE SET bytes=excluded.bytes, sha256=excluded.sha256, byte_len=excluded.byte_len, updated_at=excluded.updated_at ' +
    'WHERE excluded.sha256 != pub_shards.sha256',
  ).bind(path, ab, sha256, byteLen, new Date().toISOString()).run();
  return { path, sha256, byteLen, written: Number((res && res.meta && res.meta.changes) || 0) > 0 };
}

export async function readShardJson(db, path) {
  const row = await db.prepare('SELECT bytes FROM pub_shards WHERE path = ?').bind(path).first();
  if (!row || row.bytes === null || row.bytes === undefined) return null;
  return JSON.parse(await gunzipToString(row.bytes));
}
