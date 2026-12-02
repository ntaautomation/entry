import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { runtime } from './context.js';

const normal = (name) => path.resolve('/', String(name));
const fsError = (code, name) => Object.assign(new Error(`${code}: ${name}`), { code, path: name });

// API-compatible synchronous filesystem for databases, backup ZIPs, and receipts.
// Files are read lazily; writes remain in the request overlay until its atomic commit.
export class DurableFiles {
  constructor(store) { this.store = store; this.pending = new Map(); }
  meta(name) {
    name = normal(name);
    if (this.pending.has(name)) return this.pending.get(name);
    return this.store.meta(name);
  }
  list() {
    const entries = new Map(this.store.list().map((entry) => [entry.path, entry]));
    for (const [name, entry] of this.pending) {
      if (entry) entries.set(name, { ...entry, path: name });
      else entries.delete(name);
    }
    return [...entries.values()];
  }
  read(name) {
    name = normal(name);
    const meta = this.meta(name);
    if (!meta) throw fsError('ENOENT', name);
    if (meta.kind !== 'file') throw fsError('EISDIR', name);
    return this.pending.has(name) ? Buffer.from(meta.data) : Buffer.from(this.store.read(name));
  }
  write(name, bytes) {
    name = normal(name);
    this.pending.set(name, { kind: 'file', data: Buffer.from(bytes), size: bytes.length, mtimeMs: Date.now() });
  }
  remove(name, recursive = false) {
    name = normal(name);
    for (const entry of this.list()) {
      if (entry.path === name || (recursive && entry.path.startsWith(`${name}/`))) this.pending.set(entry.path, null);
    }
  }
}

export function existsSync(name) { return Boolean(runtime().files.meta(normal(name))); }
export function mkdirSync(name, options = {}) {
  name = normal(name);
  const files = runtime().files;
  const parts = name.split('/').filter(Boolean);
  let current = '';
  for (const part of parts) {
    current += `/${part}`;
    const existing = files.meta(current);
    if (existing && existing.kind !== 'dir') throw fsError('ENOTDIR', current);
    if (!existing) files.pending.set(current, { kind: 'dir', size: 0, mtimeMs: Date.now() });
  }
  return options.recursive ? name : undefined;
}
export function readFileSync(name, options) {
  const data = runtime().files.read(name);
  const encoding = typeof options === 'string' ? options : options?.encoding;
  return encoding ? data.toString(encoding) : data;
}
export function writeFileSync(name, data, options) {
  if (options?.flag === 'wx' && existsSync(name)) throw fsError('EEXIST', name);
  runtime().files.write(name, typeof data === 'string' ? Buffer.from(data, typeof options === 'string' ? options : options?.encoding || 'utf8') : Buffer.from(data));
}
export function rmSync(name, options = {}) {
  if (!options.force && !existsSync(name)) throw fsError('ENOENT', name);
  runtime().files.remove(name, options.recursive);
}
export function unlinkSync(name) { rmSync(name); }
export function renameSync(from, to) {
  const data = readFileSync(from);
  writeFileSync(to, data);
  rmSync(from);
}
export function copyFileSync(from, to) { writeFileSync(to, readFileSync(from)); }
export function statSync(name) {
  const entry = runtime().files.meta(normal(name));
  if (!entry) throw fsError('ENOENT', name);
  return { size: entry.size, mtimeMs: entry.mtimeMs, mtime: new Date(entry.mtimeMs), isDirectory: () => entry.kind === 'dir', isFile: () => entry.kind === 'file', isSymbolicLink: () => false };
}
export const lstatSync = statSync;
export function readdirSync(name, options = {}) {
  name = normal(name);
  return runtime().files.list().filter((entry) => path.dirname(entry.path) === name).map((entry) => {
    const basename = path.basename(entry.path);
    return options.withFileTypes ? { name: basename, isDirectory: () => entry.kind === 'dir', isFile: () => entry.kind === 'file', isSymbolicLink: () => false } : basename;
  });
}
export function mkdtempSync(prefix) { const name = `${prefix}${randomUUID()}`; mkdirSync(name, { recursive: true }); return name; }
export function realpathSync(name) { return normal(name); }
export function accessSync(name) { if (!existsSync(name)) throw fsError('ENOENT', name); }
export function readFile(name, options, callback) {
  if (typeof options === 'function') { callback = options; options = undefined; }
  try { const data = readFileSync(name, options); queueMicrotask(() => callback(null, data)); }
  catch (error) { queueMicrotask(() => callback(error)); }
}
export function stat(name, callback) {
  try { const data = statSync(name); queueMicrotask(() => callback(null, data)); }
  catch (error) { queueMicrotask(() => callback(error)); }
}
export const constants = { F_OK: 0, R_OK: 4, W_OK: 2 };
export default { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, unlinkSync, renameSync, copyFileSync, statSync, lstatSync, readdirSync, mkdtempSync, realpathSync, accessSync, readFile, stat, constants };
