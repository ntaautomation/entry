const CHUNK_SIZE = 64 * 1024;

export class FileStore {
  constructor(storage) {
    this.storage = storage;
    this.sql = storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS entry_files (path TEXT PRIMARY KEY, kind TEXT NOT NULL, size INTEGER NOT NULL, mtime_ms INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS entry_file_chunks (path TEXT NOT NULL, chunk_index INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY(path, chunk_index));`);
  }
  meta(path) {
    return [...this.sql.exec('SELECT path, kind, size, mtime_ms AS mtimeMs FROM entry_files WHERE path = ?', path)][0];
  }
  list() { return [...this.sql.exec('SELECT path, kind, size, mtime_ms AS mtimeMs FROM entry_files')]; }
  read(path) {
    const chunks = [...this.sql.exec('SELECT data FROM entry_file_chunks WHERE path = ? ORDER BY chunk_index', path)];
    return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk.data)));
  }
  commit(pending) {
    this.storage.transactionSync(() => {
      for (const [path, entry] of pending) {
        if (path.startsWith('/tmp/')) continue;
        this.sql.exec('DELETE FROM entry_file_chunks WHERE path = ?', path);
        if (!entry) { this.sql.exec('DELETE FROM entry_files WHERE path = ?', path); continue; }
        this.sql.exec('INSERT OR REPLACE INTO entry_files(path, kind, size, mtime_ms) VALUES (?, ?, ?, ?)', path, entry.kind, entry.size, entry.mtimeMs);
        if (entry.kind === 'file') {
          for (let offset = 0; offset < entry.data.length; offset += CHUNK_SIZE) {
            const chunk = entry.data.subarray(offset, offset + CHUNK_SIZE);
            this.sql.exec('INSERT INTO entry_file_chunks(path, chunk_index, data) VALUES (?, ?, ?)', path, offset / CHUNK_SIZE, chunk);
          }
        }
      }
    });
    pending.clear();
  }
}
