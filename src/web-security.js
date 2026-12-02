import { hashPassword } from './password.js';

// Only explicitly configured web deployments opt into bootstrap and startup checks.
// Existing custom passwords are never replaced by a container restart.
export function prepareWebAdministrators(catalog, { bootstrapPassword = '', requireSecureAdmin = false, closeSystemContexts = false } = {}) {
  if (bootstrapPassword && bootstrapPassword.length < 16) {
    throw new Error('ENTRY_BOOTSTRAP_PASSWORD must contain at least 16 characters.');
  }
  function* stores() {
    yield { db: catalog.catalogDb, users: 'catalog_users', sessions: 'catalog_sessions', label: 'Catalog' };
    for (const system of catalog.listSystems({ includeArchived: true })) {
      yield { db: catalog.getSystemContext(system.slug).db, users: 'users', sessions: 'sessions', label: system.name, slug: system.slug };
    }
  }
  const remaining = [];
  for (const store of stores()) {
    const users = store.db.prepare(`SELECT id, username FROM ${store.users} WHERE has_default_password = 1 AND is_disabled = 0`).all();
    for (const user of users) {
      if (!bootstrapPassword) { remaining.push(`${store.label}: ${user.username}`); continue; }
      store.db.exec('BEGIN IMMEDIATE');
      try {
        store.db.prepare(`UPDATE ${store.users} SET password_hash = ?, has_default_password = 0 WHERE id = ?`)
          .run(hashPassword(bootstrapPassword), user.id);
        store.db.prepare(`DELETE FROM ${store.sessions} WHERE user_id = ?`).run(user.id);
        store.db.exec('COMMIT');
      } catch (error) {
        store.db.exec('ROLLBACK');
        throw error;
      }
    }
    if (closeSystemContexts && store.slug) catalog.closeSystemContext(store.slug);
  }
  if (requireSecureAdmin && remaining.length) {
    throw new Error(`Web startup refused: change default passwords before publishing (${remaining.join(', ')}), or supply ENTRY_BOOTSTRAP_PASSWORD_FILE.`);
  }
}
