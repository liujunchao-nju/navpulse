import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

function normalizeParam(v) {
  if (v === null) return null;
  const t = typeof v;
  if (t === 'string') return v;
  if (t === 'number') {
    if (!Number.isFinite(v)) throw new TypeError('D1 bind number must be finite');
    return v;
  }
  if (t === 'boolean') return v ? 1 : 0;
  if (t === 'bigint') return Number(v);
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  throw new TypeError(`Unsupported D1 bind value type: ${t}`);
}

function convertValue(v) {
  if (v instanceof Uint8Array) {
    return v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength);
  }
  return v;
}

function convertRow(row) {
  if (!row) return null;
  const out = {};
  for (const [k, v] of Object.entries(row)) out[k] = convertValue(v);
  return out;
}

export class D1PreparedStatementShim {
  constructor(owner, sql, params = []) {
    this._owner = owner;
    this._sql = sql;
    this._params = params;
  }

  bind(...params) {
    return new D1PreparedStatementShim(this._owner, this._sql, params.map(normalizeParam));
  }

  _execSync() {
    const stmt = this._owner._db.prepare(this._sql);
    const rawRows = stmt.all(...this._params);
    const results = rawRows.map(convertRow);
    const metaRow = this._owner._db.prepare('SELECT changes() AS c, last_insert_rowid() AS id').get();
    const isDml = /^\s*(INSERT|UPDATE|DELETE)\b/i.test(this._sql);
    const changes = isDml ? Number(metaRow.c) : 0;
    return {
      results,
      success: true,
      meta: {
        changes,
        last_row_id: Number(metaRow.id),
      },
    };
  }

  async run() {
    return this._execSync();
  }

  async all() {
    return this._execSync();
  }

  async first(colName) {
    const stmt = this._owner._db.prepare(this._sql);
    const row = stmt.get(...this._params);
    if (!row) return null;
    const converted = convertRow(row);
    if (typeof colName === 'string') return converted[colName];
    return converted;
  }
}

export class D1DatabaseShim {
  constructor(dbPath = ':memory:') {
    this._db = new DatabaseSync(dbPath);
    this.beforeBatch = null; // 可选 async hook：在 BEGIN IMMEDIATE 前触发，用于制造并发交错
    this.batchCalls = 0;
  }

  get raw() {
    return this._db;
  }

  exec(sql) {
    this._db.exec(sql);
  }

  prepare(sql) {
    return new D1PreparedStatementShim(this, String(sql), []);
  }

  async batch(statements) {
    if (!Array.isArray(statements)) throw new TypeError('D1 batch expects an array of prepared statements');
    this.batchCalls += 1;
    if (this.beforeBatch) await this.beforeBatch(statements, this.batchCalls);
    for (const s of statements) {
      if (!s || typeof s._execSync !== 'function') {
        throw new TypeError('D1 batch items must be prepared statement objects');
      }
    }

    this._db.exec('BEGIN IMMEDIATE');
    const out = [];
    try {
      for (const s of statements) {
        // 同步顺序执行，保证同一 batch 内语句严格串行且不交错其他 batch
        out.push(s._execSync());
      }
      this._db.exec('COMMIT');
      return out;
    } catch (err) {
      try {
        this._db.exec('ROLLBACK');
      } catch (_rollbackErr) {
        // 保留原始异常
      }
      throw err;
    }
  }

  close() {
    this._db.close();
  }
}

export function createTestD1(schemaUrl = new URL('../../pages-sync/schema_d1.sql', import.meta.url)) {
  const shim = new D1DatabaseShim(':memory:');
  const schemaSql = readFileSync(schemaUrl, 'utf8');
  shim.exec(schemaSql);
  return shim;
}

export function createMockKV(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    async get(key) {
      return map.has(key) ? map.get(key) : null;
    },
    async put(key, value) {
      map.set(key, String(value));
    },
    async delete(key) {
      map.delete(key);
    },
    async list(opts = {}) {
      const prefix = String(opts.prefix || '');
      const limit = Number(opts.limit || 1000);
      const keys = Array.from(map.keys()).filter((k) => k.startsWith(prefix)).slice(0, limit).map((name) => ({ name }));
      return { keys, list_complete: keys.length < limit };
    },
  };
}
