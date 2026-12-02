import path from 'node:path';
import fs from './filesystem.js';
import { runtime } from './context.js';

const parameter = (value) => typeof value === 'bigint' ? Number(value) : value;

// Keep the existing synchronous, explicitly transactional ledger engine intact.
// Each changed SQLite image is committed with the file overlay before replying.
export class DatabaseSync {
  constructor(filename) {
    this.filename = filename === ':memory:' ? filename : path.resolve(filename);
    const { SQL } = runtime();
    const bytes = fs.existsSync(this.filename) ? fs.readFileSync(this.filename) : undefined;
    this.byteLength = bytes?.length || 0;
    this.db = new SQL.Database(bytes);
    this.dirty = !fs.existsSync(this.filename);
    this.closed = false;
    runtime().databases.add(this);
    if (this.dirty && this.filename !== ':memory:') this.flush();
  }
  prepare(sql) {
    const database = this;
    function query(args, mode) {
      const statement = database.db.prepare(sql);
      try {
        statement.bind(args.map(parameter));
        if (mode === 'run') {
          while (statement.step()) { /* execute RETURNING rows too */ }
          database.dirty = true;
          const changes = database.db.getRowsModified();
          const lastInsertRowid = database.db.exec('SELECT last_insert_rowid()')[0]?.values[0]?.[0] || 0;
          return { changes, lastInsertRowid };
        }
        if (mode === 'get') return statement.step() ? statement.getAsObject() : undefined;
        const rows = [];
        while (statement.step()) rows.push(statement.getAsObject());
        return rows;
      } finally { statement.free(); }
    }
    return { run: (...args) => query(args, 'run'), get: (...args) => query(args, 'get'), all: (...args) => query(args, 'all') };
  }
  exec(sql) {
    const vacuum = sql.match(/^\s*VACUUM\s+INTO\s+'((?:[^']|'')+)'\s*;?\s*$/i);
    if (vacuum) {
      fs.writeFileSync(vacuum[1].replace(/''/g, "'"), this.db.export());
      this.db.exec('PRAGMA foreign_keys = ON');
      return;
    }
    // WAL and filesystem locking do not apply to the in-memory engine. Requests
    // are serialised by the Durable Object and committed to its durable SQLite.
    if (/^\s*PRAGMA\s+(journal_mode|busy_timeout)\s*=/i.test(sql)) return;
    this.db.exec(sql);
    this.dirty = true;
  }
  flush() {
    if (this.closed || !this.dirty || this.filename === ':memory:') return;
    const bytes = this.db.export();
    if (bytes.length > 24 * 1024 * 1024) throw new Error('This Worker supports SQLite databases up to 24 MB. Export a backup before expanding this installation.');
    fs.writeFileSync(this.filename, bytes);
    this.byteLength = bytes.length;
    this.dirty = false;
    // sql.js export reopens the database; restore foreign-key enforcement.
    this.db.exec('PRAGMA foreign_keys = ON');
  }
  close() {
    if (this.closed) return;
    this.flush();
    this.db.close();
    this.closed = true;
    runtime().databases.delete(this);
  }
}
