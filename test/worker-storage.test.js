import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync as NativeDatabase } from 'node:sqlite';
import initSqlJs from 'sql.js';
import { runtimeContext } from '../worker/context.js';
import { DurableFiles } from '../worker/filesystem.js';
import fs from '../worker/filesystem.js';
import { DatabaseSync } from '../worker/sqlite.js';
import { FileStore } from '../worker/storage.js';

const SQL = await initSqlJs();
function storage() {
  const db = new NativeDatabase(':memory:');
  return {
    db,
    sql: { exec(query, ...parameters) {
      if (!parameters.length && /^CREATE /i.test(query)) { db.exec(query); return []; }
      const statement = db.prepare(query);
      return statement.columns().length ? statement.all(...parameters) : (statement.run(...parameters), []);
    } },
    transactionSync(fn) {
      db.exec('BEGIN IMMEDIATE');
      try { const result = fn(); db.exec('COMMIT'); return result; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    },
  };
}
function fresh(store) { return { SQL, files: new DurableFiles(store), databases: new Set() }; }

test('Worker saves database and receipt together and reopens them after losing all in-memory state', () => {
  const backing = storage();
  const store = new FileStore(backing);
  let current = fresh(store);
  runtimeContext.run(current, () => {
    const db = new DatabaseSync('/data/business.db');
    db.exec('PRAGMA foreign_keys = ON; CREATE TABLE accounts(id INTEGER PRIMARY KEY); CREATE TABLE entries(id INTEGER PRIMARY KEY, account_id INTEGER REFERENCES accounts(id));');
    db.prepare('INSERT INTO accounts VALUES (?)').run(1);
    db.exec('BEGIN IMMEDIATE');
    db.prepare('INSERT INTO entries VALUES (?, ?)').run(1, 1);
    db.exec('COMMIT');
    fs.mkdirSync('/data/receipts', { recursive: true });
    fs.writeFileSync('/data/receipts/one.pdf', Buffer.from('%PDF-1.7 receipt'));
    db.flush();
    assert.throws(() => db.prepare('INSERT INTO entries VALUES (?, ?)').run(2, 999), /FOREIGN KEY/);
    store.commit(current.files.pending);
    db.close();
  });
  current = fresh(store);
  runtimeContext.run(current, () => {
    const db = new DatabaseSync('/data/business.db');
    assert.deepEqual(db.prepare('SELECT * FROM entries').all(), [{ id: 1, account_id: 1 }]);
    assert.equal(fs.readFileSync('/data/receipts/one.pdf', 'utf8'), '%PDF-1.7 receipt');
    db.exec('BEGIN IMMEDIATE; INSERT INTO accounts VALUES (2); ROLLBACK;');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM accounts').get().count, 1);
    db.exec("VACUUM INTO '/tmp/backup.db'");
    assert.throws(() => db.prepare('INSERT INTO entries VALUES (?, ?)').run(2, 999), /FOREIGN KEY/);
    assert.equal(fs.readFileSync('/tmp/backup.db').subarray(0, 15).toString(), 'SQLite format 3');
    db.close();
  });
  backing.db.close();
});

test('Worker atomic persistence rolls back file and database image changes when a write fails', () => {
  const backing = storage(); const store = new FileStore(backing);
  const current = fresh(store);
  runtimeContext.run(current, () => {
    fs.writeFileSync('/data/a.db', Buffer.from('old database'));
    store.commit(current.files.pending);
    fs.writeFileSync('/data/a.db', Buffer.from('new database'));
    fs.writeFileSync('/data/receipt.pdf', Buffer.from('new receipt'));
    const originalExec = backing.sql.exec;
    backing.sql.exec = (query, ...parameters) => {
      if (/^(DELETE|INSERT)/.test(query) && parameters[0] === '/data/receipt.pdf') throw Error('simulated storage failure');
      return originalExec(query, ...parameters);
    };
    assert.throws(() => store.commit(current.files.pending), /simulated/);
    assert.equal(store.read('/data/a.db').toString(), 'old database');
    assert.equal(store.meta('/data/receipt.pdf'), undefined);
    backing.sql.exec = originalExec;
    store.commit(current.files.pending);
    assert.equal(store.read('/data/a.db').toString(), 'new database');
  });
  backing.db.close();
});

test('Worker persists and reads attachments larger than a single storage row', () => {
  const backing = storage(); const store = new FileStore(backing); const current = fresh(store);
  const data = Buffer.alloc(3 * 1024 * 1024, 173);
  runtimeContext.run(current, () => {
    fs.writeFileSync('/data/large.pdf', data);
    store.commit(current.files.pending);
    assert.deepEqual(fs.readFileSync('/data/large.pdf'), data);
    fs.renameSync('/data/large.pdf', '/data/renamed.pdf');
    store.commit(current.files.pending);
    assert.equal(fs.existsSync('/data/large.pdf'), false);
    assert.equal(fs.statSync('/data/renamed.pdf').size, data.length);
  });
  backing.db.close();
});
