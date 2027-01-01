import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Convert D1 ArrayBuffer binding to node:sqlite Uint8Array while keeping original params recorded.
function toSqliteParam(p) {
  if (p instanceof ArrayBuffer) return new Uint8Array(p);
  return p;
}

export function createD1Shim({ withSynTable = false } = {}) {
  const sqlite = new DatabaseSync(':memory:');
  const bindLog = [];
  const batches = [];

  class BoundStatement {
    constructor(stmt, sql, params = [], bound = false) {
      this._stmt = stmt;
      this._sql = sql;
      this._params = params;
      this._bound = bound;
    }
    bind(...params) {
      bindLog.push({ sql: this._sql, params });
      return new BoundStatement(this._stmt, this._sql, params, true);
    }
    _execParams() {
      return this._params.map(toSqliteParam);
    }
    async run() {
      const r = this._stmt.run(...this._execParams());
      return {
        success: true,
        results: [],
        meta: {
          changes: Number(r.changes || 0),
          last_row_id: Number(r.lastInsertRowid || 0),
          duration: 0,
          rows_read: 0,
          rows_written: Number(r.changes || 0),
        },
      };
    }
    async all() {
      // RETURNING statements return rows from .all() in node:sqlite as well
      const rows = this._stmt.all(...this._execParams());
      const clean = rows.map((r) => {
        const o = {};
        for (const k of Object.keys(r)) o[k] = r[k];
        return o;
      });
      return { success: true, results: clean, meta: { changes: 0, duration: 0 } };
    }
    async first(colName) {
      const row = this._stmt.get(...this._execParams());
      if (!row) return null;
      const o = {};
      for (const k of Object.keys(row)) o[k] = row[k];
      return colName ? o[colName] : o;
    }
    async raw() {
      const res = await this.all();
      return res.results.map((r) => Object.values(r));
    }
  }

  const db = {
    _sqlite: sqlite,
    bindLog,
    batches,
    prepare(sql) {
      const stmt = sqlite.prepare(sql);
      return new BoundStatement(stmt, sql);
    },
    async batch(stmts) {
      const out = [];
      sqlite.exec('BEGIN');
      try {
        for (const s of stmts) out.push(await s.run());
        sqlite.exec('COMMIT');
      } catch (e) {
        sqlite.exec('ROLLBACK');
        throw e;
      }
      batches.push(out);
      return out;
    },
    exec(sql) {
      sqlite.exec(sql);
      return { count: 0 };
    },
    close() {
      sqlite.close();
    },
  };

  const schemaPath = join(__dirname, '..', '..', 'schema.sql');
  db.exec(readFileSync(schemaPath, 'utf-8'));
  if (withSynTable) {
    db.exec(`CREATE TABLE IF NOT EXISTS syn_code_requests (
      code TEXT, provider_hint TEXT, first_seen_at TEXT, last_seen_at TEXT,
      request_count INTEGER, resolved_at TEXT, PRIMARY KEY(code, provider_hint)
    )`);
  }
  return db;
}
