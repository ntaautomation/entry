import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import {
  ACCOUNT_SUBTYPE_LABELS,
  ACCOUNT_SUBTYPES_BY_TYPE,
  CASH_FLOW_BUCKETS,
  DEFAULT_ACCOUNTS,
} from './db.js';
import {
  detectAttachmentMimeType,
  LedgerError,
  MAX_ATTACHMENT_BYTES,
} from './ledger.js';
import {
  parseCookies,
  PERMISSIONS,
  SESSION_COOKIE_NAME,
  SESSION_TTL_MS,
} from './auth.js';
import { actorHasPermission } from './permissions.js';
import { extractTextFromReceiptBuffer } from './ocr.js';
import { parseReceiptOcr } from './receipt-parser.js';
import { buildSystemContext } from './catalog.js';
import { MAZO_ACCOUNTS, MAZO_FISCAL_YEAR_END, MAZO_FISCAL_YEAR_START } from './tutorial-mazo.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const MANUAL_DIR = path.resolve(__dirname, '..', 'docs', 'manual');

export function createApp(dbOrCatalog, { serveStatic = true } = {}) {
  const app = express();
  const isMultiDb = Boolean(dbOrCatalog?.isCatalog);
  const catalog = isMultiDb ? dbOrCatalog : null;
  const fallbackCtx = isMultiDb ? null : buildSystemContext(dbOrCatalog);

  const ctxStore = new AsyncLocalStorage();
  function makeCtxProxy(key) {
    return new Proxy(
      {},
      {
        get(_target, prop) {
          const store = ctxStore.getStore() || fallbackCtx;
          if (!store || !store[key]) {
            throw new LedgerError('Authentication to a bookkeeping system is required.', 401);
          }
          const val = store[key][prop];
          return typeof val === 'function' ? val.bind(store[key]) : val;
        },
      }
    );
  }

  const ledger = makeCtxProxy('ledger');
  const reports = makeCtxProxy('reports');
  const reconciliation = makeCtxProxy('reconciliation');
  const budgets = makeCtxProxy('budgets');
  const recurring = makeCtxProxy('recurring');
  const periods = makeCtxProxy('periods');
  const assets = makeCtxProxy('assets');
  const payables = makeCtxProxy('payables');
  const receivables = makeCtxProxy('receivables');
  const enterprise = makeCtxProxy('enterprise');
  const tax = makeCtxProxy('tax');
  const auth = makeCtxProxy('auth');
  const audit = makeCtxProxy('audit');
  const tutorial = makeCtxProxy('tutorial');

  const defaultJsonParser = express.json();
  app.use((req, res, next) => {
    if (
      /^\/api\/journal-entries\/\d+\/attachments(?:\/|$)/.test(req.path) ||
      req.path === '/api/ocr/receipt' ||
      req.path === '/api/catalog/systems/restore' ||
      /^\/api\/reconciliations\/\d+\/import(?:\/|$)/.test(req.path)
    ) {
      next();
      return;
    }
    defaultJsonParser(req, res, next);
  });
  if (serveStatic) app.use(express.static(PUBLIC_DIR));

  app.get('/users', (_req, res) => {
    res.redirect('/settings#users');
  });

  app.get('/systems/new', (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'new-system.html'));
  });

  app.get('/systems', (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'systems.html'));
  });

  app.get('/settings', (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'settings.html'));
  });

  app.get('/tutorial', (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'tutorial-shell.html'));
  });

  app.get('/manual', (req, res, next) => {
    if (!req.originalUrl.endsWith('/')) {
      res.redirect(301, '/manual/');
      return;
    }
    next();
  });
  app.use('/manual', express.static(MANUAL_DIR));

  function getRawCookieToken(req) {
    const cookies = parseCookies(req.headers.cookie);
    return cookies[SESSION_COOKIE_NAME] || '';
  }

  function getSessionToken(req) {
    if (req.rawSessionToken !== undefined) {
      return req.rawSessionToken;
    }
    return getRawCookieToken(req);
  }

  function parseScopedCookie(raw) {
    if (typeof raw !== 'string' || !raw) return { mode: null, slug: '', token: '' };
    if (raw.startsWith('catalog.')) {
      return { mode: 'catalog', slug: '', token: raw.slice(8) };
    }
    if (raw.startsWith('sys.')) {
      const rest = raw.slice(4);
      const dot = rest.indexOf('.');
      if (dot > 0) {
        return { mode: 'system', slug: rest.slice(0, dot), token: rest.slice(dot + 1) };
      }
    }
    return { mode: 'legacy', slug: '', token: raw };
  }

  // Attach multi-DB session context (Catalog Admin OR System DB) to every API request
  app.use((req, _res, next) => {
    const raw = getRawCookieToken(req);
    if (!isMultiDb) {
      req.rawSessionToken = raw;
      next();
      return;
    }
    const parsed = parseScopedCookie(raw);
    if (parsed.mode === 'catalog' && parsed.token) {
      const catUser = catalog.getCatalogSessionUser(parsed.token);
      if (catUser) {
        req.catalogUser = catUser;
        req.sessionMode = 'catalog';
        req.rawSessionToken = parsed.token;
      }
      next();
      return;
    }
    if (parsed.mode === 'system' && parsed.slug && parsed.token) {
      const sys = catalog.getSystemBySlug(parsed.slug);
      if (sys && !sys.isArchived) {
        try {
          const ctx = catalog.getSystemContext(sys.slug);
          const user = ctx.auth.getSessionUser(parsed.token);
          if (user) {
            req.ctx = ctx;
            req.system = sys;
            req.user = user;
            req.sessionMode = 'system';
            req.rawSessionToken = parsed.token;
            ctxStore.run(ctx, () => next());
            return;
          }
        } catch {
          // fall through as unauthenticated
        }
      }
    }
    next();
  });

  function isHttpsRequest(req) {
    return Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https');
  }

  function setSessionCookie(req, res, token) {
    const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
    const parts = [
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
      'HttpOnly',
      'SameSite=Lax',
      'Path=/',
      `Max-Age=${maxAgeSec}`,
    ];
    if (isHttpsRequest(req)) {
      parts.push('Secure');
    }
    res.setHeader('Set-Cookie', parts.join('; '));
  }

  function clearSessionCookie(req, res) {
    const parts = [
      `${SESSION_COOKIE_NAME}=`,
      'HttpOnly',
      'SameSite=Lax',
      'Path=/',
      'Max-Age=0',
    ];
    if (isHttpsRequest(req)) {
      parts.push('Secure');
    }
    res.setHeader('Set-Cookie', parts.join('; '));
  }

  function requireCatalogAuth(req, res, next) {
    if (!isMultiDb) {
      res.status(404).json({ error: 'Catalog administration is only available in multi-database mode.' });
      return;
    }
    if (!req.catalogUser) {
      res.status(401).json({ error: 'Catalog Administrator authentication required.' });
      return;
    }
    next();
  }

  function requireAuth(req, res, next) {
    if (isMultiDb) {
      if (!req.user || !req.ctx) {
        res.status(401).json({ error: 'Authentication to a bookkeeping system is required.' });
        return;
      }
      next();
      return;
    }
    const token = getSessionToken(req);
    const user = auth.getSessionUser(token);
    if (!user) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    req.user = user;
    next();
  }

  function requirePermission(permission) {
    return (req, res, next) => {
      if (!actorHasPermission(req.user, permission)) {
        res.status(403).json({
          error: `Permission "${permission}" is required for this action.`,
        });
        return;
      }
      next();
    };
  }

  function auditListIfAllowed(user) {
    return actorHasPermission(user, 'audit.view') ? { auditLogs: audit.list({ limit: 100 }) } : {};
  }

  function getAccessibleLedgers(user) {
    return auth.filterLedgersForUser(user, ledger.listLedgers());
  }

  function resolveAuthorizedLedgerId(user, rawLedgerId) {
    const accessible = getAccessibleLedgers(user);
    if (accessible.length === 0) {
      throw new LedgerError(
        'You do not have access to any bookkeeping systems. Contact an administrator.',
        403
      );
    }
    if (rawLedgerId === undefined || rawLedgerId === null || rawLedgerId === '') {
      return accessible[0].id;
    }
    const requestedId = Number(rawLedgerId);
    if (!Number.isInteger(requestedId) || requestedId <= 0) {
      throw new LedgerError('Invalid bookkeeping system ID.', 400);
    }
    if (!accessible.some((l) => Number(l.id) === requestedId)) {
      throw new LedgerError('You do not have access to this bookkeeping system.', 403);
    }
    return requestedId;
  }

  function getLedgerId(req) {
    const raw = req.query.ledgerId ?? req.body?.ledgerId;
    if (req.user) {
      return resolveAuthorizedLedgerId(req.user, raw);
    }
    if (raw === undefined || raw === null || raw === '') {
      return undefined;
    }
    return raw;
  }

  function buildStatePayload(ledgerId, user) {
    const authorizedLedgerId = resolveAuthorizedLedgerId(user, ledgerId);
    const summary = ledger.getSummary(authorizedLedgerId);
    const activeId = summary.activeLedger.id;
    const openingBalances = ledger.getOpeningBalances(activeId);
    const journalEntries = ledger.listJournalEntries(activeId);
    const fiscalCloses = ledger.listFiscalCloses(activeId);
    const departments = ledger.listDepartments(activeId);
    const budgetList = budgets.listBudgets(activeId);
    const dueTemplatesCount = recurring.listTemplates(activeId).filter((t) => t.isDue).length;
    const dueReversalsCount = recurring.listPendingAutoReversals(activeId).filter((r) => r.isDue).length;
    const periodsSummary = periods.getPeriodsSummary(activeId);
    const taxConfig = tax.getTaxConfig(activeId);
    const ledgers = getAccessibleLedgers(user);
    return {
      user,
      ledgers,
      ...summary,
      departments,
      budgets: budgetList,
      recurringSummary: { dueTemplatesCount, dueReversalsCount },
      periodsSummary,
      taxConfig,
      accountMeta: {
        subtypesByType: ACCOUNT_SUBTYPES_BY_TYPE,
        subtypeLabels: ACCOUNT_SUBTYPE_LABELS,
        cashFlowBuckets: CASH_FLOW_BUCKETS,
      },
      openingBalances,
      journalEntries,
      fiscalCloses,
    };
  }

  /* ---------------- Auth Routes (Public) ---------------- */

  app.get('/api/auth/systems', (_req, res) => {
    if (isMultiDb) {
      const systems = catalog.listSystems({ includeArchived: false }).map((s) => ({
        id: s.id,
        slug: s.slug,
        name: s.name,
        currency: s.currency || 'AUD',
        isTutorial: Boolean(s.isTutorial),
      }));
      res.json({ systems, multiDb: true });
      return;
    }
    const systems = ledger.listLedgers().map((l) => ({
      id: l.id,
      slug: String(l.id),
      name: l.name,
      currency: l.currency || 'AUD',
    }));
    res.json({ systems, multiDb: false });
  });

  app.get('/api/auth/me', (req, res) => {
    if (isMultiDb) {
      if (req.catalogUser) {
        res.json({
          authenticated: true,
          mode: 'catalog',
          multiDb: true,
          user: req.catalogUser,
          system: null,
          systemSettings: catalog.getCatalogSettings(),
        });
        return;
      }
      if (req.user && req.system) {
        res.json({
          authenticated: true,
          mode: 'system',
          multiDb: true,
          user: req.user,
          system: req.system,
          systemSettings: auth.getSystemSettings(),
        });
        return;
      }
      res.json({
        authenticated: false,
        mode: null,
        multiDb: true,
        user: null,
        system: null,
        systemSettings: null,
      });
      return;
    }
    const token = getSessionToken(req);
    const user = auth.getSessionUser(token);
    res.json({
      authenticated: Boolean(user),
      mode: user ? 'system' : null,
      multiDb: false,
      user,
      system: null,
      systemSettings: user ? auth.getSystemSettings() : null,
    });
  });

  app.post('/api/auth/login', (req, res) => {
    const body = req.body ?? {};
    if (isMultiDb) {
      if (body.mode === 'catalog') {
        const { user, token } = catalog.loginCatalogAdmin(body);
        setSessionCookie(req, res, `catalog.${token}`);
        res.json({ mode: 'catalog', user });
        return;
      }

      // Resolve target bookkeeping system by slug or ID (or first active system)
      let targetSys = null;
      if (body.systemSlug) {
        targetSys = catalog.getSystemBySlug(body.systemSlug);
      } else if (body.ledgerId !== undefined && body.ledgerId !== null && body.ledgerId !== '') {
        targetSys = catalog.getSystemById(body.ledgerId) || catalog.getSystemBySlug(body.ledgerId);
      } else {
        targetSys = catalog.listSystems({ includeArchived: false })[0] || null;
      }
      if (!targetSys || targetSys.isArchived) {
        throw new LedgerError('Selected bookkeeping system is unavailable or archived.', 404);
      }
      const ctx = catalog.getSystemContext(targetSys.slug);
      const { user, token } = ctx.auth.login({
        username: body.username,
        password: body.password,
      });
      const activeLedger = ctx.ledger.resolveLedger(undefined);
      setSessionCookie(req, res, `sys.${targetSys.slug}.${token}`);
      res.json({
        mode: 'system',
        user,
        system: targetSys,
        activeLedgerId: activeLedger.id,
      });
      return;
    }

    const { user, activeLedgerId, token } = auth.login(body);
    setSessionCookie(req, res, token);
    res.json({ mode: 'system', user, activeLedgerId });
  });

  app.post('/api/auth/logout', (req, res) => {
    if (isMultiDb) {
      if (req.sessionMode === 'catalog' && req.rawSessionToken) {
        catalog.logoutCatalogAdmin(req.rawSessionToken);
      } else if (req.sessionMode === 'system' && req.ctx && req.rawSessionToken) {
        req.ctx.auth.logout(req.rawSessionToken);
      }
      clearSessionCookie(req, res);
      res.json({ ok: true });
      return;
    }
    const token = getSessionToken(req);
    if (token) {
      auth.logout(token);
    }
    clearSessionCookie(req, res);
    res.json({ ok: true });
  });

  /* ---------------- Catalog Administration Routes (Catalog Admins Only) ---------------- */

  app.get('/api/catalog/defaults', requireCatalogAuth, (_req, res) => {
    res.json({
      defaultAccounts: DEFAULT_ACCOUNTS.map((a) => ({
        code: a.code,
        name: a.name,
        type: a.type,
        isSystem: Boolean(a.isSystem),
      })),
      settings: catalog.getCatalogSettings(),
    });
  });

  app.get('/api/catalog/systems', requireCatalogAuth, (_req, res) => {
    res.json({
      systems: catalog.listSystems({ includeArchived: true, includeStats: true }),
      settings: catalog.getCatalogSettings(),
      admins: catalog.listCatalogAdmins(),
      auditLogs: catalog.listCatalogAuditLogs(50),
    });
  });

  app.post('/api/catalog/systems', requireCatalogAuth, (req, res) => {
    const created = catalog.createSystem(req.body ?? {}, req.catalogUser.username);
    res.status(201).json({
      system: created,
      systems: catalog.listSystems({ includeArchived: true, includeStats: true }),
      auditLogs: catalog.listCatalogAuditLogs(50),
    });
  });

  app.patch('/api/catalog/systems/:id/archive', requireCatalogAuth, (req, res) => {
    const updated = catalog.setSystemArchived(
      req.params.id,
      Boolean(req.body?.isArchived),
      req.catalogUser.username
    );
    res.json({
      system: updated,
      systems: catalog.listSystems({ includeArchived: true, includeStats: true }),
      auditLogs: catalog.listCatalogAuditLogs(50),
    });
  });

  app.delete('/api/catalog/systems/:id', requireCatalogAuth, (req, res) => {
    const deleted = catalog.deleteSystem(req.params.id, req.catalogUser.username);
    res.json({
      ...deleted,
      systems: catalog.listSystems({ includeArchived: true, includeStats: true }),
      auditLogs: catalog.listCatalogAuditLogs(50),
    });
  });

  app.get('/api/catalog/systems/:id/backup', requireCatalogAuth, (req, res) => {
    const { filename, buffer } = catalog.backupSystemDatabase(
      req.params.id,
      req.catalogUser.username
    );
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Length', String(buffer.length));
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
  });

  app.post(
    '/api/catalog/systems/restore',
    requireCatalogAuth,
    express.raw({ type: '*/*', limit: '100mb' }),
    (req, res) => {
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        throw new LedgerError('Upload a valid .zip backup file.', 400);
      }
      const nameOverride = typeof req.query.name === 'string' ? req.query.name : '';
      const overwriteSystemId =
        typeof req.query.overwriteSystemId === 'string' && req.query.overwriteSystemId.trim()
          ? Number(req.query.overwriteSystemId)
          : null;
      const result = catalog.restoreSystemFromZip(
        req.body,
        { nameOverride, overwriteSystemId },
        req.catalogUser.username
      );
      res.status(201).json({
        ok: true,
        ...result,
        systems: catalog.listSystems({ includeArchived: true, includeStats: true }),
      });
    }
  );

  app.get('/api/catalog/settings', requireCatalogAuth, (_req, res) => {
    res.json({ settings: catalog.getCatalogSettings() });
  });

  app.patch('/api/catalog/settings', requireCatalogAuth, (req, res) => {
    const settings = catalog.updateCatalogSettings(req.body ?? {}, req.catalogUser.username);
    res.json({
      settings,
      auditLogs: catalog.listCatalogAuditLogs(50),
    });
  });

  app.get('/api/catalog/admins', requireCatalogAuth, (_req, res) => {
    res.json({ admins: catalog.listCatalogAdmins() });
  });

  app.post('/api/catalog/admins', requireCatalogAuth, (req, res) => {
    const admin = catalog.createCatalogAdmin(req.body ?? {}, req.catalogUser.username);
    res.status(201).json({
      admin,
      admins: catalog.listCatalogAdmins(),
      auditLogs: catalog.listCatalogAuditLogs(50),
    });
  });

  app.patch('/api/catalog/admins/:id', requireCatalogAuth, (req, res) => {
    const admin = catalog.setCatalogAdminDisabled(
      req.params.id,
      Boolean(req.body?.isDisabled),
      req.catalogUser.id,
      req.catalogUser.username
    );
    res.json({
      admin,
      admins: catalog.listCatalogAdmins(),
      auditLogs: catalog.listCatalogAuditLogs(50),
    });
  });

  app.post('/api/catalog/me/password', requireCatalogAuth, (req, res) => {
    const user = catalog.changeCatalogAdminPassword(
      req.catalogUser.id,
      req.body ?? {},
      req.rawSessionToken
    );
    res.json({
      ok: true,
      user,
      admins: catalog.listCatalogAdmins(),
      auditLogs: catalog.listCatalogAuditLogs(50),
    });
  });

  // Catalog Admin helper to provision (or unarchive) the dedicated Mazo Resells Tutorial DB
  // Never silently switches the active session — the user explicitly signs out of Catalog Admin
  // and signs into the new tutorial system with the System Admin credentials they chose.
  app.post('/api/catalog/tutorial/provision', requireCatalogAuth, (req, res) => {
    const adminUsername = String(req.body?.adminUsername || 'admin').trim() || 'admin';
    const adminPassword = String(req.body?.adminPassword || '').trim();
    let sys = catalog.getSystemBySlug('tutorial-mazo-resells');
    let created = false;
    if (!sys) {
      sys = catalog.createSystem(
        {
          name: 'Tutorial: Mazo Resells (Year 1)',
          currency: 'AUD',
          fiscalYearStart: MAZO_FISCAL_YEAR_START,
          fiscalYearEnd: MAZO_FISCAL_YEAR_END,
          accountingMethod: 'accrual',
          description: 'Interactive 12-Month Accounting Tutorial — Mazo Resells',
          accounts: MAZO_ACCOUNTS,
          initialAdmin: adminPassword
            ? { username: adminUsername, password: adminPassword }
            : null,
          isTutorial: true,
        },
        req.catalogUser.username
      );
      created = true;
    } else if (sys.isArchived) {
      sys = catalog.setSystemArchived(sys.id, false, req.catalogUser.username);
    }
    const ctx = catalog.getSystemContext(sys.slug);
    const adminUser = ctx.auth.listUsers().find((u) => u.role === 'admin') || ctx.auth.listUsers()[0];
    ctx.tutorial.startOrResume(adminUser);

    res.json({
      ok: true,
      created,
      adminUsername: adminUser?.username || adminUsername,
      system: sys,
      systems: catalog.listSystems({ includeArchived: true, includeStats: true }),
    });
  });

  app.patch('/api/auth/me/regional', requireAuth, (req, res) => {
    const { user, changes } = auth.updateUserRegionalSettingsWithDiff(req.user.id, req.body ?? {});

    if (Object.keys(changes).length > 0) {
      audit.record({
        actor: req.user,
        action: 'user.regional_update',
        targetType: 'user',
        targetId: user.id,
        targetLabel: `${user.formattedName} (${user.username})`,
        details: changes,
      });
    }

    res.json({
      user,
      systemSettings: auth.getSystemSettings(),
      ...auditListIfAllowed(req.user),
    });
  });

  app.patch('/api/auth/me/profile', requireAuth, (req, res) => {
    const { user, changes } = auth.updateMyProfileWithDiff(req.user.id, req.body ?? {});

    if (Object.keys(changes).length > 0) {
      audit.record({
        actor: req.user,
        action: 'user.profile_update',
        targetType: 'user',
        targetId: user.id,
        targetLabel: `${user.formattedName} (${user.username})`,
        details: changes,
      });
    }

    res.json({
      user,
      ...auditListIfAllowed(req.user),
    });
  });

  app.post('/api/auth/me/password', requireAuth, (req, res) => {
    const result = auth.changeMyPassword(req.user.id, req.body ?? {}, getSessionToken(req));

    audit.record({
      actor: req.user,
      action: 'user.password_change',
      targetType: 'user',
      targetId: result.user.id,
      targetLabel: `${result.user.formattedName} (${result.user.username})`,
      details: {
        passwordChanged: true,
        selfService: true,
        clearedDefaultPassword: result.clearedDefaultPassword,
        otherSessionsRevoked: result.otherSessionsRevoked,
      },
    });

    res.json({
      ok: result.ok,
      user: result.user,
      ...auditListIfAllowed(req.user),
    });
  });

  /* ---------------- System Settings, Users, Roles & Audit Routes (RBAC Protected) ---------------- */

  app.get('/api/system-settings', requireAuth, (_req, res) => {
    res.json({ systemSettings: auth.getSystemSettings() });
  });

  app.patch(
    '/api/system-settings',
    requireAuth,
    requirePermission('settings.system'),
    (req, res) => {
      const { systemSettings, changes } = auth.updateSystemSettingsWithDiff(req.body ?? {});
      const updatedUser = auth.getSessionUser(getSessionToken(req)) || req.user;

      if (Object.keys(changes).length > 0) {
        audit.record({
          actor: req.user,
          action: 'system_settings.update',
          targetType: 'system',
          targetId: '1',
          targetLabel: 'System Settings',
          details: changes,
        });
      }

      res.json({
        systemSettings,
        user: updatedUser,
        ...(actorHasPermission(req.user, 'users.manage') ? { users: auth.listUsers() } : {}),
        ...auditListIfAllowed(req.user),
      });
    }
  );

  app.get('/api/roles', requireAuth, (_req, res) => {
    res.json({
      roles: auth.listRoles(),
      permissions: PERMISSIONS,
    });
  });

  app.post('/api/roles', requireAuth, requirePermission('roles.manage'), (req, res) => {
    const role = auth.createRole(req.body ?? {});
    audit.record({
      actor: req.user,
      action: 'role.create',
      targetType: 'role',
      targetId: role.key,
      targetLabel: `${role.name} (${role.key})`,
      details: {
        key: role.key,
        name: role.name,
        permissions: role.permissions,
      },
    });
    res.status(201).json({
      role,
      roles: auth.listRoles(),
      ...auditListIfAllowed(req.user),
    });
  });

  app.patch('/api/roles/:key', requireAuth, requirePermission('roles.manage'), (req, res) => {
    const { role, changes } = auth.updateRoleWithDiff(req.params.key, req.body ?? {});
    if (Object.keys(changes).length > 0) {
      audit.record({
        actor: req.user,
        action: 'role.update',
        targetType: 'role',
        targetId: role.key,
        targetLabel: `${role.name} (${role.key})`,
        details: changes,
      });
    }
    res.json({
      role,
      roles: auth.listRoles(),
      ...auditListIfAllowed(req.user),
    });
  });

  app.delete('/api/roles/:key', requireAuth, requirePermission('roles.manage'), (req, res) => {
    const result = auth.deleteRole(req.params.key);
    audit.record({
      actor: req.user,
      action: 'role.delete',
      targetType: 'role',
      targetId: result.deletedKey,
      targetLabel: `${result.deletedName} (${result.deletedKey})`,
      details: { key: result.deletedKey, name: result.deletedName },
    });
    res.json({
      ...result,
      roles: auth.listRoles(),
      ...auditListIfAllowed(req.user),
    });
  });

  app.get('/api/users', requireAuth, requirePermission('users.manage'), (_req, res) => {
    res.json({ users: auth.listUsers() });
  });

  app.post('/api/users', requireAuth, requirePermission('users.manage'), (req, res) => {
    const user = auth.createUser(req.body ?? {});
    const ledgerNameMap = new Map(ledger.listLedgers().map((l) => [Number(l.id), l.name]));
    const systemAccessSummary = user.allSystemsAccess
      ? 'All systems'
      : user.allowedLedgerIds.length
        ? user.allowedLedgerIds.map((id) => ledgerNameMap.get(id) || `#${id}`).join(', ')
        : 'No systems';
    audit.record({
      actor: req.user,
      action: 'user.create',
      targetType: 'user',
      targetId: user.id,
      targetLabel: `${user.formattedName} (${user.username})`,
      details: {
        username: user.username,
        title: user.title,
        fullName: user.fullName,
        role: user.role,
        timezone: user.timezone,
        systemAccess: systemAccessSummary,
      },
    });
    res.status(201).json({
      user,
      users: auth.listUsers(),
      roles: auth.listRoles(),
      ...auditListIfAllowed(req.user),
    });
  });

  app.patch('/api/users/:id', requireAuth, requirePermission('users.manage'), (req, res) => {
    const { user: updated, changes } = auth.updateUserWithDiff(
      req.params.id,
      req.body ?? {},
      req.user.id
    );
    const currentUser = updated.id === req.user.id ? updated : req.user;

    if (Object.keys(changes).length > 0) {
      let action = 'user.update';
      if (changes.isDisabled?.to === true) {
        action = 'user.disable';
      } else if (changes.isDisabled?.to === false) {
        action = 'user.enable';
      }

      audit.record({
        actor: req.user,
        action,
        targetType: 'user',
        targetId: updated.id,
        targetLabel: `${updated.formattedName} (${updated.username})`,
        details: changes,
      });
    }

    res.json({
      user: updated,
      currentUser,
      users: auth.listUsers(),
      roles: auth.listRoles(),
      ...auditListIfAllowed(req.user),
    });
  });

  app.get('/api/audit-logs', requireAuth, requirePermission('audit.view'), (req, res) => {
    const logs = audit.list({
      limit: req.query.limit,
      targetType: req.query.targetType,
    });
    res.json({ logs });
  });

  /* ---------------- Protected Ledger Routes (RBAC Protected) ---------------- */

  app.get('/api/ledgers', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const includeAll =
      req.query.all === '1' &&
      (actorHasPermission(req.user, 'users.manage') ||
        actorHasPermission(req.user, 'settings.system'));
    res.json({
      ledgers: includeAll
        ? ledger.listLedgers({ includeArchived: true })
        : getAccessibleLedgers(req.user),
    });
  });

  app.get('/api/ledgers/defaults', requireAuth, requirePermission('ledger.view'), (_req, res) => {
    res.json({
      defaultAccounts: DEFAULT_ACCOUNTS.map((a) => ({
        code: a.code,
        name: a.name,
        type: a.type,
        isSystem: Boolean(a.isSystem),
      })),
    });
  });

  app.post('/api/ledgers', requireAuth, requirePermission('systems.create'), (req, res) => {
    const body = req.body ?? {};
    const hasOpeningBalances =
      Array.isArray(body.openingBalances) && body.openingBalances.length > 0;
    if (hasOpeningBalances && !actorHasPermission(req.user, 'opening_balances.manage')) {
      res.status(403).json({
        error: 'Permission "opening_balances.manage" is required to set opening balances.',
      });
      return;
    }

    const created = ledger.createLedgerSystem(body, req.user);
    let effectiveUser = req.user;
    if (req.user && req.user.role !== 'admin' && !req.user.allSystemsAccess) {
      auth.grantUserLedgerAccess(req.user.id, created.id);
      effectiveUser = auth.getSessionUser(getSessionToken(req)) || {
        ...req.user,
        allowedLedgerIds: [...(req.user.allowedLedgerIds || []), created.id],
      };
    }
    audit.record({
      actor: effectiveUser,
      action: 'system.create',
      targetType: 'system',
      targetId: created.id,
      targetLabel: created.name,
      details: {
        name: created.name,
        currency: created.currency,
        fiscalYearStart: created.fiscalYearStart,
        fiscalYearEnd: created.fiscalYearEnd,
        accountingMethod: created.accountingMethod,
      },
    });
    res.status(201).json({
      ledger: created,
      ...buildStatePayload(created.id, effectiveUser),
    });
  });

  app.patch(
    '/api/ledgers/:id/archive',
    requireAuth,
    requirePermission('systems.delete'),
    (req, res) => {
      if (!auth.userCanAccessLedger(req.user, req.params.id)) {
        throw new LedgerError('You do not have access to this bookkeeping system.', 403);
      }
      const nextArchived = Boolean(req.body?.isArchived);
      const updated = ledger.setLedgerArchived(req.params.id, nextArchived);
      audit.record({
        actor: req.user,
        action: nextArchived ? 'system.archive' : 'system.restore',
        targetType: 'system',
        targetId: updated.id,
        targetLabel: updated.name,
        details: { name: updated.name, isArchived: nextArchived },
      });
      res.json({
        ledger: updated,
        ledgers: ledger.listLedgers({ includeArchived: true }),
        ...auditListIfAllowed(req.user),
      });
    }
  );

  app.delete('/api/ledgers/:id', requireAuth, requirePermission('systems.delete'), (req, res) => {
    if (!auth.userCanAccessLedger(req.user, req.params.id)) {
      throw new LedgerError('You do not have access to this bookkeeping system.', 403);
    }
    const result = ledger.deleteLedgerSystem(req.params.id);
    audit.record({
      actor: req.user,
      action: 'system.delete',
      targetType: 'system',
      targetId: result.deletedId,
      targetLabel: result.deletedName,
      details: { name: result.deletedName },
    });
    res.json({
      ...result,
      ...buildStatePayload(undefined, req.user),
      allLedgers: ledger.listLedgers({ includeArchived: true }),
      ...auditListIfAllowed(req.user),
    });
  });

  app.get('/api/state', requireAuth, requirePermission('ledger.view'), (req, res) => {
    res.json(buildStatePayload(getLedgerId(req), req.user));
  });

  app.get('/api/accounts', requireAuth, requirePermission('ledger.view'), (req, res) => {
    res.json({ accounts: ledger.listAccounts(getLedgerId(req)) });
  });

  app.get('/api/accounts/:id/ledger', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const register = ledger.getAccountLedger(
      req.params.id,
      {
        startDate: req.query.startDate,
        endDate: req.query.endDate,
        includeSubaccounts: req.query.includeSubaccounts !== 'false',
      },
      ledgerId
    );
    res.json(register);
  });

  app.post('/api/accounts', requireAuth, requirePermission('accounts.manage'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const account = ledger.createAccount(req.body ?? {}, ledgerId);
    res.status(201).json({
      account,
      ...buildStatePayload(account.ledgerId, req.user),
    });
  });

  app.patch('/api/accounts/:id', requireAuth, requirePermission('accounts.manage'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const account = ledger.updateAccount(req.params.id, req.body ?? {}, ledgerId);
    res.json({
      account,
      ...buildStatePayload(account.ledgerId, req.user),
    });
  });

  app.delete('/api/accounts/:id', requireAuth, requirePermission('accounts.manage'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const result = ledger.deleteAccount(req.params.id, ledgerId);
    res.json({
      ...result,
      ...buildStatePayload(ledgerId, req.user),
    });
  });

  app.get('/api/departments', requireAuth, requirePermission('ledger.view'), (req, res) => {
    res.json({ departments: ledger.listDepartments(getLedgerId(req)) });
  });

  app.post('/api/departments', requireAuth, requirePermission('accounts.manage'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const department = ledger.createDepartment(req.body ?? {}, ledgerId);
    res.status(201).json({
      department,
      ...buildStatePayload(department.ledgerId, req.user),
    });
  });

  app.patch('/api/departments/:id', requireAuth, requirePermission('accounts.manage'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const department = ledger.updateDepartment(req.params.id, req.body ?? {}, ledgerId);
    res.json({
      department,
      ...buildStatePayload(department.ledgerId, req.user),
    });
  });

  app.delete('/api/departments/:id', requireAuth, requirePermission('accounts.manage'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const result = ledger.deleteDepartment(req.params.id, ledgerId);
    res.json({
      ...result,
      ...buildStatePayload(ledgerId, req.user),
    });
  });

  app.get('/api/opening-balances', requireAuth, requirePermission('ledger.view'), (req, res) => {
    res.json(ledger.getOpeningBalances(getLedgerId(req)));
  });

  app.put(
    '/api/opening-balances',
    requireAuth,
    requirePermission('opening_balances.manage'),
    (req, res) => {
      const ledgerId = getLedgerId(req);
      const saved = ledger.saveOpeningBalances(req.body ?? {}, ledgerId, req.user);
      const payload = buildStatePayload(ledgerId, req.user);

      audit.record({
        actor: req.user,
        action: 'opening_balances.update',
        targetType: 'system',
        targetId: payload.activeLedger.id,
        targetLabel: payload.activeLedger.name,
        details: {
          lineCount: saved.entry?.lines?.length ?? 0,
          cleared: !saved.entry,
        },
      });

      res.json(payload);
    }
  );

  app.get('/api/journal-entries', requireAuth, requirePermission('ledger.view'), (req, res) => {
    res.json({ journalEntries: ledger.listJournalEntries(getLedgerId(req)) });
  });

  app.post('/api/journal-entries', requireAuth, requirePermission('journal.create'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const entry = ledger.createJournalEntry(req.body ?? {}, ledgerId, req.user);
    res.status(201).json({
      entry,
      ...buildStatePayload(ledgerId, req.user),
    });
  });

  app.post(
    '/api/expenses/itemized',
    requireAuth,
    requirePermission('journal.create'),
    (req, res) => {
      const ledgerId = getLedgerId(req);
      const entry = ledger.createItemizedExpense(req.body ?? {}, ledgerId, req.user);
      res.status(201).json({
        entry,
        ...buildStatePayload(ledgerId, req.user),
      });
    }
  );

  app.post(
    '/api/journal-entries/:id/void',
    requireAuth,
    requirePermission('journal.void'),
    (req, res) => {
      const ledgerId = getLedgerId(req);
      const { originalEntry, reversalEntry } = ledger.voidJournalEntry(
        req.params.id,
        req.body ?? {},
        ledgerId,
        req.user
      );
      const payload = buildStatePayload(ledgerId, req.user);

      audit.record({
        actor: req.user,
        action: 'journal.void',
        targetType: 'journal',
        targetId: originalEntry.id,
        targetLabel: `#${originalEntry.id} ${originalEntry.description}`,
        details: {
          ledgerId: payload.activeLedger.id,
          ledgerName: payload.activeLedger.name,
          originalEntryId: originalEntry.id,
          reversalEntryId: reversalEntry.id,
          amountCents: originalEntry.totalDebitCents,
          reason: reversalEntry.voidReason || '',
        },
      });

      res.status(201).json({
        originalEntry,
        reversalEntry,
        ...payload,
      });
    }
  );

  app.delete('/api/journal-entries/:id', requireAuth, (_req, res) => {
    res.status(405).json({
      error:
        'Posted journal entries are immutable and cannot be deleted. Void the entry to post a reversing entry instead.',
    });
  });

  /* ---------------- Receipt Image / PDF Attachments (RBAC Protected) ---------------- */

  const rawAttachmentParser = express.raw({
    type: ['image/*', 'application/pdf', 'application/octet-stream'],
    limit: '10mb',
  });
  const jsonAttachmentParser = express.json({ limit: '15mb' });

  app.post(
    '/api/journal-entries/:id/attachments',
    requireAuth,
    requirePermission('journal.create'),
    (req, res, next) => {
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      if (contentType.includes('application/json')) {
        jsonAttachmentParser(req, res, next);
      } else {
        rawAttachmentParser(req, res, next);
      }
    },
    (req, res) => {
      const ledgerId = getLedgerId(req);
      let filename = '';
      let buffer = null;

      if (Buffer.isBuffer(req.body)) {
        const rawHeader = req.headers['x-filename'] || '';
        try {
          filename = decodeURIComponent(String(rawHeader));
        } catch {
          filename = String(rawHeader);
        }
        buffer = req.body;
      } else if (req.body && typeof req.body === 'object' && typeof req.body.base64 === 'string') {
        filename = String(req.body.filename || '');
        const cleanBase64 = req.body.base64.replace(/^data:[^;]+;base64,/i, '');
        buffer = Buffer.from(cleanBase64, 'base64');
      }

      const attachment = ledger.addEntryAttachment(
        req.params.id,
        { filename, buffer },
        ledgerId,
        req.user
      );

      audit.record({
        actor: req.user,
        action: 'attachment.upload',
        targetType: 'journal',
        targetId: attachment.entryId,
        targetLabel: `Entry #${attachment.entryId} · ${attachment.filename}`,
        details: {
          attachmentId: attachment.id,
          entryId: attachment.entryId,
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.sizeBytes,
          sha256: attachment.sha256.slice(0, 16),
        },
      });

      res.status(201).json({
        attachment,
        ...buildStatePayload(attachment.ledgerId, req.user),
      });
    }
  );

  app.get('/api/attachments/:id', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const att = ledger.getEntryAttachment(req.params.id);
    if (!auth.userCanAccessLedger(req.user, att.ledgerId)) {
      throw new LedgerError('You do not have access to this bookkeeping system.', 403);
    }
    const disposition = req.query.download === '1' ? 'attachment' : 'inline';
    const safeQuoted = att.filename.replace(/["\\\r\n]/g, '_');
    const encodedName = encodeURIComponent(att.filename);

    res.setHeader('Content-Type', att.mimeType);
    res.setHeader('Content-Length', String(att.data.length));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader(
      'Content-Disposition',
      `${disposition}; filename="${safeQuoted}"; filename*=UTF-8''${encodedName}`
    );
    res.send(att.data);
  });

  app.delete('/api/attachments/:id', requireAuth, requirePermission('journal.void'), (req, res) => {
    const att = ledger.getEntryAttachment(req.params.id);
    if (!auth.userCanAccessLedger(req.user, att.ledgerId)) {
      throw new LedgerError('You do not have access to this bookkeeping system.', 403);
    }
    const deleted = ledger.deleteEntryAttachment(req.params.id, req.user);
    audit.record({
      actor: req.user,
      action: 'attachment.delete',
      targetType: 'journal',
      targetId: deleted.entryId,
      targetLabel: `Entry #${deleted.entryId} · ${deleted.filename}`,
      details: {
        attachmentId: deleted.deletedId,
        entryId: deleted.entryId,
        filename: deleted.filename,
      },
    });
    res.json({
      ...deleted,
      ...buildStatePayload(deleted.ledgerId, req.user),
    });
  });

  /* ---------------- Receipt OCR & Auto-Itemization Routes ---------------- */

  async function runReceiptOcrForLedger({ buffer, ledgerId, user }) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new LedgerError('Uploaded receipt file is empty.', 400);
    }
    if (buffer.length > MAX_ATTACHMENT_BYTES) {
      throw new LedgerError(
        `Receipt file exceeds the ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MB limit.`,
        413
      );
    }
    const detectedMime = detectAttachmentMimeType(buffer);
    if (!detectedMime) {
      throw new LedgerError(
        'Unsupported file type for OCR. Allowed formats: JPEG, PNG, WebP, GIF, and PDF.',
        400
      );
    }

    const activeLedger = ledger.resolveLedger(ledgerId);
    const ocr = await extractTextFromReceiptBuffer({
      buffer,
      mimeType: detectedMime,
    });
    const accounts = ledger.listAccounts(activeLedger.id);
    const history = ledger.getCategorizationHistory(activeLedger.id);
    const parsed = parseReceiptOcr({
      rawText: ocr.rawText,
      rows: ocr.rows,
      accounts,
      history,
      dateFormat: user?.dateFormat || 'DMY',
    });

    return {
      engine: ocr.engine,
      engineLabel: ocr.engineLabel,
      pages: ocr.pages,
      mimeType: detectedMime,
      averageConfidence: ocr.averageConfidence,
      rawText: ocr.rawText,
      parsed,
    };
  }

  app.post(
    '/api/ocr/receipt',
    requireAuth,
    requirePermission('journal.create'),
    (req, res, next) => {
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      if (contentType.includes('application/json')) {
        jsonAttachmentParser(req, res, next);
      } else {
        rawAttachmentParser(req, res, next);
      }
    },
    async (req, res) => {
      const ledgerId = getLedgerId(req);
      let buffer = null;

      if (Buffer.isBuffer(req.body)) {
        buffer = req.body;
      } else if (req.body && typeof req.body === 'object' && typeof req.body.base64 === 'string') {
        const cleanBase64 = req.body.base64.replace(/^data:[^;]+;base64,/i, '');
        buffer = Buffer.from(cleanBase64, 'base64');
      }

      const result = await runReceiptOcrForLedger({
        buffer,
        ledgerId,
        user: req.user,
      });
      res.json(result);
    }
  );

  app.post(
    '/api/attachments/:id/ocr',
    requireAuth,
    requirePermission('ledger.view'),
    async (req, res) => {
      const att = ledger.getEntryAttachment(req.params.id);
      const result = await runReceiptOcrForLedger({
        buffer: att.data,
        ledgerId: att.ledgerId,
        user: req.user,
      });
      res.json({
        attachmentId: att.id,
        filename: att.filename,
        ...result,
      });
    }
  );

  /* ---------------- Financial Statements & Reporting Routes (Phase 2) ---------------- */

  app.get('/api/reports/trial-balance', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const ledgerId = getLedgerId(req);
    res.json(
      reports.getTrialBalance(ledgerId, {
        asOf: req.query.asOf,
        mode: req.query.mode,
      })
    );
  });

  app.get('/api/reports/balance-sheet', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const ledgerId = getLedgerId(req);
    res.json(
      reports.getBalanceSheet(ledgerId, {
        asOf: req.query.asOf,
        compareAsOf: req.query.compareAsOf,
      })
    );
  });

  app.get('/api/reports/income-statement', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const ledgerId = getLedgerId(req);
    res.json(
      reports.getIncomeStatement(ledgerId, {
        startDate: req.query.startDate,
        endDate: req.query.endDate,
        format: req.query.format,
        compareStartDate: req.query.compareStartDate,
        compareEndDate: req.query.compareEndDate,
        departmentId: req.query.departmentId,
      })
    );
  });

  app.get('/api/reports/cash-flow', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const ledgerId = getLedgerId(req);
    res.json(
      reports.getCashFlowStatement(ledgerId, {
        startDate: req.query.startDate,
        endDate: req.query.endDate,
      })
    );
  });

  app.get('/api/reports/equity', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const ledgerId = getLedgerId(req);
    res.json(
      reports.getEquityStatement(ledgerId, {
        startDate: req.query.startDate,
        endDate: req.query.endDate,
      })
    );
  });

  app.get('/api/reports/budget-variance', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const ledgerId = getLedgerId(req);
    res.json(
      budgets.getBudgetVariance(ledgerId, {
        budgetId: req.query.budgetId,
        startDate: req.query.startDate,
        endDate: req.query.endDate,
        departmentId: req.query.departmentId,
      })
    );
  });

  /* ---------------- Budgeting Routes (Phase 4) ---------------- */

  app.get('/api/budgets', requireAuth, requirePermission('ledger.view'), (req, res) => {
    res.json({ budgets: budgets.listBudgets(getLedgerId(req)) });
  });

  app.post('/api/budgets', requireAuth, requirePermission('accounts.manage'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const created = budgets.createBudget(req.body ?? {}, ledgerId, req.user);
    res.status(201).json({
      ...created,
      ...buildStatePayload(created.budget.ledgerId, req.user),
    });
  });

  app.get('/api/budgets/:id', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const ledgerId = getLedgerId(req);
    res.json(budgets.getBudget(req.params.id, ledgerId));
  });

  app.put('/api/budgets/:id', requireAuth, requirePermission('accounts.manage'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const updated = budgets.updateBudget(req.params.id, req.body ?? {}, ledgerId, req.user);
    res.json({
      ...updated,
      ...buildStatePayload(updated.budget.ledgerId, req.user),
    });
  });

  app.delete('/api/budgets/:id', requireAuth, requirePermission('accounts.manage'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const result = budgets.deleteBudget(req.params.id, ledgerId, req.user);
    res.json({
      ...result,
      ...buildStatePayload(ledgerId, req.user),
    });
  });

  /* ---------------- Adjusting Entries, Auto-Reversals & Recurring Templates (Phase 5) ---------------- */

  app.post(
    '/api/adjusting-entries',
    requireAuth,
    requirePermission('journal.create'),
    (req, res) => {
      const ledgerId = getLedgerId(req);
      const entry = ledger.createJournalEntry(
        { ...(req.body ?? {}), entryType: 'adjusting' },
        ledgerId,
        req.user
      );
      const payload = buildStatePayload(ledgerId, req.user);
      audit.record({
        actor: req.user,
        action: 'journal.adjusting',
        targetType: 'journal',
        targetId: entry.id,
        targetLabel: `#${entry.id} ${entry.description}`,
        details: {
          adjustingCategory: entry.adjustingCategory,
          autoReverse: entry.autoReverse,
          reverseDate: entry.reverseDate,
          amountCents: entry.totalDebitCents,
        },
      });
      res.status(201).json({ entry, ...payload });
    }
  );

  app.get('/api/reversals/pending', requireAuth, requirePermission('ledger.view'), (req, res) => {
    res.json({
      pendingReversals: recurring.listPendingAutoReversals(getLedgerId(req), {
        asOf: req.query.asOf,
      }),
    });
  });

  app.post(
    '/api/reversals/post-due',
    requireAuth,
    requirePermission('journal.create'),
    (req, res) => {
      const ledgerId = getLedgerId(req);
      const result = recurring.postDueAutoReversals(ledgerId, req.body ?? {}, req.user);
      res.json({
        ...result,
        ...buildStatePayload(ledgerId, req.user),
      });
    }
  );

  app.get('/api/recurring-templates', requireAuth, requirePermission('ledger.view'), (req, res) => {
    res.json({
      templates: recurring.listTemplates(getLedgerId(req), { asOf: req.query.asOf }),
      pendingReversals: recurring.listPendingAutoReversals(getLedgerId(req), { asOf: req.query.asOf }),
    });
  });

  app.post(
    '/api/recurring-templates',
    requireAuth,
    requirePermission('journal.create'),
    (req, res) => {
      const ledgerId = getLedgerId(req);
      const template = recurring.createTemplate(req.body ?? {}, ledgerId, req.user);
      res.status(201).json({
        template,
        ...buildStatePayload(ledgerId, req.user),
      });
    }
  );

  app.patch(
    '/api/recurring-templates/:id',
    requireAuth,
    requirePermission('journal.create'),
    (req, res) => {
      const ledgerId = getLedgerId(req);
      const template = recurring.updateTemplate(req.params.id, req.body ?? {}, ledgerId, req.user);
      res.json({
        template,
        ...buildStatePayload(ledgerId, req.user),
      });
    }
  );

  app.delete(
    '/api/recurring-templates/:id',
    requireAuth,
    requirePermission('journal.create'),
    (req, res) => {
      const ledgerId = getLedgerId(req);
      const result = recurring.deleteTemplate(req.params.id, ledgerId, req.user);
      res.json({
        ...result,
        ...buildStatePayload(ledgerId, req.user),
      });
    }
  );

  app.post(
    '/api/recurring-templates/post-due',
    requireAuth,
    requirePermission('journal.create'),
    (req, res) => {
      const ledgerId = getLedgerId(req);
      const result = recurring.postDueTemplates(ledgerId, req.body ?? {}, req.user);
      res.json({
        ...result,
        ...buildStatePayload(ledgerId, req.user),
      });
    }
  );

  /* ---------------- Bank & Credit Card Reconciliation Routes (Phase 3) ---------------- */

  const statementJsonParser = express.json({ limit: '25mb' });

  app.get('/api/reconciliations', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const ledgerId = getLedgerId(req);
    res.json(reconciliation.listReconciliations(req.query.accountId, ledgerId));
  });

  app.post('/api/reconciliations', requireAuth, requirePermission('journal.create'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const workspace = reconciliation.startOrUpdateReconciliation(req.body ?? {}, ledgerId, req.user);
    res.status(201).json(workspace);
  });

  app.get('/api/reconciliations/:id', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const ledgerId = getLedgerId(req);
    res.json(reconciliation.getReconciliation(req.params.id, ledgerId));
  });

  app.patch(
    '/api/reconciliations/:id/lines',
    requireAuth,
    requirePermission('journal.create'),
    (req, res) => {
      const ledgerId = getLedgerId(req);
      const workspace = reconciliation.setReconciliationLines(
        req.params.id,
        req.body ?? {},
        ledgerId,
        req.user
      );
      res.json(workspace);
    }
  );

  app.post(
    '/api/reconciliations/:id/adjustments',
    requireAuth,
    requirePermission('journal.create'),
    (req, res) => {
      const ledgerId = getLedgerId(req);
      const result = reconciliation.postReconciliationAdjustment(
        req.params.id,
        req.body ?? {},
        ledgerId,
        req.user
      );
      res.status(201).json({
        ...result,
        ...buildStatePayload(result.workspace.reconciliation.ledgerId, req.user),
      });
    }
  );

  app.post(
    '/api/reconciliations/:id/import',
    requireAuth,
    requirePermission('journal.create'),
    statementJsonParser,
    (req, res) => {
      const ledgerId = getLedgerId(req);
      const body = req.body ?? {};
      const result = reconciliation.importAndMatchStatement(
        req.params.id,
        {
          content: body.content,
          source: body.source || 'auto',
          dateFormat: body.dateFormat || req.user?.dateFormat || 'DMY',
          invertSign: body.invertSign,
          autoClear: body.autoClear !== false,
        },
        ledgerId,
        req.user
      );
      res.json(result);
    }
  );

  app.post(
    '/api/reconciliations/:id/complete',
    requireAuth,
    requirePermission('journal.create'),
    (req, res) => {
      const ledgerId = getLedgerId(req);
      const workspace = reconciliation.completeReconciliation(req.params.id, ledgerId, req.user);
      const rec = workspace.reconciliation;
      audit.record({
        actor: req.user,
        action: 'reconciliation.complete',
        targetType: 'account',
        targetId: rec.accountId,
        targetLabel: `${workspace.account.code} ${workspace.account.name}`,
        details: {
          reconciliationId: rec.id,
          statementDate: rec.statementDate,
          statementEndingBalanceCents: rec.statementEndingBalanceCents,
          clearedCount: workspace.summary.clearedCount,
        },
      });
      res.json({
        workspace,
        ...buildStatePayload(rec.ledgerId, req.user),
      });
    }
  );

  app.post(
    '/api/reconciliations/:id/reopen',
    requireAuth,
    requirePermission('journal.void'),
    (req, res) => {
      const ledgerId = getLedgerId(req);
      const workspace = reconciliation.reopenReconciliation(req.params.id, ledgerId, req.user);
      const rec = workspace.reconciliation;
      audit.record({
        actor: req.user,
        action: 'reconciliation.reopen',
        targetType: 'account',
        targetId: rec.accountId,
        targetLabel: `${workspace.account.code} ${workspace.account.name}`,
        details: {
          reconciliationId: rec.id,
          statementDate: rec.statementDate,
        },
      });
      res.json({
        workspace,
        ...buildStatePayload(rec.ledgerId, req.user),
      });
    }
  );

  app.delete(
    '/api/reconciliations/:id',
    requireAuth,
    requirePermission('journal.create'),
    (req, res) => {
      const ledgerId = getLedgerId(req);
      const result = reconciliation.cancelReconciliation(req.params.id, ledgerId, req.user);
      res.json(result);
    }
  );

  /* ---------------- Period Locking & Year-End Close Routes (RBAC Protected) ---------------- */

  app.put('/api/period/lock', requireAuth, requirePermission('period.lock'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const { activeLedger, previousLockThroughDate, lockThroughDate } = ledger.setPeriodLock(
      ledgerId,
      req.body ?? {},
      req.user
    );

    if (previousLockThroughDate !== lockThroughDate) {
      audit.record({
        actor: req.user,
        action: lockThroughDate ? 'period.lock' : 'period.unlock',
        targetType: 'system',
        targetId: activeLedger.id,
        targetLabel: activeLedger.name,
        details: {
          previousLockThroughDate: previousLockThroughDate || '(unlocked)',
          lockThroughDate: lockThroughDate || '(unlocked)',
        },
      });
    }

    res.json(buildStatePayload(activeLedger.id, req.user));
  });

  app.get(
    '/api/period/close-preview',
    requireAuth,
    requirePermission('period.close_year'),
    (req, res) => {
      const ledgerId = getLedgerId(req);
      const preview = ledger.previewYearEndClose(ledgerId, {
        periodEnd: req.query.periodEnd,
      });
      res.json(preview);
    }
  );

  /* ---------------- Monthly Fiscal Periods & Closing Checklist (Phase 6) ---------------- */

  app.get('/api/fiscal-periods', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const data = periods.listFiscalPeriods(ledgerId, {
      fiscalYear: req.query.fiscalYear,
    });
    res.json(data);
  });

  app.get('/api/fiscal-periods/:id', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const period = periods.getFiscalPeriod(req.params.id, ledgerId);
    res.json(period);
  });

  app.patch('/api/fiscal-periods/:id/status', requireAuth, (req, res) => {
    const ledgerId = getLedgerId(req);
    const result = periods.setPeriodStatus(req.params.id, req.body ?? {}, ledgerId, req.user);
    if (result.previousStatus !== result.period.status) {
      const activeLedger = ledger.getLedger(result.ledgerId);
      audit.record({
        actor: req.user,
        action: 'period.status_change',
        targetType: 'system',
        targetId: activeLedger.id,
        targetLabel: `${activeLedger.name} · ${result.period.label}`,
        details: {
          periodId: result.period.id,
          fiscalYear: result.period.fiscalYear,
          periodNumber: result.period.periodNumber,
          label: result.period.label,
          previousStatus: result.previousStatus,
          status: result.period.status,
        },
      });
    }
    res.json({
      ...result,
      state: buildStatePayload(result.ledgerId, req.user),
    });
  });

  app.post('/api/fiscal-periods/:id/tasks', requireAuth, (req, res) => {
    const ledgerId = getLedgerId(req);
    const result = periods.createClosingTask(req.params.id, req.body ?? {}, ledgerId, req.user);
    res.status(201).json(result);
  });

  app.patch('/api/closing-tasks/:id', requireAuth, (req, res) => {
    const ledgerId = getLedgerId(req);
    const result = periods.updateClosingTask(req.params.id, req.body ?? {}, ledgerId, req.user);
    res.json(result);
  });

  app.delete('/api/closing-tasks/:id', requireAuth, (req, res) => {
    const ledgerId = getLedgerId(req);
    const result = periods.deleteClosingTask(req.params.id, ledgerId, req.user);
    res.json(result);
  });

  app.post(
    '/api/period/close-year',
    requireAuth,
    requirePermission('period.close_year'),
    (req, res) => {
      const ledgerId = getLedgerId(req);
      const { closeRecord, closingEntry, activeLedger } = ledger.closeFiscalYear(
        ledgerId,
        req.body ?? {},
        req.user
      );

      let autoReversals = { postedCount: 0, posted: [] };
      if (req.body?.postAutoReversals !== false) {
        autoReversals = recurring.postDueAutoReversals(
          activeLedger.id,
          { asOf: activeLedger.fiscalYearStart.slice(0, 10) },
          req.user
        );
      }

      audit.record({
        actor: req.user,
        action: 'period.year_end_close',
        targetType: 'system',
        targetId: activeLedger.id,
        targetLabel: activeLedger.name,
        details: {
          periodStart: closeRecord.periodStart,
          periodEnd: closeRecord.periodEnd,
          netIncomeCents: closeRecord.netIncomeCents,
          closingEntryId: closeRecord.closingEntryId,
          autoReversalsPosted: autoReversals.postedCount,
        },
      });

      res.status(201).json({
        closeRecord,
        closingEntry,
        autoReversals,
        ...buildStatePayload(activeLedger.id, req.user),
      });
    }
  );

  /* ---------------- Fixed Assets, Depreciation & Amortization Schedules (Phase 7) ---------------- */

  app.get('/api/fixed-assets', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const ledgerId = getLedgerId(req);
    res.json(assets.listFixedAssets(ledgerId));
  });

  app.post('/api/fixed-assets', requireAuth, requirePermission('journal.create'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const asset = assets.createFixedAsset(req.body ?? {}, ledgerId, req.user);
    res.status(201).json({
      asset,
      ...assets.listFixedAssets(asset.ledgerId),
    });
  });

  app.delete('/api/fixed-assets/:id', requireAuth, requirePermission('accounts.manage'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const result = assets.deleteFixedAsset(req.params.id, ledgerId, req.user);
    res.json({
      ...result,
      ...assets.listFixedAssets(ledgerId),
    });
  });

  app.post(
    '/api/fixed-assets/depreciate',
    requireAuth,
    requirePermission('journal.create'),
    (req, res) => {
      const ledgerId = getLedgerId(req);
      const run = assets.postMonthlyDepreciation(ledgerId, req.body ?? {}, req.user);
      const activeLedger = ledger.resolveLedger(ledgerId);
      if (run.postedCount > 0) {
        audit.record({
          actor: req.user,
          action: 'fixed_asset.depreciate',
          targetType: 'system',
          targetId: activeLedger.id,
          targetLabel: `${activeLedger.name} · ${run.periodMonth}`,
          details: {
            periodMonth: run.periodMonth,
            postedCount: run.postedCount,
            totalAmountCents: run.totalAmountCents,
          },
        });
      }
      res.status(201).json({
        ...run,
        register: assets.listFixedAssets(activeLedger.id),
        state: buildStatePayload(activeLedger.id, req.user),
      });
    }
  );

  app.post(
    '/api/fixed-assets/:id/dispose',
    requireAuth,
    requirePermission('journal.create'),
    (req, res) => {
      const ledgerId = getLedgerId(req);
      const result = assets.disposeFixedAsset(req.params.id, req.body ?? {}, ledgerId, req.user);
      const activeLedger = ledger.resolveLedger(result.asset.ledgerId);
      audit.record({
        actor: req.user,
        action: 'fixed_asset.dispose',
        targetType: 'system',
        targetId: activeLedger.id,
        targetLabel: `${activeLedger.name} · ${result.asset.name}`,
        details: {
          assetId: result.asset.id,
          disposalDate: result.asset.disposalDate,
          proceedsCents: result.proceedsCents,
          bookValueCents: result.bookValueCents,
          gainLossCents: result.gainLossCents,
          disposalEntryId: result.disposalEntry.id,
        },
      });
      res.status(201).json({
        ...result,
        register: assets.listFixedAssets(activeLedger.id),
        state: buildStatePayload(activeLedger.id, req.user),
      });
    }
  );

  app.get('/api/amortization-schedules', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const ledgerId = getLedgerId(req);
    res.json(assets.listAmortizationSchedules(ledgerId));
  });

  app.post(
    '/api/amortization-schedules',
    requireAuth,
    requirePermission('journal.create'),
    (req, res) => {
      const ledgerId = getLedgerId(req);
      const schedule = assets.createAmortizationSchedule(req.body ?? {}, ledgerId, req.user);
      res.status(201).json({
        schedule,
        ...assets.listAmortizationSchedules(schedule.ledgerId),
      });
    }
  );

  app.delete(
    '/api/amortization-schedules/:id',
    requireAuth,
    requirePermission('accounts.manage'),
    (req, res) => {
      const ledgerId = getLedgerId(req);
      const result = assets.deleteAmortizationSchedule(req.params.id, ledgerId, req.user);
      res.json({
        ...result,
        ...assets.listAmortizationSchedules(ledgerId),
      });
    }
  );

  app.post(
    '/api/amortization-schedules/recognize',
    requireAuth,
    requirePermission('journal.create'),
    (req, res) => {
      const ledgerId = getLedgerId(req);
      const run = assets.postMonthlyAmortization(ledgerId, req.body ?? {}, req.user);
      const activeLedger = ledger.resolveLedger(ledgerId);
      if (run.postedCount > 0) {
        audit.record({
          actor: req.user,
          action: 'schedule.amortize',
          targetType: 'system',
          targetId: activeLedger.id,
          targetLabel: `${activeLedger.name} · ${run.periodMonth}`,
          details: {
            periodMonth: run.periodMonth,
            postedCount: run.postedCount,
            totalAmountCents: run.totalAmountCents,
          },
        });
      }
      res.status(201).json({
        ...run,
        schedulesData: assets.listAmortizationSchedules(activeLedger.id),
        state: buildStatePayload(activeLedger.id, req.user),
      });
    }
  );

  /* ---------------- Contacts & Accounts Payable (AP) Sub-Ledger (Phase 8) ---------------- */

  app.get('/api/contacts', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const contacts = payables.listContacts(ledgerId, {
      type: req.query.type || null,
      includeArchived: req.query.includeArchived === 'true' || req.query.includeArchived === '1',
    });
    res.json({ contacts });
  });

  app.post('/api/contacts', requireAuth, requirePermission('journal.create'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const contact = payables.createContact(req.body ?? {}, ledgerId, req.user);
    res.status(201).json({
      contact,
      contacts: payables.listContacts(contact.ledgerId),
    });
  });

  app.patch('/api/contacts/:id', requireAuth, requirePermission('journal.create'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const contact = payables.updateContact(req.params.id, req.body ?? {}, ledgerId, req.user);
    res.json({
      contact,
      contacts: payables.listContacts(contact.ledgerId),
    });
  });

  app.delete('/api/contacts/:id', requireAuth, requirePermission('accounts.manage'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const result = payables.deleteContact(req.params.id, ledgerId, req.user);
    res.json({
      ...result,
      contacts: payables.listContacts(ledgerId),
    });
  });

  app.get('/api/purchase-orders', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const ledgerId = getLedgerId(req);
    res.json({ purchaseOrders: payables.listPurchaseOrders(ledgerId) });
  });

  app.post('/api/purchase-orders', requireAuth, requirePermission('journal.create'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const purchaseOrder = payables.createPurchaseOrder(req.body ?? {}, ledgerId, req.user);
    res.status(201).json({
      purchaseOrder,
      purchaseOrders: payables.listPurchaseOrders(purchaseOrder.ledgerId),
    });
  });

  app.post(
    '/api/purchase-orders/:id/convert',
    requireAuth,
    requirePermission('journal.create'),
    (req, res) => {
      const ledgerId = getLedgerId(req);
      const result = payables.convertPurchaseOrderToBill(
        req.params.id,
        req.body ?? {},
        ledgerId,
        req.user
      );
      const activeLedger = ledger.resolveLedger(result.bill.ledgerId);
      audit.record({
        actor: req.user,
        action: 'ap.bill_create',
        targetType: 'system',
        targetId: activeLedger.id,
        targetLabel: `${activeLedger.name} · ${result.bill.vendorName}`,
        details: {
          billId: result.bill.id,
          billNumber: result.bill.billNumber,
          totalCents: result.bill.totalCents,
          poId: result.purchaseOrder.id,
          journalEntryId: result.journalEntry.id,
        },
      });
      res.status(201).json({
        ...result,
        purchaseOrders: payables.listPurchaseOrders(activeLedger.id),
        bills: payables.listBills(activeLedger.id),
        state: buildStatePayload(activeLedger.id, req.user),
      });
    }
  );

  app.post(
    '/api/purchase-orders/:id/cancel',
    requireAuth,
    requirePermission('journal.create'),
    (req, res) => {
      const ledgerId = getLedgerId(req);
      const purchaseOrder = payables.cancelPurchaseOrder(req.params.id, ledgerId, req.user);
      res.json({
        purchaseOrder,
        purchaseOrders: payables.listPurchaseOrders(purchaseOrder.ledgerId),
      });
    }
  );

  app.get('/api/bills', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const ledgerId = getLedgerId(req);
    res.json({
      bills: payables.listBills(ledgerId, {
        status: req.query.status || null,
        vendorId: req.query.vendorId || null,
      }),
    });
  });

  app.post('/api/bills', requireAuth, requirePermission('journal.create'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const { bill, journalEntry } = payables.createBill(req.body ?? {}, ledgerId, req.user);
    const activeLedger = ledger.resolveLedger(bill.ledgerId);
    audit.record({
      actor: req.user,
      action: 'ap.bill_create',
      targetType: 'system',
      targetId: activeLedger.id,
      targetLabel: `${activeLedger.name} · ${bill.vendorName}`,
      details: {
        billId: bill.id,
        billNumber: bill.billNumber,
        totalCents: bill.totalCents,
        journalEntryId: journalEntry.id,
      },
    });
    res.status(201).json({
      bill,
      journalEntry,
      bills: payables.listBills(activeLedger.id),
      state: buildStatePayload(activeLedger.id, req.user),
    });
  });

  app.post('/api/bills/:id/void', requireAuth, requirePermission('journal.void'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const result = payables.voidBill(req.params.id, req.body ?? {}, ledgerId, req.user);
    const activeLedger = ledger.resolveLedger(result.bill.ledgerId);
    audit.record({
      actor: req.user,
      action: 'ap.bill_void',
      targetType: 'system',
      targetId: activeLedger.id,
      targetLabel: `${activeLedger.name} · ${result.bill.vendorName}`,
      details: {
        billId: result.bill.id,
        billNumber: result.bill.billNumber,
      },
    });
    res.json({
      ...result,
      bills: payables.listBills(activeLedger.id),
      state: buildStatePayload(activeLedger.id, req.user),
    });
  });

  app.get('/api/bill-payments', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const ledgerId = getLedgerId(req);
    res.json({ payments: payables.listBillPayments(ledgerId) });
  });

  app.post('/api/bill-payments', requireAuth, requirePermission('journal.create'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const { payment, journalEntry } = payables.payBills(req.body ?? {}, ledgerId, req.user);
    const activeLedger = ledger.resolveLedger(payment.ledgerId);
    audit.record({
      actor: req.user,
      action: 'ap.payment_create',
      targetType: 'system',
      targetId: activeLedger.id,
      targetLabel: `${activeLedger.name} · ${payment.vendorName}`,
      details: {
        paymentId: payment.id,
        paymentMethod: payment.paymentMethod,
        referenceNumber: payment.referenceNumber,
        totalCents: payment.totalCents,
        journalEntryId: journalEntry.id,
      },
    });
    res.status(201).json({
      payment,
      journalEntry,
      bills: payables.listBills(activeLedger.id),
      payments: payables.listBillPayments(activeLedger.id),
      state: buildStatePayload(activeLedger.id, req.user),
    });
  });

  app.get('/api/reports/ap-aging', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const ledgerId = getLedgerId(req);
    res.json(payables.getApAging(ledgerId, { asOf: req.query.asOf || null }));
  });

  /* ---------------- Accounts Receivable (AR) Sub-Ledger & Statements (Phase 9) ---------------- */

  app.get('/api/invoices', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const ledgerId = getLedgerId(req);
    res.json({
      invoices: receivables.listInvoices(ledgerId, {
        status: req.query.status || null,
        customerId: req.query.customerId || null,
      }),
    });
  });

  app.post('/api/invoices', requireAuth, requirePermission('journal.create'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const { invoice, journalEntry } = receivables.createInvoice(req.body ?? {}, ledgerId, req.user);
    const activeLedger = ledger.resolveLedger(invoice.ledgerId);
    audit.record({
      actor: req.user,
      action: 'ar.invoice_create',
      targetType: 'system',
      targetId: activeLedger.id,
      targetLabel: `${activeLedger.name} · ${invoice.customerName}`,
      details: {
        invoiceId: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        totalCents: invoice.totalCents,
        journalEntryId: journalEntry.id,
      },
    });
    res.status(201).json({
      invoice,
      journalEntry,
      invoices: receivables.listInvoices(activeLedger.id),
      state: buildStatePayload(activeLedger.id, req.user),
    });
  });

  app.post('/api/invoices/:id/void', requireAuth, requirePermission('journal.void'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const result = receivables.voidInvoice(req.params.id, req.body ?? {}, ledgerId, req.user);
    const activeLedger = ledger.resolveLedger(result.invoice.ledgerId);
    audit.record({
      actor: req.user,
      action: 'ar.invoice_void',
      targetType: 'system',
      targetId: activeLedger.id,
      targetLabel: `${activeLedger.name} · ${result.invoice.customerName}`,
      details: {
        invoiceId: result.invoice.id,
        invoiceNumber: result.invoice.invoiceNumber,
      },
    });
    res.json({
      ...result,
      invoices: receivables.listInvoices(activeLedger.id),
      state: buildStatePayload(activeLedger.id, req.user),
    });
  });

  app.get('/api/invoice-payments', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const ledgerId = getLedgerId(req);
    res.json({ payments: receivables.listInvoicePayments(ledgerId) });
  });

  app.post('/api/invoice-payments', requireAuth, requirePermission('journal.create'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const { payment, journalEntry } = receivables.receivePayment(req.body ?? {}, ledgerId, req.user);
    const activeLedger = ledger.resolveLedger(payment.ledgerId);
    audit.record({
      actor: req.user,
      action: 'ar.payment_receive',
      targetType: 'system',
      targetId: activeLedger.id,
      targetLabel: `${activeLedger.name} · ${payment.customerName}`,
      details: {
        paymentId: payment.id,
        paymentMethod: payment.paymentMethod,
        referenceNumber: payment.referenceNumber,
        totalCents: payment.totalCents,
        journalEntryId: journalEntry.id,
      },
    });
    res.status(201).json({
      payment,
      journalEntry,
      invoices: receivables.listInvoices(activeLedger.id),
      payments: receivables.listInvoicePayments(activeLedger.id),
      state: buildStatePayload(activeLedger.id, req.user),
    });
  });

  app.get('/api/credit-memos', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const ledgerId = getLedgerId(req);
    res.json({ creditMemos: receivables.listCreditMemos(ledgerId) });
  });

  app.post('/api/credit-memos', requireAuth, requirePermission('journal.create'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const { creditMemo, journalEntry } = receivables.createCreditMemo(
      req.body ?? {},
      ledgerId,
      req.user
    );
    const activeLedger = ledger.resolveLedger(creditMemo.ledgerId);
    audit.record({
      actor: req.user,
      action: 'ar.credit_memo',
      targetType: 'system',
      targetId: activeLedger.id,
      targetLabel: `${activeLedger.name} · ${creditMemo.customerName}`,
      details: {
        creditMemoId: creditMemo.id,
        memoNumber: creditMemo.memoNumber,
        amountCents: creditMemo.amountCents,
        invoiceId: creditMemo.invoiceId,
        journalEntryId: journalEntry.id,
      },
    });
    res.status(201).json({
      creditMemo,
      journalEntry,
      creditMemos: receivables.listCreditMemos(activeLedger.id),
      invoices: receivables.listInvoices(activeLedger.id),
      state: buildStatePayload(activeLedger.id, req.user),
    });
  });

  app.get('/api/reports/ar-aging', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const ledgerId = getLedgerId(req);
    res.json(receivables.getArAging(ledgerId, { asOf: req.query.asOf || null }));
  });

  app.post(
    '/api/reports/ar-aging/bad-debt-adjustment',
    requireAuth,
    requirePermission('journal.create'),
    (req, res) => {
      const ledgerId = getLedgerId(req);
      const result = receivables.postBadDebtAdjustment(ledgerId, req.body ?? {}, req.user);
      const activeLedger = ledger.resolveLedger(ledgerId);
      if (result.posted) {
        audit.record({
          actor: req.user,
          action: 'ar.bad_debt_adjust',
          targetType: 'system',
          targetId: activeLedger.id,
          targetLabel: activeLedger.name,
          details: {
            existingAllowanceCents: result.existingAllowanceCents,
            targetAllowanceCents: result.targetAllowanceCents,
            deltaCents: result.deltaCents,
            journalEntryId: result.journalEntry.id,
          },
        });
      }
      res.status(result.posted ? 201 : 200).json({
        ...result,
        state: buildStatePayload(activeLedger.id, req.user),
      });
    }
  );

  app.get(
    '/api/customers/:id/statement',
    requireAuth,
    requirePermission('ledger.view'),
    (req, res) => {
      const ledgerId = getLedgerId(req);
      res.json(
        receivables.getCustomerStatement(req.params.id, ledgerId, {
          startDate: req.query.startDate || null,
          endDate: req.query.endDate || null,
        })
      );
    }
  );

  /* ---------------- Enterprise Controls, 4-Eyes Approvals, Inventory & Payroll (Phase 10) ---------------- */

  app.get('/api/enterprise/controls', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const ledgerId = getLedgerId(req);
    res.json(enterprise.getControlsConfig(ledgerId));
  });

  app.put('/api/enterprise/controls', requireAuth, (req, res) => {
    const ledgerId = getLedgerId(req);
    const config = enterprise.updateControlsConfig(ledgerId, req.body ?? {}, req.user);
    const activeLedger = ledger.resolveLedger(config.ledgerId);
    audit.record({
      actor: req.user,
      action: 'enterprise.controls_update',
      targetType: 'system',
      targetId: activeLedger.id,
      targetLabel: activeLedger.name,
      details: config,
    });
    res.json(config);
  });

  app.get('/api/approvals', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const ledgerId = getLedgerId(req);
    res.json({
      approvals: enterprise.listApprovalRequests(ledgerId, { status: req.query.status || null }),
    });
  });

  app.post('/api/approvals', requireAuth, requirePermission('journal.create'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const request = enterprise.submitApprovalRequest(req.body ?? {}, ledgerId, req.user);
    res.status(201).json({
      request,
      approvals: enterprise.listApprovalRequests(request.ledgerId),
    });
  });

  app.post('/api/approvals/:id/approve', requireAuth, (req, res) => {
    const ledgerId = getLedgerId(req);
    const result = enterprise.approveRequest(req.params.id, ledgerId, req.user);
    const activeLedger = ledger.resolveLedger(result.request.ledgerId);
    audit.record({
      actor: req.user,
      action: 'approval.approve',
      targetType: 'system',
      targetId: activeLedger.id,
      targetLabel: `${activeLedger.name} · Approval #${result.request.id}`,
      details: {
        requestId: result.request.id,
        entityType: result.request.entityType,
        entityId: result.request.entityId,
        createdByUsername: result.request.createdByUsername,
      },
    });
    res.json({
      ...result,
      approvals: enterprise.listApprovalRequests(activeLedger.id),
      state: buildStatePayload(activeLedger.id, req.user),
    });
  });

  app.post('/api/approvals/:id/reject', requireAuth, (req, res) => {
    const ledgerId = getLedgerId(req);
    const result = enterprise.rejectRequest(req.params.id, req.body ?? {}, ledgerId, req.user);
    const activeLedger = ledger.resolveLedger(result.request.ledgerId);
    audit.record({
      actor: req.user,
      action: 'approval.reject',
      targetType: 'system',
      targetId: activeLedger.id,
      targetLabel: `${activeLedger.name} · Approval #${result.request.id}`,
      details: {
        requestId: result.request.id,
        reason: result.request.rejectionReason,
      },
    });
    res.json({
      ...result,
      approvals: enterprise.listApprovalRequests(activeLedger.id),
    });
  });

  app.get('/api/inventory/items', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const ledgerId = getLedgerId(req);
    res.json({ items: enterprise.listInventoryItems(ledgerId) });
  });

  app.post('/api/inventory/items', requireAuth, requirePermission('journal.create'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const item = enterprise.createInventoryItem(req.body ?? {}, ledgerId, req.user);
    res.status(201).json({
      item,
      items: enterprise.listInventoryItems(item.ledgerId),
    });
  });

  app.post(
    '/api/inventory/items/:id/purchase',
    requireAuth,
    requirePermission('journal.create'),
    (req, res) => {
      const ledgerId = getLedgerId(req);
      const result = enterprise.recordInventoryPurchase(
        req.params.id,
        req.body ?? {},
        ledgerId,
        req.user
      );
      const activeLedger = ledger.resolveLedger(result.item.ledgerId);
      res.status(201).json({
        ...result,
        items: enterprise.listInventoryItems(activeLedger.id),
        state: buildStatePayload(activeLedger.id, req.user),
      });
    }
  );

  app.post(
    '/api/inventory/items/:id/sale',
    requireAuth,
    requirePermission('journal.create'),
    (req, res) => {
      const ledgerId = getLedgerId(req);
      const result = enterprise.recordInventorySale(
        req.params.id,
        req.body ?? {},
        ledgerId,
        req.user
      );
      const activeLedger = ledger.resolveLedger(result.item.ledgerId);
      res.status(201).json({
        ...result,
        items: enterprise.listInventoryItems(activeLedger.id),
        state: buildStatePayload(activeLedger.id, req.user),
      });
    }
  );

  app.post(
    '/api/inventory/items/:id/count',
    requireAuth,
    requirePermission('journal.create'),
    (req, res) => {
      const ledgerId = getLedgerId(req);
      const result = enterprise.recordPhysicalCount(
        req.params.id,
        req.body ?? {},
        ledgerId,
        req.user
      );
      const activeLedger = ledger.resolveLedger(result.item.ledgerId);
      res.status(result.journalEntry ? 201 : 200).json({
        ...result,
        items: enterprise.listInventoryItems(activeLedger.id),
        state: buildStatePayload(activeLedger.id, req.user),
      });
    }
  );

  app.get('/api/payroll/runs', requireAuth, requirePermission('payroll.manage'), (req, res) => {
    const ledgerId = getLedgerId(req);
    res.json({ runs: enterprise.listPayrollRuns(ledgerId, req.user) });
  });

  app.post('/api/payroll/runs', requireAuth, requirePermission('payroll.manage'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const { run, journalEntry } = enterprise.createPayrollRun(req.body ?? {}, ledgerId, req.user);
    const activeLedger = ledger.resolveLedger(run.ledgerId);
    audit.record({
      actor: req.user,
      action: 'payroll.run_post',
      targetType: 'system',
      targetId: activeLedger.id,
      targetLabel: `${activeLedger.name} · ${run.payDate}`,
      details: {
        runId: run.id,
        employees: run.lines.length,
        totalGrossCents: run.totalGrossCents,
        totalNetPayCents: run.totalNetPayCents,
        journalEntryId: journalEntry.id,
      },
    });
    res.status(201).json({
      run,
      journalEntry,
      runs: enterprise.listPayrollRuns(activeLedger.id, req.user),
      state: buildStatePayload(activeLedger.id, req.user),
    });
  });

  /* ---------------- International Tax & GST/VAT/BAS Routes ---------------- */

  app.get('/api/tax/config', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const active = ledger.resolveLedger(ledgerId);
    res.json({ taxConfig: tax.getTaxConfig(active.id) });
  });

  app.post('/api/tax/preset', requireAuth, requirePermission('accounts.manage'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const active = ledger.resolveLedger(ledgerId);
    const taxConfig = tax.applyJurisdictionPreset(active.id, req.body ?? {});
    audit.record({
      actor: req.user,
      action: 'tax.preset_apply',
      targetType: 'system',
      targetId: active.id,
      targetLabel: `${active.name} · ${taxConfig.settings.jurisdiction} (${taxConfig.settings.taxLabel})`,
      details: {
        jurisdiction: taxConfig.settings.jurisdiction,
        isTaxRegistered: taxConfig.settings.isTaxRegistered,
        reportingFrequency: taxConfig.settings.reportingFrequency,
      },
    });
    res.json({
      taxConfig,
      state: buildStatePayload(active.id, req.user),
    });
  });

  app.patch('/api/tax/settings', requireAuth, requirePermission('accounts.manage'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const active = ledger.resolveLedger(ledgerId);
    const taxConfig = tax.updateTaxSettings(active.id, req.body ?? {});
    audit.record({
      actor: req.user,
      action: 'tax.settings_update',
      targetType: 'system',
      targetId: active.id,
      targetLabel: `${active.name} · ${taxConfig.settings.taxLabel}`,
      details: {
        isTaxRegistered: taxConfig.settings.isTaxRegistered,
        jurisdiction: taxConfig.settings.jurisdiction,
        reportingBasis: taxConfig.settings.reportingBasis,
        reportingFrequency: taxConfig.settings.reportingFrequency,
        defaultPriceMode: taxConfig.settings.defaultPriceMode,
      },
    });
    res.json({
      taxConfig,
      state: buildStatePayload(active.id, req.user),
    });
  });

  app.post('/api/tax/codes', requireAuth, requirePermission('accounts.manage'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const active = ledger.resolveLedger(ledgerId);
    const taxConfig = tax.createTaxCode(active.id, req.body ?? {});
    const createdCode = taxConfig.codes.find(
      (c) => c.code === String(req.body?.code || '').trim().toUpperCase()
    );
    audit.record({
      actor: req.user,
      action: 'tax.code_create',
      targetType: 'system',
      targetId: active.id,
      targetLabel: `${active.name} · ${createdCode?.code || req.body?.code || 'TAX'}`,
      details: { code: createdCode?.code, rateBps: createdCode?.rateBps, appliesTo: createdCode?.appliesTo },
    });
    res.status(201).json({
      taxCode: createdCode || null,
      taxConfig,
      state: buildStatePayload(active.id, req.user),
    });
  });

  app.patch('/api/tax/codes/:id', requireAuth, requirePermission('accounts.manage'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const active = ledger.resolveLedger(ledgerId);
    const taxConfig = tax.updateTaxCode(active.id, req.params.id, req.body ?? {});
    const updatedCode = taxConfig.codes.find((c) => Number(c.id) === Number(req.params.id));
    audit.record({
      actor: req.user,
      action: 'tax.code_update',
      targetType: 'system',
      targetId: active.id,
      targetLabel: `${active.name} · ${updatedCode?.code || req.params.id}`,
      details: { codeId: Number(req.params.id), rateBps: updatedCode?.rateBps, isActive: updatedCode?.isActive },
    });
    res.json({
      taxCode: updatedCode || null,
      taxConfig,
      state: buildStatePayload(active.id, req.user),
    });
  });

  app.post('/api/tax/transactions', requireAuth, requirePermission('journal.create'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const active = ledger.resolveLedger(ledgerId);
    const result = tax.createTaxedTransaction(active.id, req.body ?? {}, req.user);
    audit.record({
      actor: req.user,
      action: 'tax.transaction_post',
      targetType: 'journal_entry',
      targetId: result.entry.id,
      targetLabel: result.entry.description,
      details: {
        taxCode: result.taxCode.code,
        netCents: result.breakdown.netCents,
        taxCents: result.breakdown.taxCents,
        grossCents: result.breakdown.grossCents,
      },
    });
    res.status(201).json({
      entry: result.entry,
      breakdown: result.breakdown,
      taxCode: result.taxCode,
      ...buildStatePayload(active.id, req.user),
    });
  });

  app.get('/api/reports/tax-return', requireAuth, requirePermission('ledger.view'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const active = ledger.resolveLedger(ledgerId);
    const report = tax.generateTaxReturnReport(active.id, {
      startDate: typeof req.query.startDate === 'string' ? req.query.startDate : undefined,
      endDate: typeof req.query.endDate === 'string' ? req.query.endDate : undefined,
    });
    res.json({ report });
  });

  app.post('/api/tax/settle', requireAuth, requirePermission('journal.create'), (req, res) => {
    const ledgerId = getLedgerId(req);
    const active = ledger.resolveLedger(ledgerId);
    const { entry, report } = tax.postTaxSettlement(active.id, req.body ?? {}, req.user);
    audit.record({
      actor: req.user,
      action: 'tax.settlement_post',
      targetType: 'journal_entry',
      targetId: entry.id,
      targetLabel: entry.description,
      details: {
        startDate: report.period.startDate,
        endDate: report.period.endDate,
        netTaxPayableCents: report.summary.netTaxPayableCents,
      },
    });
    res.status(201).json({
      entry,
      report,
      ...buildStatePayload(active.id, req.user),
    });
  });

  /* ---------------- Interactive Tutorial Routes (Mazo Resells Year 1) ---------------- */

  app.get('/api/tutorial/mazo/state', requireAuth, (req, res) => {
    res.json({ tutorial: tutorial.getTutorialState(req.user) });
  });

  app.post('/api/tutorial/mazo/start', requireAuth, (req, res) => {
    const tutState = tutorial.startOrResume(req.user);
    const refreshedUser = auth.getSessionUser(getSessionToken(req)) || req.user;
    res.json({
      tutorial: tutState,
      state: buildStatePayload(tutState.ledgerId, refreshedUser),
    });
  });

  app.post('/api/tutorial/mazo/setup-step', requireAuth, (req, res) => {
    const result = tutorial.completeSetupStep(req.user, req.body ?? {});
    const refreshedUser = auth.getSessionUser(getSessionToken(req)) || req.user;
    if (!req.body?.verifyOnly && !req.body?.skip && result.stepId !== '0.1') {
      const actionMap = {
        '0.2': 'system.regional_update',
        '0.3': 'tutorial.setup_verify',
        '0.4': 'user.create',
        '0.5': 'accounts.provision',
      };
      audit.record({
        actor: req.user,
        action: actionMap[result.stepId] || 'tutorial.setup_step',
        targetType: 'system',
        targetId: result.tutorial.ledgerId,
        targetLabel: `Tutorial Setup ${result.stepId}`,
        details: { stepId: result.stepId, message: result.message },
      });
    }
    res.json({
      ...result,
      state: result.tutorial.ledgerId
        ? buildStatePayload(result.tutorial.ledgerId, refreshedUser)
        : null,
    });
  });

  app.post('/api/tutorial/mazo/post-step', requireAuth, (req, res) => {
    const result = tutorial.postStep(req.user, req.body ?? {});
    const refreshedUser = auth.getSessionUser(getSessionToken(req)) || req.user;
    audit.record({
      actor: req.user,
      action: result.isYearEndClose ? 'period.close_year' : 'journal.create',
      targetType: 'journal_entry',
      targetId: result.entry?.id ?? result.tutorial.ledgerId,
      targetLabel: `Step ${result.stepId}: ${result.entry?.description || result.title || 'Tutorial Entry'}`,
      details: {
        stepId: result.stepId,
        mode: req.body?.mode || 'auto',
        entryId: result.entry?.id ?? null,
      },
    });
    res.json({
      ...result,
      state: buildStatePayload(result.tutorial.ledgerId, refreshedUser),
    });
  });

  app.post('/api/tutorial/mazo/quiz', requireAuth, (req, res) => {
    const result = tutorial.submitQuiz(req.user, req.body ?? {});
    res.json(result);
  });

  app.post('/api/tutorial/mazo/replay-month', requireAuth, (req, res) => {
    const tutState = tutorial.replayFromMonth(req.user, req.body?.month);
    const refreshedUser = auth.getSessionUser(getSessionToken(req)) || req.user;
    audit.record({
      actor: req.user,
      action: 'tutorial.replay_month',
      targetType: 'system',
      targetId: tutState.ledgerId,
      targetLabel: `Replay Tutorial from Month ${req.body?.month}`,
      details: { month: Number(req.body?.month || 1) },
    });
    res.json({
      tutorial: tutState,
      state: buildStatePayload(tutState.ledgerId, refreshedUser),
    });
  });

  app.post('/api/tutorial/mazo/reset', requireAuth, (req, res) => {
    const tutState = tutorial.resetTutorial(req.user);
    const refreshedUser = auth.getSessionUser(getSessionToken(req)) || req.user;
    audit.record({
      actor: req.user,
      action: 'tutorial.reset',
      targetType: 'system',
      targetId: tutState.ledgerId,
      targetLabel: 'Reset Mazo Resells Tutorial',
      details: {},
    });
    res.json({
      tutorial: tutState,
      state: buildStatePayload(tutState.ledgerId, refreshedUser),
    });
  });

  // Error handler for LedgerError, malformed JSON, and unexpected errors
  app.use((err, _req, res, _next) => {
    if (err instanceof LedgerError) {
      const payload = { error: err.message };
      if (Array.isArray(err.validationErrors)) {
        payload.validationErrors = err.validationErrors;
      }
      res.status(err.status).json(payload);
      return;
    }
    if (err?.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'Invalid JSON request body.' });
      return;
    }
    if (err?.type === 'entity.too.large') {
      res.status(413).json({ error: 'Uploaded file exceeds the 10 MB size limit.' });
      return;
    }
    if (Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 && err.message) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    console.error(err);
    res.status(500).json({ error: 'Internal server error.' });
  });

  return app;
}
