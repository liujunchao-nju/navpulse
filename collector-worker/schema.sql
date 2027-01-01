-- NavPulse v2 Collector Worker schema (idempotent IF NOT EXISTS, never touches syn_* tables).
CREATE TABLE IF NOT EXISTS pub_shards (
  path TEXT PRIMARY KEY,
  bytes BLOB NOT NULL,
  sha256 TEXT NOT NULL,
  byte_len INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS col_kv (
  k TEXT PRIMARY KEY,
  v TEXT
);

CREATE TABLE IF NOT EXISTS col_jobs (
  id TEXT PRIMARY KEY,
  domain TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 50,
  next_run_at INTEGER NOT NULL,
  lease_until INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_col_jobs_domain_next ON col_jobs(domain, next_run_at);

CREATE TABLE IF NOT EXISTS col_cross_section (
  provider_key TEXT PRIMARY KEY,
  group_name TEXT NOT NULL,
  code TEXT NOT NULL,
  code_lower TEXT NOT NULL,
  name TEXT NOT NULL,
  item_json TEXT NOT NULL,
  hash TEXT NOT NULL,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_col_cs_group_key ON col_cross_section(group_name, provider_key);
CREATE INDEX IF NOT EXISTS idx_col_cs_code ON col_cross_section(code_lower);

CREATE TABLE IF NOT EXISTS col_curves (
  provider_key TEXT PRIMARY KEY,
  curve_json TEXT NOT NULL,
  latest_date TEXT,
  count INTEGER,
  bucket INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_col_curves_bucket ON col_curves(bucket, provider_key);

CREATE TABLE IF NOT EXISTS col_rate (
  domain TEXT PRIMARY KEY,
  next_at INTEGER NOT NULL
);
