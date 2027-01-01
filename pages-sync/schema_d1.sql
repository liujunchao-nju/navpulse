-- NavPulse v2 同步与公开订阅队列 D1 表结构（幂等，可重复执行）
-- 注意：业务序号 syn_ops.seq 按 vault_id 从 1 连续递增，禁止使用全局 AUTOINCREMENT id 充当业务 seq。

CREATE TABLE IF NOT EXISTS syn_vaults (
  vault_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS syn_devices (
  vault_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY (vault_id, device_id)
);

CREATE INDEX IF NOT EXISTS idx_syn_devices_auth
  ON syn_devices (vault_id, token_hash, revoked);

CREATE TABLE IF NOT EXISTS syn_ops (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  vault_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  op_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  hlc TEXT NOT NULL,
  payload_enc TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (vault_id, op_id),
  UNIQUE (vault_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_syn_ops_vault_seq
  ON syn_ops (vault_id, seq);

CREATE TABLE IF NOT EXISTS syn_checkpoints (
  vault_id TEXT PRIMARY KEY,
  upto_seq INTEGER NOT NULL,
  payload_enc TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS syn_code_requests (
  code TEXT NOT NULL,
  provider_hint TEXT NOT NULL DEFAULT '',
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 1,
  resolved_at TEXT,
  PRIMARY KEY (code, provider_hint)
);

CREATE INDEX IF NOT EXISTS idx_syn_code_requests_queue
  ON syn_code_requests (resolved_at, request_count, last_seen_at);

CREATE TABLE IF NOT EXISTS syn_rate_limits (
  bucket TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  window_start INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_syn_rate_limits_window
  ON syn_rate_limits (window_start);

-- Web Push 配置与订阅表（与 pages-sync/lib/pushApi.js 的 ensureSchema 定义完全一致）
CREATE TABLE IF NOT EXISTS pub_config (
  k TEXT PRIMARY KEY,
  v TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS push_subs (
  endpoint TEXT PRIMARY KEY,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  codes_json TEXT NOT NULL DEFAULT '[]',
  seen_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT,
  updated_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_push_subs_updated ON push_subs(updated_at);
