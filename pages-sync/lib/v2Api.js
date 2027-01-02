// NavPulse v2 D1 同步 API 与公开产品代码订阅队列（零知识、设备令牌鉴权、D1 batch 事务原子写）
// 仅使用 Web 标准 API（Request/Response/URL/Headers/crypto/atob），不依赖 Node 专有模块。

export const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Device-Token',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Max-Age': '86400',
};

export function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, CORS_HEADERS),
  });
}

export function optionsResponse() {
  return new Response(null, { status: 204, headers: Object.assign({}, CORS_HEADERS) });
}

// 同步账本走独立 D1 库（OPS_DB），与采集库隔离，避免采集耗尽免费档 10 万行/天写配额时拖垮同步；
// 未绑定 OPS_DB 的旧部署或单测自动回退 SYNC_DB。
export const opsDb = (env) => (env && env.OPS_DB) || (env && env.SYNC_DB);
const KV_SYNC_PREFIX = 'synq:';

const ALLOWED_ENTITY_TYPES = new Set([
  'tx', 'account', 'instrument_extra', 'balance', 'rule', 'quota', 'watchlist', 'kv_field',
]);
const ALLOWED_KINDS = new Set(['put', 'patch', 'delete', 'confirm']);
const ALLOWED_PROVIDER_HINTS = new Set(['', 'icbc', 'ccb', 'cmb', 'bocwm', 'fund', 'tencent']);
const CODE_RE = /^[A-Za-z0-9]{2,24}$/;
const MAX_CHECKPOINT_PAYLOAD_LEN = 1800000;
const MAX_CHECKPOINT_BODY_BYTES = 2000000;

function randomBytes(len) {
  const out = new Uint8Array(len);
  crypto.getRandomValues(out);
  return out;
}

function bytesToBase64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function randomBase64Url(byteLen) {
  return bytesToBase64Url(randomBytes(byteLen));
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text)));
  const bytes = new Uint8Array(buf);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
  return hex;
}

function isValidBase64Url(str) {
  if (typeof str !== 'string' || str.length === 0) return false;
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(str)) return false;
  const unpadded = str.replace(/=+$/, '');
  if (unpadded.length % 4 === 1) return false;
  if (str.length > unpadded.length && str.length % 4 !== 0) return false;
  try {
    const b64 = unpadded.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (unpadded.length % 4)) % 4);
    atob(b64);
    return true;
  } catch (_e) {
    return false;
  }
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

async function readJsonBody(request, allowEmpty = false) {
  let text = '';
  try {
    text = await request.text();
  } catch (_e) {
    return { ok: false };
  }
  if (!text || !text.trim()) {
    return allowEmpty ? { ok: true, body: {} } : { ok: false };
  }
  try {
    const body = JSON.parse(text);
    return { ok: true, body };
  } catch (_e) {
    return { ok: false };
  }
}

function extractToken(request) {
  const auth = request.headers.get('Authorization') || '';
  if (/^Bearer\s+/i.test(auth)) {
    const t = auth.replace(/^Bearer\s+/i, '').trim();
    if (t) return t;
  }
  const xt = request.headers.get('X-Device-Token') || '';
  return xt.trim();
}

async function authenticateDevice(request, env, vaultId) {
  const token = extractToken(request);
  if (!token || token.length > 512) return null;
  const tokenHash = await sha256Hex(token);
  const row = await opsDb(env).prepare(
    'SELECT vault_id, device_id, token_hash, revoked FROM syn_devices WHERE vault_id = ? AND token_hash = ? AND revoked = 0 LIMIT 1'
  ).bind(vaultId, tokenHash).first();
  return row || null;
}

function validateOpItem(op) {
  if (!isPlainObject(op)) return '操作必须是对象';
  if (typeof op.op_id !== 'string' || op.op_id.length < 1 || op.op_id.length > 80) {
    return 'op_id 必须为 1..80 字符的非空字符串';
  }
  if (typeof op.entity_type !== 'string' || !ALLOWED_ENTITY_TYPES.has(op.entity_type)) {
    return 'entity_type 不在允许白名单内';
  }
  if (typeof op.kind !== 'string' || !ALLOWED_KINDS.has(op.kind)) {
    return 'kind 不在允许白名单内';
  }
  if (typeof op.entity_id !== 'string' || op.entity_id.length < 1 || op.entity_id.length > 512) {
    return 'entity_id 必须为 1..512 字符的非空字符串';
  }
  if (typeof op.hlc !== 'string' || op.hlc.length < 1 || op.hlc.length > 256) {
    return 'hlc 必须为字符串';
  }
  if (typeof op.payload_enc !== 'string' || op.payload_enc.length < 20 || op.payload_enc.length > 32768) {
    return 'payload_enc 长度必须在 20..32768 字符之间';
  }
  if (!isValidBase64Url(op.payload_enc)) {
    return 'payload_enc 不是合法的 base64url 字符串';
  }
  return null;
}

function validateCodeEntry(item) {
  if (!isPlainObject(item)) return { error: '条目必须是对象' };
  if (typeof item.code !== 'string' || !CODE_RE.test(item.code)) {
    return { error: 'code 必须匹配 /^[A-Za-z0-9]{2,24}$/' };
  }
  let providerHint = '';
  if (item.provider_hint !== undefined && item.provider_hint !== null) {
    if (typeof item.provider_hint !== 'string' || !ALLOWED_PROVIDER_HINTS.has(item.provider_hint)) {
      return { error: 'provider_hint 不在允许白名单内' };
    }
    providerHint = item.provider_hint;
  }
  return { value: { code: item.code.toUpperCase(), provider_hint: providerHint } };
}

async function bumpRateLimit(env, bucket, windowStart, increment) {
  const res = await opsDb(env).prepare(
    'INSERT INTO syn_rate_limits (bucket, count, window_start) VALUES (?, ?, ?) ' +
    'ON CONFLICT(bucket) DO UPDATE SET count = syn_rate_limits.count + excluded.count, window_start = excluded.window_start ' +
    'RETURNING count'
  ).bind(bucket, increment, windowStart).all();
  const rows = res && Array.isArray(res.results) ? res.results : [];
  return Number((rows[0] && rows[0].count) || 0);
}

async function maybeCleanupRateLimits(env, nowWindowStartSec) {
  try {
    const r = crypto.getRandomValues(new Uint32Array(1))[0] / 4294967296;
    if (r < 0.01) {
      await opsDb(env).prepare('DELETE FROM syn_rate_limits WHERE window_start < ?').bind(nowWindowStartSec - 86400).run();
    }
  } catch (_e) {
    // 懒清理尽力而为，不影响主流程
  }
}

async function handleCreateVault(request, env) {
  const parsed = await readJsonBody(request, true);
  if (!parsed.ok || !isPlainObject(parsed.body)) {
    return jsonResponse({ error: 'bad_json', message: '请求体必须是合法 JSON 对象' }, 400);
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const minuteStart = nowSec - (nowSec % 60);
  const ip = request.headers.get('CF-Connecting-IP') || 'test-ip';
  const ipHash = await sha256Hex(ip);
  const count = await bumpRateLimit(env, `createvault|${ipHash}|${minuteStart}`, minuteStart, 1);
  await maybeCleanupRateLimits(env, minuteStart);
  if (count > 5) {
    return jsonResponse({ error: 'rate_limited', message: '创建账本空间过于频繁，请稍后再试' }, 429);
  }

  const vaultId = randomBase64Url(16);
  const deviceId = randomBase64Url(16);
  const deviceToken = randomBase64Url(32);
  const tokenHash = await sha256Hex(deviceToken);
  const rawLabel = parsed.body.device_label !== undefined ? parsed.body.device_label : parsed.body.label;
  const label = rawLabel === undefined || rawLabel === null ? '' : String(rawLabel).slice(0, 120);
  const nowIso = new Date().toISOString();

  try {
    await opsDb(env).batch([
      opsDb(env).prepare('INSERT INTO syn_vaults (vault_id, created_at) VALUES (?, ?)').bind(vaultId, nowIso),
      opsDb(env).prepare(
        'INSERT INTO syn_devices (vault_id, device_id, token_hash, label, revoked, created_at) VALUES (?, ?, ?, ?, 0, ?)'
      ).bind(vaultId, deviceId, tokenHash, label, nowIso),
    ]);
  } catch (err) {
    return jsonResponse({ error: 'create_failed', message: String((err && err.message) || err) }, 500);
  }
  return jsonResponse({ vault_id: vaultId, device_id: deviceId, device_token: deviceToken }, 200);
}

async function handlePairDevice(request, env, vaultId) {
  const parsed = await readJsonBody(request, true);
  if (!parsed.ok || !isPlainObject(parsed.body)) {
    return jsonResponse({ error: 'bad_json', message: '请求体必须是合法 JSON 对象' }, 400);
  }
  const rawLabel = parsed.body.device_label !== undefined ? parsed.body.device_label : parsed.body.label;
  const label = rawLabel === undefined || rawLabel === null ? '' : String(rawLabel).slice(0, 120);
  const deviceId = randomBase64Url(16);
  const deviceToken = randomBase64Url(32);
  const tokenHash = await sha256Hex(deviceToken);
  const nowIso = new Date().toISOString();
  await opsDb(env).prepare(
    'INSERT INTO syn_devices (vault_id, device_id, token_hash, label, revoked, created_at) VALUES (?, ?, ?, ?, 0, ?)'
  ).bind(vaultId, deviceId, tokenHash, label, nowIso).run();
  return jsonResponse({ device_id: deviceId, device_token: deviceToken, device_label: label }, 200);
}

async function handleRevokeDevice(env, vaultId, targetDeviceId) {
  // 单条条件 UPDATE 在 SQLite/D1 内原子完成：仅当吊销后仍至少剩 1 个未吊销设备时才更新，杜绝并发双双自锁
  const res = await opsDb(env).prepare(
    'UPDATE syn_devices SET revoked = 1 WHERE vault_id = ? AND device_id = ? AND revoked = 0 ' +
    'AND (SELECT COUNT(*) FROM syn_devices WHERE vault_id = ? AND revoked = 0) > 1'
  ).bind(vaultId, targetDeviceId, vaultId).run();

  const changes = Number((res && res.meta && res.meta.changes) || 0);
  if (changes === 1) return jsonResponse({ ok: true }, 200);

  const target = await opsDb(env).prepare(
    'SELECT device_id, revoked FROM syn_devices WHERE vault_id = ? AND device_id = ? LIMIT 1'
  ).bind(vaultId, targetDeviceId).first();
  if (!target) return jsonResponse({ error: 'device_not_found', message: '目标设备不存在' }, 404);
  if (Number(target.revoked) === 1) return jsonResponse({ ok: true }, 200);
  return jsonResponse({ error: 'would_lock_out', message: '不能吊销最后一个有效设备，否则将导致账本无法访问' }, 400);
}

const KV_SYNC_DIRTY_PREFIX = 'synq_dirty:';

function timingSafeEqualAdmin(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diff === 0;
}

async function hasKvEmergencyOps(env, vaultId) {
  if (!env || env.SYNC_KV_FALLBACK === '0') return false;
  const kv = env.SHARDS_KV;
  if (!kv || typeof kv.get !== 'function' || typeof kv.list !== 'function') return false;
  try {
    return (await kv.get(KV_SYNC_DIRTY_PREFIX + vaultId)) === '1';
  } catch (_e) {
    return false;
  }
}

async function handleHead(env, vaultId) {
  if (await hasKvEmergencyOps(env, vaultId)) {
    try { await flushKvOpsToD1(env, vaultId); } catch (_e) {}
  }
  const row = await opsDb(env).prepare(
    'SELECT COALESCE(MAX(seq), 0) AS latest_seq, COALESCE(MIN(seq), 0) AS min_op_seq, MAX(created_at) AS updated_at FROM syn_ops WHERE vault_id = ?'
  ).bind(vaultId).first();
  let checkpointSeq = 0;
  try {
    const cpRow = await opsDb(env).prepare(
      'SELECT COALESCE(upto_seq, 0) AS upto_seq FROM syn_checkpoints WHERE vault_id = ? LIMIT 1'
    ).bind(vaultId).first();
    checkpointSeq = Number((cpRow && cpRow.upto_seq) || 0);
  } catch (_e) {}
  let maxKv = 0;
  if (await hasKvEmergencyOps(env, vaultId)) {
    const kv = env.SHARDS_KV;
    try {
      const listed = await kv.list({ prefix: KV_SYNC_PREFIX + vaultId + ':' });
      for (const k of (listed.keys || [])) {
        const raw = await kv.get(k.name);
        if (!raw) continue;
        try { maxKv = Math.max(maxKv, Number(JSON.parse(raw).seq) || 0); } catch (_e) {}
      }
    } catch (_e) {}
  }
  return jsonResponse({
    latest_seq: Math.max(Number((row && row.latest_seq) || 0), maxKv),
    min_op_seq: Number((row && row.min_op_seq) || 0),
    checkpoint_seq: checkpointSeq,
    updated_at: (row && row.updated_at) || null,
  }, 200);
}

async function ensurePrunedOpIdsTable(env) {
  await opsDb(env).prepare(
    'CREATE TABLE IF NOT EXISTS syn_pruned_op_ids (vault_id TEXT NOT NULL, op_id TEXT NOT NULL, PRIMARY KEY (vault_id, op_id))'
  ).run();
}

async function handleGetOps(url, env, vaultId) {
  const rawSince = url.searchParams.get('since_seq');
  let sinceSeq = 0;
  if (rawSince !== null && rawSince !== '') {
    if (!/^\d+$/.test(rawSince)) {
      return jsonResponse({ error: 'invalid_since_seq', message: 'since_seq 必须是非负整数' }, 400);
    }
    sinceSeq = Number(rawSince);
    if (!Number.isSafeInteger(sinceSeq)) {
      return jsonResponse({ error: 'invalid_since_seq', message: 'since_seq 超出安全整数范围' }, 400);
    }
  }

  const rawLimit = url.searchParams.get('limit');
  let limit = 500;
  if (rawLimit !== null && rawLimit !== '') {
    if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1) {
      return jsonResponse({ error: 'invalid_limit', message: 'limit 必须是正整数' }, 400);
    }
    limit = Math.min(Number(rawLimit), 500);
  }

  const headRow = await opsDb(env).prepare(
    'SELECT COALESCE(MAX(seq), 0) AS latest_seq, COALESCE(MIN(seq), 0) AS min_op_seq FROM syn_ops WHERE vault_id = ?'
  ).bind(vaultId).first();
  const minOpSeq = Number((headRow && headRow.min_op_seq) || 0);
  const latestSeq = Number((headRow && headRow.latest_seq) || 0);
  if (minOpSeq > 1 && sinceSeq < minOpSeq - 1) {
    let checkpointSeq = 0;
    try {
      const cpRow = await opsDb(env).prepare(
        'SELECT COALESCE(upto_seq, 0) AS upto_seq FROM syn_checkpoints WHERE vault_id = ? LIMIT 1'
      ).bind(vaultId).first();
      checkpointSeq = Number((cpRow && cpRow.upto_seq) || 0);
    } catch (_e) {}
    return jsonResponse({
      error: 'checkpoint_required',
      message: '请求区间已被快照压缩，请先拉取最新加密检查点后再增量同步',
      min_op_seq: minOpSeq,
      checkpoint_seq: checkpointSeq,
      latest_seq: latestSeq,
    }, 409);
  }

  const listRes = await opsDb(env).prepare(
    'SELECT seq, op_id, device_id, entity_type, entity_id, kind, hlc, payload_enc FROM syn_ops ' +
    'WHERE vault_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?'
  ).bind(vaultId, sinceSeq, limit + 1).all();

  const d1Rows = Array.isArray(listRes.results) ? listRes.results : [];
  const kvRows = [];
  if (await hasKvEmergencyOps(env, vaultId)) {
    const kv = env.SHARDS_KV;
    try {
      const listed = await kv.list({ prefix: KV_SYNC_PREFIX + vaultId + ':' });
      for (const k of (listed.keys || [])) {
        const raw = await kv.get(k.name);
        if (!raw) continue;
        try {
          const op = JSON.parse(raw);
          if (Number(op.seq) > sinceSeq) kvRows.push(op);
        } catch (_e) {}
      }
    } catch (_e) {}
  }
  const merged = d1Rows.concat(kvRows).sort((a, b) => Number(a.seq) - Number(b.seq));
  const hasMore = merged.length > limit;
  const ops = (hasMore ? merged.slice(0, limit) : merged).map((r) => ({
    seq: Number(r.seq),
    op_id: r.op_id,
    device_id: r.device_id,
    entity_type: r.entity_type,
    entity_id: r.entity_id,
    kind: r.kind,
    hlc: r.hlc,
    payload_enc: r.payload_enc,
  }));
  const maxKvSeq = kvRows.reduce((m, r) => Math.max(m, Number(r.seq) || 0), 0);
  return jsonResponse({
    ops,
    latest_seq: Math.max(Number((headRow && headRow.latest_seq) || 0), maxKvSeq),
    has_more: hasMore,
  }, 200);
}

// D1 写配额耗尽时的应急队列：KV 免费 1000 写/天独立于 D1，且带 16h TTL。
// 解冻后由下一次 POST 自动回写 D1 并删除 KV 键，保证最终回归单一 D1 事务序列。
async function flushKvOpsToD1(env, vaultId) {
  const kv = env.SHARDS_KV;
  if (!kv || typeof kv.list !== 'function') return;
  if (!(await hasKvEmergencyOps(env, vaultId))) return;
  const listed = await kv.list({ prefix: KV_SYNC_PREFIX + vaultId + ':' });
  const keys = (listed.keys || []).map((k) => k.name);
  if (!keys.length) {
    try { await kv.delete(KV_SYNC_DIRTY_PREFIX + vaultId); } catch (_e) {}
    return;
  }
  const pending = [];
  const pendingKeys = [];
  for (const key of keys) {
    try {
      const raw = await kv.get(key);
      if (raw) {
        pending.push(JSON.parse(raw));
        pendingKeys.push(key);
      }
    } catch (_e) {}
  }
  if (!pending.length) return;
  pending.sort((a, b) => Number(a.seq) - Number(b.seq));
  await opsDb(env).batch(pending.map((op) => opsDb(env).prepare(
    'INSERT INTO syn_ops (vault_id, seq, op_id, device_id, entity_type, entity_id, kind, hlc, payload_enc, created_at) ' +
    'SELECT ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ?, ?, ?, ?, ?, ? FROM syn_ops WHERE vault_id = ? ' +
    'ON CONFLICT(vault_id, op_id) DO NOTHING'
  ).bind(vaultId, op.op_id, op.device_id, op.entity_type, op.entity_id, op.kind, op.hlc, op.payload_enc, op.created_at, vaultId)));
  for (const key of pendingKeys) await kv.delete(key);
  try {
    const remain = await kv.list({ prefix: KV_SYNC_PREFIX + vaultId + ':' });
    if (!(remain.keys && remain.keys.length)) {
      await kv.delete(KV_SYNC_DIRTY_PREFIX + vaultId);
    }
  } catch (_e) {}
}

async function writeKvOps(env, vaultId, ops, deviceId) {
  if (!env || env.SYNC_KV_FALLBACK === '0') return null;
  const kv = env.SHARDS_KV;
  if (!kv || typeof kv.put !== 'function') return null;
  let d1MaxSeq = 0;
  try {
    const row = await opsDb(env).prepare('SELECT COALESCE(MAX(seq), 0) AS latest_seq FROM syn_ops WHERE vault_id = ?').bind(vaultId).first();
    d1MaxSeq = Number((row && row.latest_seq) || 0);
  } catch (_e) {}
  const nowIso = new Date().toISOString();
  const ids = [];
  let maxSeq = d1MaxSeq;
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    const key = KV_SYNC_PREFIX + vaultId + ':' + op.op_id;
    let existingSeq = 0;
    if (typeof kv.get === 'function') {
      try {
        const prevRaw = await kv.get(key);
        if (prevRaw) existingSeq = Number(JSON.parse(prevRaw).seq) || 0;
      } catch (_e) {}
    }
    if (existingSeq > 0) {
      maxSeq = Math.max(maxSeq, existingSeq);
      ids.push(op.op_id);
      continue;
    }
    const nextSeq = maxSeq + 1;
    maxSeq = nextSeq;
    const val = {
      seq: nextSeq, op_id: op.op_id, device_id: deviceId,
      entity_type: op.entity_type, entity_id: op.entity_id, kind: op.kind,
      hlc: op.hlc, payload_enc: op.payload_enc, created_at: nowIso,
    };
    await kv.put(key, JSON.stringify(val), { expirationTtl: 16 * 3600 });
    ids.push(op.op_id);
  }
  await kv.put(KV_SYNC_DIRTY_PREFIX + vaultId, '1', { expirationTtl: 16 * 3600 });
  return { ids, latest_seq: maxSeq };
}

async function handlePostOps(request, env, vaultId, deviceId) {
  const parsed = await readJsonBody(request, false);
  if (!parsed.ok || !isPlainObject(parsed.body) || !Array.isArray(parsed.body.ops)) {
    return jsonResponse({ error: 'invalid_ops', message: 'body 必须包含 ops 数组' }, 400);
  }
  const ops = parsed.body.ops;
  if (ops.length < 1 || ops.length > 200) {
    return jsonResponse({ error: 'invalid_ops', message: 'ops 数量必须在 1..200 之间' }, 400);
  }
  for (let i = 0; i < ops.length; i++) {
    const errMsg = validateOpItem(ops[i]);
    if (errMsg) {
      return jsonResponse({ error: 'invalid_op', message: `第 ${i + 1} 条操作非法：${errMsg}` }, 400);
    }
  }

  // D1 恢复写入时先把 KV 应急队列回写并清理
  try { await flushKvOpsToD1(env, vaultId); } catch (_e) {}
  try { await ensurePrunedOpIdsTable(env); } catch (_e) {}

  // 每条 INSERT 在 D1 batch 事务内顺序执行：按当时 MAX(seq)+1 分配 vault 内序号；
  // op_id 已在 syn_ops 或已被压缩归档的 syn_pruned_op_ids 中时均跳过，严格保证跨压缩周期重试幂等。
  const buildStatements = () => {
    const nowIso = new Date().toISOString();
    const stmts = ops.map((op) => opsDb(env)
      .prepare(
        'INSERT INTO syn_ops (vault_id, seq, op_id, device_id, entity_type, entity_id, kind, hlc, payload_enc, created_at) ' +
        'SELECT ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ?, ?, ?, ?, ?, ? FROM syn_ops WHERE vault_id = ? ' +
        'AND NOT EXISTS (SELECT 1 FROM syn_pruned_op_ids WHERE vault_id = ? AND op_id = ?) ' +
        'ON CONFLICT(vault_id, op_id) DO NOTHING'
      )
      .bind(vaultId, op.op_id, deviceId, op.entity_type, op.entity_id, op.kind, op.hlc, op.payload_enc, nowIso, vaultId, vaultId, op.op_id));
    stmts.push(opsDb(env).prepare('SELECT COALESCE(MAX(seq), 0) AS latest_seq FROM syn_ops WHERE vault_id = ?').bind(vaultId));
    return stmts;
  };

  let results = null;
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      results = await opsDb(env).batch(buildStatements());
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      const msg = String((err && err.message) || err || '');
      const isSeqUnique = /UNIQUE constraint failed:\s*syn_ops\.(vault_id,\s*seq|seq)/i.test(msg) ||
        (/UNIQUE/i.test(msg) && /syn_ops\.seq/i.test(msg));
      if (!isSeqUnique || attempt >= 1) break;
    }
  }
  if (!results) {
    const msg = String((lastErr && lastErr.message) || lastErr || '');
    const isWriteLimit = /daily row write limit|7500/i.test(msg);
    if (isWriteLimit) {
      const kvRes = await writeKvOps(env, vaultId, ops, deviceId);
      if (kvRes) {
        return jsonResponse({
          ok: true, accepted: ops.length, duplicated: 0, latest_seq: kvRes.latest_seq,
          kv_deferred: true, kv_op_ids: kvRes.ids,
          message: '云端 D1 当日写入配额已满，本批已安全暂存到应急队列，同步与多端合并继续可用',
        }, 200);
      }
      return jsonResponse({ error: 'd1_write_limit', message: '云端当日写入配额已满，本批已保留待重试（北京时间早 8 点自动恢复）' }, 503);
    }
    return jsonResponse({ error: 'batch_failed', message: '批量写入失败，事务已回滚，请重试：' + msg.slice(0, 200) }, 500);
  }

  let accepted = 0;
  for (let i = 0; i < ops.length; i++) {
    const ch = Number(results[i] && results[i].meta && results[i].meta.changes) || 0;
    if (ch > 0) accepted += 1;
  }
  const duplicated = ops.length - accepted;
  const lastRes = results[results.length - 1];
  const latestSeq = Number((lastRes && lastRes.results && lastRes.results[0] && lastRes.results[0].latest_seq) || 0);
  void lastErr;
  return jsonResponse({ ok: true, accepted, duplicated, latest_seq: latestSeq }, 200);
}

async function handleGetCheckpoint(env, vaultId) {
  const row = await opsDb(env).prepare(
    'SELECT upto_seq, payload_enc, updated_at FROM syn_checkpoints WHERE vault_id = ? LIMIT 1'
  ).bind(vaultId).first();
  if (!row) return jsonResponse({ upto_seq: 0, payload_enc: null, updated_at: null }, 200);
  return jsonResponse({
    upto_seq: Number(row.upto_seq),
    payload_enc: row.payload_enc,
    updated_at: row.updated_at || null,
  }, 200);
}

async function handlePutCheckpoint(request, env, vaultId) {
  const contentLength = Number(request.headers.get('Content-Length') || 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_CHECKPOINT_BODY_BYTES) {
    return jsonResponse({ error: 'too_large', message: '检查点密文超过大小上限' }, 413);
  }
  const parsed = await readJsonBody(request, false);
  if (!parsed.ok || !isPlainObject(parsed.body)) {
    return jsonResponse({ error: 'invalid_envelope', message: '请求体必须是 JSON 对象' }, 400);
  }
  const body = parsed.body;
  if (typeof body.payload_enc === 'string' && body.payload_enc.length > MAX_CHECKPOINT_PAYLOAD_LEN) {
    return jsonResponse({ error: 'too_large', message: 'payload_enc 长度不能超过 1800000 字符' }, 413);
  }
  if (!Number.isInteger(body.upto_seq) || body.upto_seq < 0) {
    return jsonResponse({ error: 'invalid_envelope', message: 'upto_seq 必须是非负整数' }, 400);
  }
  if (typeof body.payload_enc !== 'string' || body.payload_enc.length === 0 || !isValidBase64Url(body.payload_enc)) {
    return jsonResponse({ error: 'invalid_payload_enc', message: 'payload_enc 必须是合法的 base64url 字符串' }, 400);
  }

  const headRow = await opsDb(env).prepare(
    'SELECT COALESCE(MAX(seq), 0) AS latest_seq FROM syn_ops WHERE vault_id = ?'
  ).bind(vaultId).first();
  const latestSeq = Number((headRow && headRow.latest_seq) || 0);
  if (body.compact && body.upto_seq > latestSeq) {
    return jsonResponse({ error: 'invalid_upto_seq', message: '压缩检查点 upto_seq 不能超过当前 latest_seq' }, 400);
  }
  const prevCp = await opsDb(env).prepare(
    'SELECT upto_seq, payload_enc FROM syn_checkpoints WHERE vault_id = ? LIMIT 1'
  ).bind(vaultId).first();
  const prevUpto = Number((prevCp && prevCp.upto_seq) || 0);
  if (body.compact && prevCp && body.upto_seq < prevUpto) {
    return jsonResponse({ error: 'stale_checkpoint', message: '已有更新的检查点，忽略过期压缩请求', upto_seq: prevUpto }, 409);
  }

  const nowIso = new Date().toISOString();
  const upRes = await opsDb(env).prepare(
    'INSERT INTO syn_checkpoints (vault_id, upto_seq, payload_enc, updated_at) VALUES (?, ?, ?, ?) ' +
    'ON CONFLICT(vault_id) DO UPDATE SET upto_seq = excluded.upto_seq, payload_enc = excluded.payload_enc, updated_at = excluded.updated_at ' +
    'WHERE excluded.upto_seq > syn_checkpoints.upto_seq OR (excluded.upto_seq = syn_checkpoints.upto_seq AND excluded.payload_enc = syn_checkpoints.payload_enc)'
  ).bind(vaultId, body.upto_seq, body.payload_enc, nowIso).run();
  const claimed = Number((upRes && upRes.meta && upRes.meta.changes) || 0) > 0;
  if (!claimed && body.compact) {
    return jsonResponse({ error: 'stale_checkpoint', message: '检查点并发写入已被更新版本认领', upto_seq: prevUpto }, 409);
  }

  let compactedDeleted = 0;
  if (body.compact === true && body.upto_seq > 0 && claimed) {
    const keepTail = Math.max(50, Math.min(1000, Number(body.keep_tail || 200) || 200));
    const cutoff = Math.max(0, body.upto_seq - keepTail);
    if (cutoff > 0) {
      await ensurePrunedOpIdsTable(env);
      // 先在同批事务中归档将被裁剪操作的 op_id，再安全删除旧操作（严守 seq < MAX(seq)）
      const compRes = await opsDb(env).batch([
        opsDb(env).prepare(
          'INSERT OR IGNORE INTO syn_pruned_op_ids (vault_id, op_id) ' +
          'SELECT vault_id, op_id FROM syn_ops WHERE vault_id = ? AND seq <= ? AND seq < (SELECT COALESCE(MAX(seq), 0) FROM syn_ops WHERE vault_id = ?)'
        ).bind(vaultId, cutoff, vaultId),
        opsDb(env).prepare(
          'DELETE FROM syn_ops WHERE vault_id = ? AND seq <= ? AND seq < (SELECT COALESCE(MAX(seq), 0) FROM syn_ops WHERE vault_id = ?)'
        ).bind(vaultId, cutoff, vaultId),
      ]);
      compactedDeleted = Number((compRes[1] && compRes[1].meta && compRes[1].meta.changes) || 0);
    }
  }
  if (body.compact === true) {
    return jsonResponse({ ok: true, upto_seq: body.upto_seq, compacted_deleted: compactedDeleted }, 200);
  }
  return jsonResponse({ ok: true, upto_seq: body.upto_seq }, 200);
}

async function handleSubscribeCode(request, env) {
  const parsed = await readJsonBody(request, false);
  if (!parsed.ok || !isPlainObject(parsed.body) || !Array.isArray(parsed.body.items)) {
    return jsonResponse({ error: 'invalid_items', message: 'body 必须包含 items 数组' }, 400);
  }
  const items = parsed.body.items;
  if (items.length < 1 || items.length > 50) {
    return jsonResponse({ error: 'invalid_items', message: 'items 长度必须在 1..50 之间' }, 400);
  }
  const normalized = [];
  for (let i = 0; i < items.length; i++) {
    const v = validateCodeEntry(items[i]);
    if (v.error) {
      return jsonResponse({ error: 'invalid_item', message: `第 ${i + 1} 项非法：${v.error}` }, 400);
    }
    normalized.push(v.value);
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const dayStart = nowSec - (nowSec % 86400);
  const ip = request.headers.get('CF-Connecting-IP') || 'test-ip';
  const ipHash = await sha256Hex(ip);
  const totalCount = await bumpRateLimit(env, `subscribecode|${ipHash}|${dayStart}`, dayStart, items.length);
  if (totalCount > 200) {
    return jsonResponse({ error: 'rate_limited', message: '每 IP 每日最多提交 200 条代码订阅' }, 429);
  }

  const nowIso = new Date().toISOString();
  try {
    await env.SYNC_DB.batch(normalized.map((item) => env.SYNC_DB.prepare(
      'INSERT INTO syn_code_requests (code, provider_hint, first_seen_at, last_seen_at, request_count, resolved_at) ' +
      'VALUES (?, ?, ?, ?, 1, NULL) ON CONFLICT(code, provider_hint) DO UPDATE SET ' +
      'last_seen_at = excluded.last_seen_at, request_count = syn_code_requests.request_count + 1, resolved_at = NULL'
    ).bind(item.code, item.provider_hint, nowIso, nowIso)));
  } catch (err) {
    return jsonResponse({ error: 'queue_write_failed', message: String((err && err.message) || err) }, 500);
  }
  await maybeCleanupRateLimits(env, dayStart);
  return jsonResponse({ ok: true, queued: normalized.length }, 200);
}

async function handleGetSubscribeQueue(url, env) {
  const rawLimit = url.searchParams.get('limit');
  let limit = 200;
  if (rawLimit !== null && rawLimit !== '') {
    const n = Number(rawLimit);
    if (!/^\d+$/.test(rawLimit) || !Number.isFinite(n) || n < 1) limit = 200;
    else limit = Math.min(Math.floor(n), 500);
  }
  const res = await env.SYNC_DB.prepare(
    'SELECT code, provider_hint, request_count, last_seen_at FROM syn_code_requests ' +
    'ORDER BY CASE WHEN resolved_at IS NULL THEN 0 ELSE 1 END ASC, request_count DESC, last_seen_at DESC, code ASC, provider_hint ASC ' +
    'LIMIT ?'
  ).bind(limit).all();
  const rows = Array.isArray(res.results) ? res.results : [];
  return jsonResponse({
    items: rows.map((r) => ({
      code: r.code,
      provider_hint: r.provider_hint,
      request_count: Number(r.request_count),
      last_seen_at: r.last_seen_at,
    })),
    server_time: new Date().toISOString(),
  }, 200);
}

async function handleAckSubscribeQueue(request, env) {
  const parsed = await readJsonBody(request, false);
  if (!parsed.ok || !isPlainObject(parsed.body) || !Array.isArray(parsed.body.codes)) {
    return jsonResponse({ error: 'invalid_codes', message: 'body 必须包含 codes 数组' }, 400);
  }
  const codes = parsed.body.codes;
  if (codes.length < 1 || codes.length > 100) {
    return jsonResponse({ error: 'invalid_codes', message: 'codes 长度必须在 1..100 之间' }, 400);
  }
  const normalized = [];
  for (let i = 0; i < codes.length; i++) {
    const v = validateCodeEntry(codes[i]);
    if (v.error) {
      return jsonResponse({ error: 'invalid_code', message: `第 ${i + 1} 项非法：${v.error}` }, 400);
    }
    normalized.push(v.value);
  }

  const nowIso = new Date().toISOString();
  const results = await env.SYNC_DB.batch(normalized.map((item) => env.SYNC_DB.prepare(
    'UPDATE syn_code_requests SET resolved_at = ? WHERE code = ? AND provider_hint = ?'
  ).bind(nowIso, item.code, item.provider_hint)));
  let updated = 0;
  for (const r of results) updated += Number((r && r.meta && r.meta.changes) || 0);
  return jsonResponse({ ok: true, updated }, 200);
}

function methodNotAllowed() {
  return jsonResponse({ error: 'method_not_allowed', message: '不支持的请求方法' }, 405);
}

function decodeSegment(seg) {
  try {
    return decodeURIComponent(seg);
  } catch (_e) {
    return seg;
  }
}

export async function handleV2Api(request, env) {
  const url = new URL(request.url);
  const pathname = url.pathname;
  const isSubscribePath = pathname === '/api/subscribe-code' ||
    pathname === '/api/subscribe-queue' ||
    pathname === '/api/subscribe-queue/ack';
  const isV2Path = pathname === '/v2' || pathname.startsWith('/v2/');

  if (!isSubscribePath && !isV2Path) return null;

  if (!env || !opsDb(env)) {
    if (isV2Path) {
      return jsonResponse({ error: 'db_not_bound', message: 'Pages 项目未绑定 D1 数据库 SYNC_DB' }, 503);
    }
  }

  if (isSubscribePath) {
    if (!opsDb(env)) return jsonResponse({ error: 'db_not_bound', message: 'Pages 项目未绑定 D1 数据库 SYNC_DB' }, 503);
    if (pathname === '/api/subscribe-code') return request.method === 'POST' ? handleSubscribeCode(request, env) : methodNotAllowed();
    if (env.COLLECTOR_ADMIN_TOKEN) {
      const gotAdmin = request.headers.get('X-Admin-Token') || '';
      if (!timingSafeEqualAdmin(env.COLLECTOR_ADMIN_TOKEN, gotAdmin)) {
        return jsonResponse({ error: 'forbidden', message: '需要管理员令牌' }, 403);
      }
    }
    if (pathname === '/api/subscribe-queue') return request.method === 'GET' ? handleGetSubscribeQueue(url, env) : methodNotAllowed();
    if (pathname === '/api/subscribe-queue/ack') return request.method === 'POST' ? handleAckSubscribeQueue(request, env) : methodNotAllowed();
  }

  // /v2/vaults 创建接口（无需鉴权，有限速）
  const rawSegments = pathname.split('/').filter(Boolean);
  if (rawSegments.length === 2 && rawSegments[0] === 'v2' && rawSegments[1] === 'vaults') {
    return request.method === 'POST' ? handleCreateVault(request, env) : methodNotAllowed();
  }

  // 所有 /v2/vaults/:vid/... 统一先鉴权，未带/错误/已吊销 token 一律 401，不暴露 vault 是否存在
  if (rawSegments.length >= 3 && rawSegments[0] === 'v2' && rawSegments[1] === 'vaults') {
    const vaultId = decodeSegment(rawSegments[2]);
    const authDevice = await authenticateDevice(request, env, vaultId);
    if (!authDevice) {
      return jsonResponse({ error: 'unauthorized', message: '设备令牌缺失、无效或已吊销' }, 401);
    }

    const deviceId = authDevice.device_id;
    if (rawSegments.length === 4 && rawSegments[3] === 'devices') {
      return request.method === 'POST' ? handlePairDevice(request, env, vaultId) : methodNotAllowed();
    }
    if (rawSegments.length === 5 && rawSegments[3] === 'devices') {
      const targetDeviceId = decodeSegment(rawSegments[4]);
      return request.method === 'DELETE' ? handleRevokeDevice(env, vaultId, targetDeviceId) : methodNotAllowed();
    }
    if (rawSegments.length === 4 && rawSegments[3] === 'head') {
      return request.method === 'GET' ? handleHead(env, vaultId) : methodNotAllowed();
    }
    if (rawSegments.length === 4 && rawSegments[3] === 'ops') {
      if (request.method === 'GET') return handleGetOps(url, env, vaultId);
      if (request.method === 'POST') return handlePostOps(request, env, vaultId, deviceId);
      return methodNotAllowed();
    }
    if (rawSegments.length === 4 && rawSegments[3] === 'checkpoint') {
      if (request.method === 'GET') return handleGetCheckpoint(env, vaultId);
      if (request.method === 'PUT') return handlePutCheckpoint(request, env, vaultId);
      return methodNotAllowed();
    }
    return jsonResponse({ error: 'not_found', message: '接口不存在' }, 404);
  }

  return jsonResponse({ error: 'not_found', message: '接口不存在' }, 404);
}
