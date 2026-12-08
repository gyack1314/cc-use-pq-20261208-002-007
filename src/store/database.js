import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS, schema, SCHEMA_VERSION } from './schema.js';
import { canonical, fail } from '../support/values.js';

export class StationStore {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.statements = new Map();
    try {
      this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
      this.transaction(() => {
        let version = this.db.prepare('PRAGMA user_version').get().user_version;
        if (version === 0) {
          this.db.exec(schema);
          this.db.exec('PRAGMA user_version = ' + SCHEMA_VERSION);
          return;
        }
        while (version !== SCHEMA_VERSION) {
          const migration = MIGRATIONS[version];
          if (!migration) {
            fail('schema-version', 'unsupported station database version', 500);
          }
          this.db.exec(migration);
          version += 1;
        }
        this.db.exec('PRAGMA user_version = ' + SCHEMA_VERSION);
      });
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  statement(sql) {
    if (!this.statements.has(sql)) {
      this.statements.set(sql, this.db.prepare(sql));
    }
    return this.statements.get(sql);
  }

  get(sql, ...values) {
    return this.statement(sql).get(...values);
  }

  all(sql, ...values) {
    return this.statement(sql).all(...values);
  }

  iterate(sql, ...values) {
    return this.statement(sql).iterate(...values);
  }

  run(sql, ...values) {
    return this.statement(sql).run(...values);
  }

  transaction(action, mode = 'write') {
    this.db.exec(mode === 'write' ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  config() {
    const row = this.get('SELECT config FROM deployment WHERE id = 1');
    if (!row) {
      fail('station-unconfigured', 'configure the station before this operation', 409);
    }
    return JSON.parse(row.config);
  }

  audit(at, kind, reference, detail) {
    this.run('INSERT INTO audit(at, kind, reference, detail) VALUES (?,?,?,?)',
      at, kind, reference, canonical(detail));
  }

  close() {
    this.statements.clear();
    this.db.close();
  }
}

