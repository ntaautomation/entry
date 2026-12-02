import { DurableObject } from 'cloudflare:workers';
import { httpServerHandler } from 'cloudflare:node';
import { createServer } from 'node:http';
import initSqlJs from 'sql.js';
import wasm from 'sql.js/dist/sql-wasm.wasm';
import { runtime, runtimeContext } from './context.js';
import { DurableFiles } from './filesystem.js';
import { FileStore } from './storage.js';
import { createCatalog } from '../src/catalog.js';
import { createApp } from '../src/app.js';
import { prepareWebAdministrators } from '../src/web-security.js';

const SQL = await initSqlJs({
  instantiateWasm(imports, receive) {
    const instance = new WebAssembly.Instance(wasm, imports);
    receive(instance, wasm);
    return instance.exports;
  },
});
const runtimes = new Map();
const catalogProxy = new Proxy({}, {
  get(_target, key) {
    if (key === 'isCatalog') return true;
    const catalog = runtime().catalog;
    const value = catalog[key];
    return typeof value === 'function' ? value.bind(catalog) : value;
  },
});
const app = createApp(catalogProxy, { serveStatic: false });
const server = createServer((request, response) => {
  const current = runtimes.get(request.headers['x-entry-runtime']);
  if (!current) { response.writeHead(503); response.end(); return; }
  runtimeContext.run(current, () => app(request, response));
});
server.listen(8788);
const http = httpServerHandler({ port: 8788 });

export class EntryStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.store = new FileStore(ctx.storage);
    this.current = { SQL, files: new DurableFiles(this.store), databases: new Set(), catalog: null };
  }
  discard() {
    for (const database of this.current.databases) {
      try { database.db.close(); } catch { /* already closed */ }
    }
    this.current.databases.clear();
    this.current.files.pending.clear();
    this.current.catalog = null;
  }
  async fetch(request) {
    // One request owns the in-memory SQLite engines until its snapshots and all
    // attachment changes have committed atomically to durable storage.
    return this.ctx.blockConcurrencyWhile(() => runtimeContext.run(this.current, async () => {
      const id = this.ctx.id.toString();
      try {
        if (!this.current.catalog) {
          this.current.catalog = createCatalog('/entry-data');
          prepareWebAdministrators(this.current.catalog, {
            bootstrapPassword: this.env.ENTRY_BOOTSTRAP_PASSWORD || '',
            requireSecureAdmin: true,
            closeSystemContexts: true,
          });
        }
        const headers = new Headers(request.headers);
        headers.set('x-entry-runtime', id);
        headers.set('x-forwarded-proto', new URL(request.url).protocol.slice(0, -1));
        runtimes.set(id, this.current);
        const response = await http.fetch(new Request(request, { headers }), this.env, this.ctx);
        const body = await response.arrayBuffer();
        const responseBody = [204, 205, 304].includes(response.status) ? null : body;
        if (response.status >= 500) {
          this.discard();
          return new Response(responseBody, response);
        }
        const pathname = new URL(request.url).pathname;
        if (response.status < 400 && request.method === 'POST' && (pathname.startsWith('/api/catalog/') || pathname === '/api/ledgers')) {
          prepareWebAdministrators(this.current.catalog, {
            bootstrapPassword: this.env.ENTRY_BOOTSTRAP_PASSWORD || '',
            requireSecureAdmin: true,
            closeSystemContexts: true,
          });
        }
        for (const database of this.current.databases) database.flush();
        this.store.commit(this.current.files.pending);
        // Do not keep an unbounded number of business databases in Worker memory.
        const databases = [...this.current.databases];
        if (databases.length > 8 || databases.reduce((total, db) => total + db.byteLength, 0) > 16 * 1024 * 1024) this.discard();
        const responseHeaders = new Headers(response.headers);
        responseHeaders.set('cache-control', 'no-store');
        return new Response(responseBody, { status: response.status, statusText: response.statusText, headers: responseHeaders });
      } catch (error) {
        console.error('Entry request failed:', error.message);
        this.discard();
        return Response.json({ error: 'Entry could not complete this request. No uncommitted changes were saved.' }, { status: 503 });
      } finally {
        runtimes.delete(id);
      }
    }));
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      if (Number(request.headers.get('content-length')) > 20 * 1024 * 1024) {
        return Response.json({ error: 'Web uploads must be no larger than 20 MB. Use the local app for larger backup restores.' }, { status: 413 });
      }
      const id = env.ENTRY_STORE.idFromName('installation-v1');
      return env.ENTRY_STORE.get(id).fetch(request);
    }
    const routes = { '/': '/index.html', '/settings': '/settings.html', '/systems': '/systems.html', '/systems/new': '/new-system.html', '/tutorial': '/tutorial-shell.html', '/manual/': '/manual/index.html' };
    if (url.pathname === '/users') return Response.redirect(`${url.origin}/settings#users`, 302);
    if (url.pathname === '/manual') return Response.redirect(`${url.origin}/manual/`, 301);
    url.pathname = routes[url.pathname] || url.pathname;
    return env.ASSETS.fetch(new Request(url, request));
  },
};
