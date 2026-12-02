import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCatalog } from '../src/catalog.js';
import { prepareWebAdministrators } from '../src/web-security.js';
import { verifyPassword } from '../src/password.js';

test('web startup rejects default passwords and bootstrap replaces defaults without resetting custom accounts', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'entry-web-'));
  const catalog = createCatalog(dataDir);
  try {
    assert.throws(() => prepareWebAdministrators(catalog, { requireSecureAdmin: true }), /Web startup refused/);
    assert.throws(() => prepareWebAdministrators(catalog, { bootstrapPassword: 'admin' }), /at least 16/);
    const oldSession = catalog.loginCatalogAdmin({ username: 'admin', password: 'admin' });
    const password = 'A-test-bootstrap-password-2026';
    prepareWebAdministrators(catalog, { bootstrapPassword: password, requireSecureAdmin: true });
    assert.equal(catalog.getCatalogSessionUser(oldSession.token), null);
    assert.throws(() => catalog.loginCatalogAdmin({ username: 'admin', password: 'admin' }), /Invalid/);
    assert.equal(catalog.loginCatalogAdmin({ username: 'admin', password }).user.username, 'admin');
    const system = catalog.listSystems()[0];
    assert.ok(system);
    const db = catalog.getSystemContext(system.slug).db;
    const user = db.prepare('SELECT password_hash, has_default_password FROM users WHERE username = ?').get('admin');
    assert.equal(user.has_default_password, 0);
    assert.ok(verifyPassword(password, user.password_hash));
    prepareWebAdministrators(catalog, { bootstrapPassword: 'Another-bootstrap-password-2026', requireSecureAdmin: true });
    assert.ok(catalog.loginCatalogAdmin({ username: 'admin', password }));
    assert.doesNotThrow(() => prepareWebAdministrators(catalog, { requireSecureAdmin: true }));
  } finally { catalog.closeAll(); fs.rmSync(dataDir, { recursive: true, force: true }); }
});
