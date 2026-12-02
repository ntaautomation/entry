import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  createDatabase,
  formatLocalTimestampWithOffset,
  OPENING_EQUITY_CODE,
} from '../src/db.js';
import { createLedger, LedgerError, parseAmountToCents, validateDate } from '../src/ledger.js';
import { createAuth, hashPassword, verifyPassword } from '../src/auth.js';
import { createAuditLog } from '../src/audit.js';
import { createApp } from '../src/app.js';
import { createReports } from '../src/reports.js';
import { createReconciliation, parseBankStatement } from '../src/reconciliation.js';
import { createBudgets } from '../src/budgets.js';
import { createRecurring } from '../src/recurring.js';
import { createPeriods } from '../src/periods.js';
import { createAssets } from '../src/assets.js';
import { createPayables } from '../src/payables.js';
import { createReceivables } from '../src/receivables.js';
import { createEnterprise, detectSodWarnings } from '../src/enterprise.js';
import { calculateTaxBreakdown, createTaxEngine } from '../src/tax.js';
import { createTutorial } from '../src/tutorial.js';
import { MAZO_ACCOUNTS, MAZO_QUIZZES, MAZO_STEPS } from '../src/tutorial-mazo.js';
import { createCatalog } from '../src/catalog.js';
import { openOrMigrateCatalog } from '../src/migrate-to-catalog.js';
import { extractTextFromReceiptBuffer, reconstructVisualRows } from '../src/ocr.js';
import { parseReceiptOcr } from '../src/receipt-parser.js';
import {
  formatDateInZone,
  localDateToUtcIso,
  utcIsoToLocalDateInput,
} from '../public/time.js';

function extractCookieHeader(res) {
  const setCookie = res.headers.get('set-cookie');
  assert.ok(setCookie, 'Expected Set-Cookie header');
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);
  return setCookie.split(';')[0];
}

test('parseAmountToCents handles currency strings accurately without float drift', () => {
  assert.equal(parseAmountToCents(''), 0);
  assert.equal(parseAmountToCents('0'), 0);
  assert.equal(parseAmountToCents('19.99'), 1999);
  assert.equal(parseAmountToCents('$1,250.50'), 125050);
  assert.equal(parseAmountToCents('-42.05'), -4205);
  assert.equal(parseAmountToCents('.5'), 50);
  assert.throws(() => parseAmountToCents('1.005'), LedgerError);
  assert.throws(() => parseAmountToCents('abc'), LedgerError);
});

test('opening balances auto-offset to Opening Balance Equity and keep books balanced', () => {
  const db = createDatabase(':memory:');
  const ledger = createLedger(db);

  const accounts = ledger.listAccounts();
  const checking = accounts.find((a) => a.code === '1100');
  const creditCard = accounts.find((a) => a.code === '2000');

  // Checking $5,000.00 (asset -> DR 500000), Credit Card $1,200.00 (liability -> CR 120000)
  // Expected auto-offset: Opening Balance Equity CR 380000 ($3,800.00)
  const result = ledger.saveOpeningBalances({
    entryDate: '2026-01-01',
    description: 'Initial balances',
    balances: [
      { accountId: checking.id, amount: '5000.00' },
      { accountId: creditCard.id, amount: '1200.00' },
    ],
  });

  assert.equal(result.entry.entryDate, '2026-01-01T00:00:00.000Z');
  assert.equal(result.entry.lines.length, 3);

  const offsetLine = result.entry.lines.find((l) => l.accountCode === OPENING_EQUITY_CODE);
  assert.ok(offsetLine);
  assert.equal(offsetLine.debitCents, 0);
  assert.equal(offsetLine.creditCents, 380000);

  const summary = ledger.getSummary();
  assert.equal(summary.totals.isTrialBalanceBalanced, true);
  assert.equal(summary.totals.isAccountingEquationBalanced, true);
  assert.equal(summary.totals.totalDebitCents, 500000);
  assert.equal(summary.totals.totalCreditCents, 500000);
  assert.equal(summary.totals.assetsCents, 500000);
  assert.equal(summary.totals.liabilitiesCents, 120000);
  assert.equal(summary.totals.equityCents, 380000);

  db.close();
});

test('re-saving opening balances replaces previous opening entry cleanly and handles negative balances', () => {
  const db = createDatabase(':memory:');
  const ledger = createLedger(db);

  const checking = ledger.listAccounts().find((a) => a.code === '1100');
  const creditCard = ledger.listAccounts().find((a) => a.code === '2000');

  ledger.saveOpeningBalances({
    entryDate: '2026-01-01',
    balances: [{ accountId: checking.id, amount: '1000' }],
  });

  // Now revise: overdrawn checking (-$250) and credit card balance ($500) -> net deficit $750
  // Opening Balance Equity must be debited $750 to balance!
  ledger.saveOpeningBalances({
    entryDate: '2026-01-02',
    balances: [
      { accountId: checking.id, amount: '-250.00' },
      { accountId: creditCard.id, amount: '500.00' },
    ],
  });

  const entries = ledger.listJournalEntries();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].entryDate, '2026-01-02T00:00:00.000Z');
  assert.equal(entries[0].totalDebitCents, 75000);
  assert.equal(entries[0].totalCreditCents, 75000);

  const summary = ledger.getSummary();
  assert.equal(summary.totals.assetsCents, -25000);
  assert.equal(summary.totals.liabilitiesCents, 50000);
  assert.equal(summary.totals.equityCents, -75000);
  assert.equal(summary.totals.isAccountingEquationBalanced, true);

  // Clearing all balances removes the opening entry
  ledger.saveOpeningBalances({ entryDate: '2026-01-02', balances: [] });
  assert.equal(ledger.listJournalEntries().length, 0);

  db.close();
});

test('accounts can be created and deleted only when unused and non-system', () => {
  const db = createDatabase(':memory:');
  const ledger = createLedger(db);

  const petty = ledger.createAccount({ code: '1050', name: 'Petty Cash', type: 'asset' });
  assert.equal(petty.code, '1050');
  assert.equal(petty.normalSide, 'debit');

  // Duplicate code rejected
  assert.throws(
    () => ledger.createAccount({ code: '1050', name: 'Duplicate', type: 'asset' }),
    (err) => err instanceof LedgerError && err.status === 409
  );

  // System account cannot be deleted
  const openingEquity = ledger.listAccounts().find((a) => a.code === OPENING_EQUITY_CODE);
  assert.throws(
    () => ledger.deleteAccount(openingEquity.id),
    (err) => err instanceof LedgerError && err.status === 400
  );

  // Used account cannot be deleted
  ledger.saveOpeningBalances({
    entryDate: '2026-01-01',
    balances: [{ accountId: petty.id, amount: '100' }],
  });
  assert.throws(
    () => ledger.deleteAccount(petty.id),
    (err) => err instanceof LedgerError && err.status === 409
  );

  // Clear opening balance, then deletion succeeds
  ledger.saveOpeningBalances({ entryDate: '2026-01-01', balances: [] });
  const deleted = ledger.deleteAccount(petty.id);
  assert.equal(deleted.deletedId, petty.id);

  db.close();
});

test('Express API serves state, accounts, and opening balances end-to-end', async () => {
  const db = createDatabase(':memory:');
  const app = createApp(db);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /Opening Balances/);

    // Unauthenticated API access and public self-registration are blocked
    const unauthRes = await fetch(`${base}/api/state`);
    assert.equal(unauthRes.status, 401);
    const noSelfRegRes = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'hacker', password: 'password123' }),
    });
    assert.equal(noSelfRegRes.status, 404);

    // Log in as default admin and capture HttpOnly session cookie
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin' }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = extractCookieHeader(loginRes);
    const authHeaders = { 'Content-Type': 'application/json', Cookie: cookie };

    const createRes = await fetch(`${base}/api/accounts`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ code: '1300', name: 'Investment Account', type: 'asset' }),
    });
    assert.equal(createRes.status, 201);
    const { account } = await createRes.json();

    const saveRes = await fetch(`${base}/api/opening-balances`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        entryDate: '2026-11-29',
        description: 'Opening Balances',
        balances: [{ accountId: account.id, amount: '2500.75' }],
      }),
    });
    assert.equal(saveRes.status, 200);
    const updated = await saveRes.json();
    assert.equal(updated.totals.assetsCents, 250075);
    assert.equal(updated.totals.equityCents, 250075);
    assert.equal(updated.totals.isTrialBalanceBalanced, true);
    assert.equal(updated.journalEntries.length, 1);

    // Post an income entry via API
    const allAccounts = updated.accounts;
    const checking = allAccounts.find((a) => a.code === '1100');
    const income = allAccounts.find((a) => a.code === '4000');
    const expense = allAccounts.find((a) => a.code === '5000');

    const incRes = await fetch(`${base}/api/journal-entries`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        entryDate: '2026-11-29',
        description: 'Client Invoice #101',
        lines: [
          { accountId: checking.id, debitCents: 100000, creditCents: 0 },
          { accountId: income.id, debitCents: 0, creditCents: 100000 },
        ],
      }),
    });
    assert.equal(incRes.status, 201);
    const afterIncome = await incRes.json();
    assert.equal(afterIncome.totals.netIncomeCents, 100000);
    assert.equal(afterIncome.totals.isAccountingEquationBalanced, true);

    // Post an expense entry via API
    const expRes = await fetch(`${base}/api/journal-entries`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        entryDate: '2026-11-29',
        description: 'Office Supplies',
        lines: [
          { accountId: expense.id, debitCents: 15025, creditCents: 0 },
          { accountId: checking.id, debitCents: 0, creditCents: 15025 },
        ],
      }),
    });
    assert.equal(expRes.status, 201);
    const afterExpense = await expRes.json();
    assert.equal(afterExpense.totals.incomeCents, 100000);
    assert.equal(afterExpense.totals.expensesCents, 15025);
    assert.equal(afterExpense.totals.netIncomeCents, 84975);
    assert.equal(afterExpense.totals.isAccountingEquationBalanced, true);

    // Hard-delete is rejected (posted entries are immutable)
    const delRes = await fetch(`${base}/api/journal-entries/${afterExpense.entry.id}`, {
      method: 'DELETE',
      headers: { Cookie: cookie },
    });
    assert.equal(delRes.status, 405);

    // Void the expense entry via API -> posts an equal & opposite reversing entry
    const voidRes = await fetch(`${base}/api/journal-entries/${afterExpense.entry.id}/void`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ reason: 'Entered by mistake' }),
    });
    assert.equal(voidRes.status, 201);
    const afterVoid = await voidRes.json();
    assert.equal(afterVoid.totals.expensesCents, 0);
    assert.equal(afterVoid.totals.netIncomeCents, 100000);
    assert.equal(afterVoid.totals.isTrialBalanceBalanced, true);
    assert.equal(afterVoid.originalEntry.isVoided, true);
    assert.equal(afterVoid.originalEntry.voidedByEntryId, afterVoid.reversalEntry.id);
    assert.equal(afterVoid.reversalEntry.entryType, 'reversal');
    assert.equal(afterVoid.reversalEntry.reversesEntryId, afterVoid.originalEntry.id);
    assert.equal(afterVoid.reversalEntry.voidReason, 'Entered by mistake');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});

test('createJournalEntry enforces balance, multi-line splits, and voidJournalEntry posts immutable reversing entries', () => {
  const db = createDatabase(':memory:');
  const auth = createAuth(db);
  const ledger = createLedger(db);

  const admin = auth.listUsers()[0];
  auth.updateUserRegionalSettings(admin.id, {
    useSystemRegional: false,
    country: 'AU',
    timezone: 'Australia/Sydney',
  });
  const sydneyAdmin = auth.listUsers()[0];

  const checking = ledger.listAccounts().find((a) => a.code === '1100');
  const cash = ledger.listAccounts().find((a) => a.code === '1000');
  const expense = ledger.listAccounts().find((a) => a.code === '5000');

  // Unbalanced entry rejected
  assert.throws(
    () =>
      ledger.createJournalEntry({
        entryDate: '2026-11-29',
        description: 'Bad entry',
        lines: [
          { accountId: expense.id, debit: '100.00', credit: '' },
          { accountId: checking.id, debit: '', credit: '90.00' },
        ],
      }),
    (err) => err instanceof LedgerError && err.status === 400
  );

  // Split 3-line transaction succeeds (paid $100 expense with $60 checking + $40 cash)
  const split = ledger.createJournalEntry(
    {
      entryDate: '2026-11-29',
      description: 'Split payment',
      lines: [
        { accountId: expense.id, debit: '100.00', memo: 'Hardware' },
        { accountId: checking.id, credit: '60.00' },
        { accountId: cash.id, credit: '40.00' },
      ],
    },
    undefined,
    sydneyAdmin
  );
  assert.equal(split.lines.length, 3);
  assert.equal(split.totalDebitCents, 10000);
  assert.equal(split.totalCreditCents, 10000);
  assert.equal(split.isVoided, false);

  // Voiding the split entry creates a balanced 3-line reversing entry and nets all accounts back to 0
  const { originalEntry, reversalEntry } = ledger.voidJournalEntry(
    split.id,
    { reason: 'Duplicate payment', reversalDate: '2026-11-30' },
    undefined,
    sydneyAdmin
  );
  assert.equal(originalEntry.isVoided, true);
  assert.equal(originalEntry.voidedByEntryId, reversalEntry.id);
  assert.equal(originalEntry.voidReason, 'Duplicate payment');

  assert.equal(reversalEntry.entryType, 'reversal');
  assert.equal(reversalEntry.reversesEntryId, originalEntry.id);
  assert.equal(reversalEntry.voidReason, 'Duplicate payment');
  assert.equal(reversalEntry.description, 'Void: Split payment');
  assert.equal(reversalEntry.lines.length, 3);
  assert.equal(reversalEntry.totalDebitCents, 10000);
  assert.equal(reversalEntry.totalCreditCents, 10000);
  assert.equal(reversalEntry.createdByTimezone, 'Australia/Sydney');
  assert.match(reversalEntry.createdAt, /Z$/);

  // Net balances return to zero while both immutable entries remain in the journal
  const summaryAfterVoid = ledger.getSummary();
  assert.equal(summaryAfterVoid.totals.expensesCents, 0);
  assert.equal(summaryAfterVoid.totals.assetsCents, 0);
  assert.equal(summaryAfterVoid.totals.isTrialBalanceBalanced, true);
  assert.equal(summaryAfterVoid.totals.isAccountingEquationBalanced, true);
  assert.equal(ledger.listJournalEntries().length, 2);

  // Double-voiding rejected (409)
  assert.throws(
    () => ledger.voidJournalEntry(split.id, {}, undefined, sydneyAdmin),
    (err) => err instanceof LedgerError && err.status === 409
  );

  // Voiding a reversing entry rejected (400)
  assert.throws(
    () => ledger.voidJournalEntry(reversalEntry.id, {}, undefined, sydneyAdmin),
    (err) => err instanceof LedgerError && err.status === 400
  );

  // Opening entry cannot be voided via voidJournalEntry (400)
  const opening = ledger.saveOpeningBalances({
    entryDate: '2026-01-01',
    balances: [{ accountId: checking.id, amount: '500' }],
  });
  assert.throws(
    () => ledger.voidJournalEntry(opening.entry.id),
    (err) => err instanceof LedgerError && err.status === 400
  );

  // Deleting a secondary system containing a voided+reversing pair cascades cleanly
  const tempSys = ledger.createLedgerSystem({ name: 'Temp Reversal Sys' }, sydneyAdmin);
  const tempCheck = ledger.listAccounts(tempSys.id).find((a) => a.code === '1100');
  const tempExp = ledger.listAccounts(tempSys.id).find((a) => a.code === '5000');
  const tempEntry = ledger.createJournalEntry(
    {
      entryDate: '2026-11-29',
      description: 'Test temp',
      lines: [
        { accountId: tempExp.id, debit: '25.00' },
        { accountId: tempCheck.id, credit: '25.00' },
      ],
    },
    tempSys.id,
    sydneyAdmin
  );
  ledger.voidJournalEntry(tempEntry.id, { reason: 'Cleanup' }, tempSys.id, sydneyAdmin);
  assert.equal(ledger.deleteLedgerSystem(tempSys.id).deletedId, tempSys.id);

  db.close();
});

test('multiple bookkeeping systems stay isolated and can be created and deleted', () => {
  const db = createDatabase(':memory:');
  const ledger = createLedger(db);

  const [defaultSystem] = ledger.listLedgers();
  assert.equal(defaultSystem.name, 'Default');

  // Cannot delete the only remaining system
  assert.throws(
    () => ledger.deleteLedgerSystem(defaultSystem.id),
    (err) => err instanceof LedgerError && err.status === 400
  );

  // Create a second system seeded with starter accounts
  const business = ledger.createLedgerSystem({ name: 'Business 2026' });
  assert.equal(business.name, 'Business 2026');

  // Duplicate name (case-insensitive) rejected
  assert.throws(
    () => ledger.createLedgerSystem({ name: 'business 2026' }),
    (err) => err instanceof LedgerError && err.status === 409
  );

  const defaultChecking = ledger.listAccounts(defaultSystem.id).find((a) => a.code === '1100');
  const businessChecking = ledger.listAccounts(business.id).find((a) => a.code === '1100');
  assert.notEqual(defaultChecking.id, businessChecking.id);

  // Save opening balance only in Business 2026
  ledger.saveOpeningBalances(
    { entryDate: '2026-01-01', balances: [{ accountId: businessChecking.id, amount: '7500.00' }] },
    business.id
  );

  // Default system remains completely untouched
  assert.equal(ledger.getSummary(defaultSystem.id).totals.assetsCents, 0);
  assert.equal(ledger.getSummary(business.id).totals.assetsCents, 750000);

  // Cross-system account posting is blocked
  const defaultExpense = ledger.listAccounts(defaultSystem.id).find((a) => a.code === '5000');
  assert.throws(
    () =>
      ledger.createJournalEntry(
        {
          entryDate: '2026-01-02',
          description: 'Cross-system leak attempt',
          lines: [
            { accountId: defaultExpense.id, debitCents: 1000, creditCents: 0 },
            { accountId: businessChecking.id, debitCents: 0, creditCents: 1000 },
          ],
        },
        business.id
      ),
    (err) => err instanceof LedgerError && err.status === 400
  );

  // Deleting Business 2026 cleans up its entries and accounts without affecting Default
  ledger.deleteLedgerSystem(business.id);
  assert.equal(ledger.listLedgers().length, 1);
  assert.equal(ledger.listLedgers()[0].id, defaultSystem.id);

  db.close();
});

test('createDatabase cleanly migrates an existing v1 single-ledger database without data loss', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'entry-migrate-'));
  const dbFile = path.join(tmpDir, 'legacy.db');

  // Create a legacy v1 database (without ledgers table or ledger_id columns)
  const legacyDb = new DatabaseSync(dbFile);
  legacyDb.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('asset', 'liability', 'equity', 'income', 'expense')),
      is_system INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE journal_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_date TEXT NOT NULL,
      description TEXT NOT NULL,
      entry_type TEXT NOT NULL DEFAULT 'standard' CHECK (entry_type IN ('opening', 'standard')),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE journal_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_id INTEGER NOT NULL REFERENCES journal_entries(id) ON DELETE CASCADE,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
      debit_cents INTEGER NOT NULL DEFAULT 0,
      credit_cents INTEGER NOT NULL DEFAULT 0,
      memo TEXT NOT NULL DEFAULT ''
    );
    INSERT INTO accounts (id, code, name, type, is_system) VALUES
      (1, '1100', 'Checking Account', 'asset', 0),
      (2, '3900', 'Opening Balance Equity', 'equity', 1);
    INSERT INTO journal_entries (id, entry_date, description, entry_type) VALUES
      (1, '2026-01-01', 'Opening Balances', 'opening');
    INSERT INTO journal_lines (entry_id, account_id, debit_cents, credit_cents, memo) VALUES
      (1, 1, 123456, 0, 'Opening balance'),
      (1, 2, 0, 123456, 'Auto-offset');
  `);
  legacyDb.close();

  // Open via createDatabase -> triggers migration
  const migratedDb = createDatabase(dbFile);
  try {
    const fkIssues = migratedDb.prepare('PRAGMA foreign_key_check').all();
    assert.equal(fkIssues.length, 0);

    const ledger = createLedger(migratedDb);
    const systems = ledger.listLedgers();
    assert.equal(systems.length, 1);
    assert.equal(ledger.getSummary(systems[0].id).totals.assetsCents, 123456);

    // Can immediately create a brand-new system with the same account codes (1100, 3900)
    const second = ledger.createLedgerSystem({ name: 'Personal' });
    assert.equal(ledger.getSummary(second.id).totals.assetsCents, 0);
    assert.equal(ledger.listAccounts(second.id).length, 10);
  } finally {
    migratedDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Express API supports creating, querying, and deleting bookkeeping systems', async () => {
  const db = createDatabase(':memory:');
  const app = createApp(db);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin' }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = extractCookieHeader(loginRes);
    const authHeaders = { 'Content-Type': 'application/json', Cookie: cookie };

    const createRes = await fetch(`${base}/api/ledgers`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name: 'Side Hustle' }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.activeLedger.name, 'Side Hustle');
    assert.equal(created.ledgers.length, 2);
    assert.equal(created.accounts.length, 9);

    const checking = created.accounts.find((a) => a.code === '1100');
    const saveRes = await fetch(
      `${base}/api/opening-balances?ledgerId=${created.activeLedger.id}`,
      {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({
          entryDate: '2026-11-29',
          balances: [{ accountId: checking.id, amount: '400.00' }],
        }),
      }
    );
    assert.equal(saveRes.status, 200);
    const afterSave = await saveRes.json();
    assert.equal(afterSave.totals.assetsCents, 40000);

    // Default system still has $0.00
    const defaultState = await (
      await fetch(`${base}/api/state`, { headers: { Cookie: cookie } })
    ).json();
    assert.equal(defaultState.totals.assetsCents, 0);

    // Delete Side Hustle
    const delRes = await fetch(`${base}/api/ledgers/${created.activeLedger.id}`, {
      method: 'DELETE',
      headers: { Cookie: cookie },
    });
    assert.equal(delRes.status, 200);
    const afterDel = await delRes.json();
    assert.equal(afterDel.ledgers.length, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});

test('auth hashes passwords with scrypt, supports login/logout, and shares books across users', async () => {
  const hashA = hashPassword('correct-horse-battery');
  const hashB = hashPassword('correct-horse-battery');
  assert.notEqual(hashA, hashB); // unique random salt per hash
  assert.equal(verifyPassword('correct-horse-battery', hashA), true);
  assert.equal(verifyPassword('wrong-password', hashA), false);

  const db = createDatabase(':memory:');
  const auth = createAuth(db);
  assert.equal(auth.hasUsers(), true); // seeded with default admin account

  // Default admin/admin account works out of the box and is flagged with hasDefaultPassword
  const defaultAdminLogin = auth.login({ username: 'admin', password: 'admin' });
  assert.equal(defaultAdminLogin.user.username, 'admin');
  assert.equal(defaultAdminLogin.user.role, 'admin');
  assert.equal(defaultAdminLogin.user.hasDefaultPassword, true);
  auth.logout(defaultAdminLogin.token);

  const reg = auth.register({
    username: 'chris@example.com',
    displayName: 'Chris',
    password: 'password123',
  });
  assert.equal(auth.hasUsers(), true);
  assert.equal(reg.user.role, 'bookkeeper');
  assert.equal(auth.getSessionUser(reg.token)?.username, 'chris@example.com');

  // Case-insensitive duplicate rejected
  assert.throws(
    () => auth.register({ username: 'CHRIS@example.com', password: 'password123' }),
    (err) => err instanceof LedgerError && err.status === 409
  );

  // Wrong password rejected with 401
  assert.throws(
    () => auth.login({ username: 'chris@example.com', password: 'nope' }),
    (err) => err instanceof LedgerError && err.status === 401
  );

  // Logout invalidates session
  auth.logout(reg.token);
  assert.equal(auth.getSessionUser(reg.token), null);

  // HTTP flow: user1 creates a system, user2 logs in and sees the same shared system
  const app = createApp(db);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin' }),
    });
    assert.equal(loginRes.status, 200);
    const user1Cookie = extractCookieHeader(loginRes);

    await fetch(`${base}/api/ledgers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: user1Cookie },
      body: JSON.stringify({ name: 'Shared Family Books' }),
    });

    // Admin creates a second user, who logs in and sees the same shared system
    const createUser2 = await fetch(`${base}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: user1Cookie },
      body: JSON.stringify({ username: 'partner', password: 'password456', role: 'user' }),
    });
    assert.equal(createUser2.status, 201);

    const user2Login = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'partner', password: 'password456' }),
    });
    assert.equal(user2Login.status, 200);
    const user2Cookie = extractCookieHeader(user2Login);

    const user2State = await (
      await fetch(`${base}/api/state`, { headers: { Cookie: user2Cookie } })
    ).json();
    assert.equal(user2State.ledgers.some((l) => l.name === 'Shared Family Books'), true);

    // Logout clears session
    const logoutRes = await fetch(`${base}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: user2Cookie },
    });
    assert.equal(logoutRes.status, 200);

    const postLogoutState = await fetch(`${base}/api/state`, {
      headers: { Cookie: user2Cookie },
    });
    assert.equal(postLogoutState.status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});

test('admin user management supports creating, modifying, disabling/enabling users, and enforces role guards', async () => {
  const db = createDatabase(':memory:');
  const app = createApp(db);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    // Default admin/admin account is seeded and has full admin access
    const adminLoginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin' }),
    });
    assert.equal(adminLoginRes.status, 200);
    const { user: adminUser } = await adminLoginRes.json();
    assert.equal(adminUser.username, 'admin');
    assert.equal(adminUser.role, 'admin');
    const adminCookie = extractCookieHeader(adminLoginRes);
    const adminHeaders = { 'Content-Type': 'application/json', Cookie: adminCookie };

    // Admin creates a standard user
    const createRes = await fetch(`${base}/api/users`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        username: 'bookkeeper',
        displayName: 'Alex',
        password: 'initialpassword',
        role: 'user',
      }),
    });
    assert.equal(createRes.status, 201);
    const { user: createdUser, users } = await createRes.json();
    assert.equal(createdUser.role, 'bookkeeper');
    assert.equal(createdUser.isDisabled, false);
    assert.equal(users.length, 2);

    // Standard user logs in and is blocked from admin /api/users endpoints (403)
    const userLoginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'bookkeeper', password: 'initialpassword' }),
    });
    assert.equal(userLoginRes.status, 200);
    const userCookie = extractCookieHeader(userLoginRes);

    const forbiddenRes = await fetch(`${base}/api/users`, {
      headers: { Cookie: userCookie },
    });
    assert.equal(forbiddenRes.status, 403);

    // Admin modifies user's displayName, username, and password
    const editRes = await fetch(`${base}/api/users/${createdUser.id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({
        username: 'alex@books.local',
        displayName: 'Alex Smith',
        password: 'updatedpassword',
      }),
    });
    assert.equal(editRes.status, 200);
    const { user: modifiedUser } = await editRes.json();
    assert.equal(modifiedUser.username, 'alex@books.local');
    assert.equal(modifiedUser.displayName, 'Alex Smith');

    // Admin disables user -> immediately revokes their active session and blocks login
    const disableRes = await fetch(`${base}/api/users/${createdUser.id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ isDisabled: true }),
    });
    assert.equal(disableRes.status, 200);
    const { user: disabledUser } = await disableRes.json();
    assert.equal(disabledUser.isDisabled, true);

    const revokedStateRes = await fetch(`${base}/api/state`, {
      headers: { Cookie: userCookie },
    });
    assert.equal(revokedStateRes.status, 401);

    const blockedLoginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alex@books.local', password: 'updatedpassword' }),
    });
    assert.equal(blockedLoginRes.status, 403);

    // Admin re-enables user -> login succeeds with updated password
    const enableRes = await fetch(`${base}/api/users/${createdUser.id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ isDisabled: false }),
    });
    assert.equal(enableRes.status, 200);

    const reloginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alex@books.local', password: 'updatedpassword' }),
    });
    assert.equal(reloginRes.status, 200);

    // Admin cannot disable self or demote the last active admin
    const selfDisableRes = await fetch(`${base}/api/users/${adminUser.id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ isDisabled: true }),
    });
    assert.equal(selfDisableRes.status, 400);

    const lastAdminDemoteRes = await fetch(`${base}/api/users/${adminUser.id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ role: 'user' }),
    });
    assert.equal(lastAdminDemoteRes.status, 400);

    // Audit trail recorded all admin changes in UTC without leaking passwords
    const auditRes = await fetch(`${base}/api/audit-logs`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(auditRes.status, 200);
    const { logs } = await auditRes.json();
    assert.ok(logs.length >= 4);
    assert.equal(logs.some((l) => l.action === 'user.create'), true);
    assert.equal(logs.some((l) => l.action === 'user.update' && l.details.passwordChanged === true), true);
    assert.equal(logs.some((l) => l.action === 'user.disable'), true);
    assert.equal(logs.some((l) => l.action === 'user.enable'), true);
    assert.equal(JSON.stringify(logs).includes('updatedpassword'), false);
    assert.match(logs[0].createdAt, /Z$/);

    // Non-admin blocked from viewing audit logs
    const userAuditRes = await fetch(`${base}/api/audit-logs`, {
      headers: { Cookie: extractCookieHeader(reloginRes) },
    });
    assert.equal(userAuditRes.status, 403);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});

test('dates are stored strictly in UTC and convert accurately per user timezone', () => {
  // Backend date normalization to UTC ISO-8601
  assert.equal(validateDate('2026-11-29'), '2026-11-29T00:00:00.000Z');
  assert.equal(validateDate('2026-11-29T00:00:00+11:00'), '2026-11-28T13:00:00.000Z');
  assert.throws(() => validateDate('not-a-date'), LedgerError);

  // Frontend local-zone <-> UTC round-trips
  const sydneyUtc = localDateToUtcIso('2026-11-29', 'Australia/Sydney');
  assert.equal(sydneyUtc, '2026-11-28T13:00:00.000Z');
  assert.equal(utcIsoToLocalDateInput(sydneyUtc, 'Australia/Sydney'), '2026-11-29');
  assert.equal(utcIsoToLocalDateInput(sydneyUtc, 'UTC'), '2026-11-28');

  const nyUtc = localDateToUtcIso('2026-11-29', 'America/New_York');
  assert.equal(nyUtc, '2026-11-29T05:00:00.000Z');
  assert.equal(utcIsoToLocalDateInput(nyUtc, 'America/New_York'), '2026-11-29');

  // User timezone validation & audit log recording in UTC
  const db = createDatabase(':memory:');
  const auth = createAuth(db);
  const audit = createAuditLog(db);

  const sydneyUser = auth.createUser({
    username: 'sydney_user',
    displayName: 'Sam',
    password: 'password123',
    role: 'user',
    timezone: 'Australia/Sydney',
  });
  assert.equal(sydneyUser.timezone, 'Australia/Sydney');
  assert.match(sydneyUser.createdAt, /Z$/);

  assert.throws(
    () =>
      auth.createUser({
        username: 'bad_tz',
        password: 'password123',
        timezone: 'Mars/Olympus_Mons',
      }),
    LedgerError
  );

  const { user: updated, changes } = auth.updateUserWithDiff(
    sydneyUser.id,
    { timezone: 'America/New_York', role: 'admin' },
    1
  );
  assert.equal(updated.timezone, 'America/New_York');
  assert.deepEqual(changes.timezone, { from: 'Australia/Sydney', to: 'America/New_York' });
  assert.deepEqual(changes.role, { from: 'bookkeeper', to: 'admin' });

  const entry = audit.record({
    actor: { id: 1, username: 'admin', timezone: 'Australia/Sydney' },
    action: 'user.update',
    targetType: 'user',
    targetId: updated.id,
    targetLabel: updated.username,
    details: changes,
  });
  assert.match(entry.createdAt, /Z$/);
  assert.match(entry.createdAtLocal, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+1[01]:00$/);
  assert.equal(entry.actorTimezone, 'Australia/Sydney');
  assert.match(entry.actorTzName, /^Australian Eastern (Daylight|Standard) Time$/);

  const listedAudit = audit.list({ targetType: 'user' });
  assert.equal(listedAudit.length, 1);
  assert.equal(listedAudit[0].actorTimezone, 'Australia/Sydney');
  assert.equal(listedAudit[0].createdAtLocal, entry.createdAtLocal);
  assert.equal(listedAudit[0].actorTzName, entry.actorTzName);

  db.close();
});

test('each accounting transaction executes atomically in a DB transaction and records the acting user', () => {
  const db = createDatabase(':memory:');
  const auth = createAuth(db);
  const ledger = createLedger(db);

  const admin = auth.listUsers()[0];
  const partner = auth.createUser({
    username: 'partner',
    displayName: 'Pat',
    password: 'password123',
    role: 'user',
  });

  const checking = ledger.listAccounts().find((a) => a.code === '1100');
  const income = ledger.listAccounts().find((a) => a.code === '4000');
  const expense = ledger.listAccounts().find((a) => a.code === '5000');

  // Admin saves opening balances -> attributed to admin
  const opening = ledger.saveOpeningBalances(
    { entryDate: '2026-11-29', balances: [{ accountId: checking.id, amount: '2000.00' }] },
    undefined,
    admin
  );
  assert.equal(opening.entry.createdBy.id, admin.id);
  assert.equal(opening.entry.createdBy.username, 'admin');
  assert.equal(opening.entry.createdBy.displayName, 'Administrator');

  // Partner posts a standard transaction -> attributed to partner
  const tx = ledger.createJournalEntry(
    {
      entryDate: '2026-11-29',
      description: 'Consulting payment',
      lines: [
        { accountId: checking.id, debitCents: 50000, creditCents: 0 },
        { accountId: income.id, debitCents: 0, creditCents: 50000 },
      ],
    },
    undefined,
    partner
  );
  assert.equal(tx.createdBy.id, partner.id);
  assert.equal(tx.createdBy.username, 'partner');
  assert.equal(tx.createdBy.displayName, 'Pat');

  // Disabled user cannot record transactions
  auth.updateUser(partner.id, { isDisabled: true }, admin.id);
  assert.throws(
    () =>
      ledger.createJournalEntry(
        {
          entryDate: '2026-11-29',
          description: 'Should fail for disabled user',
          lines: [
            { accountId: expense.id, debitCents: 1000, creditCents: 0 },
            { accountId: checking.id, debitCents: 0, creditCents: 1000 },
          ],
        },
        undefined,
        partner
      ),
    (err) => err instanceof LedgerError && err.status === 403
  );

  // Prove true DB transaction atomicity: force a mid-transaction DB error on the 2nd line insert
  // and verify NEITHER the journal_entries row NOR the 1st journal_lines row persists!
  const beforeEntries = Number(db.prepare('SELECT COUNT(*) AS c FROM journal_entries').get().c);
  const beforeLines = Number(db.prepare('SELECT COUNT(*) AS c FROM journal_lines').get().c);

  db.exec(`
    CREATE TEMP TRIGGER fail_on_credit_line
    BEFORE INSERT ON journal_lines
    WHEN NEW.credit_cents = 12345
    BEGIN
      SELECT RAISE(ABORT, 'Simulated mid-transaction DB failure');
    END;
  `);

  assert.throws(() =>
    ledger.createJournalEntry(
      {
        entryDate: '2026-11-29',
        description: 'Must roll back completely',
        lines: [
          { accountId: expense.id, debitCents: 12345, creditCents: 0 },
          { accountId: checking.id, debitCents: 0, creditCents: 12345 },
        ],
      },
      undefined,
      admin
    )
  );

  assert.equal(
    Number(db.prepare('SELECT COUNT(*) AS c FROM journal_entries').get().c),
    beforeEntries
  );
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS c FROM journal_lines').get().c), beforeLines);

  db.close();
});

test('wizard createLedgerSystem atomically creates custom metadata, custom Chart of Accounts, and opening balances', () => {
  const db = createDatabase(':memory:');
  const auth = createAuth(db);
  const ledger = createLedger(db);
  const admin = auth.listUsers()[0];

  const created = ledger.createLedgerSystem(
    {
      name: 'Australian Consulting',
      currency: 'AUD',
      fiscalYearStartMonth: 7,
      accountingMethod: 'cash',
      description: 'FY2026-27 books',
      accounts: [
        { code: '1010', name: 'ANZ Everyday', type: 'asset' },
        { code: '2010', name: 'GST Payable', type: 'liability' },
        { code: '3900', name: 'Opening Balance Equity', type: 'equity', isSystem: true },
        { code: '4010', name: 'Consulting Fees', type: 'income' },
        { code: '5010', name: 'Home Office', type: 'expense' },
      ],
      openingDate: '2026-07-01T00:00:00.000Z',
      openingDescription: 'FY26-27 Opening',
      openingBalances: [
        { accountCode: '1010', amount: '15000.00' },
        { accountCode: '2010', amount: '1200.50' },
      ],
    },
    admin
  );

  assert.equal(created.currency, 'AUD');
  assert.equal(created.fiscalYearStartMonth, 7);
  assert.equal(created.accountingMethod, 'cash');
  assert.equal(created.description, 'FY2026-27 books');

  const accounts = ledger.listAccounts(created.id);
  assert.equal(accounts.length, 5);
  assert.equal(accounts.some((a) => a.code === '1010' && a.name === 'ANZ Everyday'), true);

  const summary = ledger.getSummary(created.id);
  assert.equal(summary.totals.assetsCents, 1500000);
  assert.equal(summary.totals.liabilitiesCents, 120050);
  assert.equal(summary.totals.equityCents, 1379950);
  assert.equal(summary.totals.isTrialBalanceBalanced, true);

  const opening = ledger.getOpeningBalances(created.id);
  assert.equal(opening.entry.createdBy.username, 'admin');

  // Omitting fiscal year dates chooses sane start/end dates based on currency and opening date
  const auDefault = ledger.createLedgerSystem(
    { name: 'AU Auto FY', currency: 'AUD', openingDate: '2026-11-29' },
    admin
  );
  const ukDefault = ledger.createLedgerSystem(
    { name: 'UK Auto FY', currency: 'GBP', openingDate: '2026-11-29' },
    admin
  );
  const nzDefault = ledger.createLedgerSystem(
    { name: 'NZ Auto FY', currency: 'NZD', openingDate: '2026-11-29' },
    admin
  );
  const usDefault = ledger.createLedgerSystem(
    { name: 'US Auto FY', currency: 'USD', openingDate: '2026-11-29' },
    admin
  );
  assert.equal(auDefault.fiscalYearStart, '2026-07-01T00:00:00.000Z');
  assert.equal(auDefault.fiscalYearEnd, '2027-06-30T00:00:00.000Z');
  assert.equal(ukDefault.fiscalYearStart, '2026-04-06T00:00:00.000Z');
  assert.equal(ukDefault.fiscalYearEnd, '2027-04-05T00:00:00.000Z');
  assert.equal(nzDefault.fiscalYearStart, '2026-04-01T00:00:00.000Z');
  assert.equal(nzDefault.fiscalYearEnd, '2027-03-31T00:00:00.000Z');
  assert.equal(usDefault.fiscalYearStart, '2026-01-01T00:00:00.000Z');
  assert.equal(usDefault.fiscalYearEnd, '2026-12-31T00:00:00.000Z');

  // Invalid fiscal year range (end <= start) rejected
  assert.throws(
    () =>
      ledger.createLedgerSystem(
        {
          name: 'Invalid FY',
          currency: 'AUD',
          fiscalYearStart: '2026-07-01',
          fiscalYearEnd: '2026-06-30',
        },
        admin
      ),
    LedgerError
  );

  // If opening balances fail validation, the entire system creation rolls back cleanly
  const beforeLedgers = ledger.listLedgers().length;
  assert.throws(
    () =>
      ledger.createLedgerSystem(
        {
          name: 'Broken System',
          currency: 'USD',
          accounts: [{ code: '1000', name: 'Cash', type: 'asset' }],
          openingDate: '2026-07-01',
          openingBalances: [{ accountCode: '9999', amount: '500' }],
        },
        admin
      ),
    LedgerError
  );
  assert.equal(ledger.listLedgers().length, beforeLedgers);

  db.close();
});

test('transactions record both UTC timestamp and immutable user local date/time with timezone and DST state', () => {
  // Verify DST vs Standard Time detection and half-hour offsets
  const sydneyDst = formatLocalTimestampWithOffset('2026-11-29T09:52:14.000Z', 'Australia/Sydney');
  assert.equal(sydneyDst.localIso, '2026-11-29T20:52:14+11:00');
  assert.equal(sydneyDst.utcOffset, '+11:00');
  assert.equal(sydneyDst.tzName, 'Australian Eastern Daylight Time');

  const sydneyStd = formatLocalTimestampWithOffset('2026-07-15T09:52:14.000Z', 'Australia/Sydney');
  assert.equal(sydneyStd.localIso, '2026-07-15T19:52:14+10:00');
  assert.equal(sydneyStd.utcOffset, '+10:00');
  assert.equal(sydneyStd.tzName, 'Australian Eastern Standard Time');

  const adelaideDst = formatLocalTimestampWithOffset('2026-11-29T09:52:14.000Z', 'Australia/Adelaide');
  assert.equal(adelaideDst.localIso, '2026-11-29T20:22:14+10:30');
  assert.equal(adelaideDst.utcOffset, '+10:30');

  const nyDst = formatLocalTimestampWithOffset('2026-07-15T12:00:00.000Z', 'America/New_York');
  assert.equal(nyDst.localIso, '2026-07-15T08:00:00-04:00');
  assert.equal(nyDst.tzName, 'Eastern Daylight Time');

  // Verify transaction persists both UTC and author's local timestamp/timezone even if user later moves timezones
  const db = createDatabase(':memory:');
  const auth = createAuth(db);
  const ledger = createLedger(db);

  const admin = auth.listUsers()[0];
  const sydneyUser = auth.createUser({
    username: 'sydney_acct',
    displayName: 'Sydney Bookkeeper',
    password: 'password123',
    role: 'user',
    timezone: 'Australia/Sydney',
  });

  const checking = ledger.listAccounts().find((a) => a.code === '1100');
  const expense = ledger.listAccounts().find((a) => a.code === '5000');

  const tx = ledger.createJournalEntry(
    {
      entryDate: '2026-11-29T00:00:00+11:00',
      description: 'Sydney lunch',
      lines: [
        { accountId: expense.id, debitCents: 2500, creditCents: 0 },
        { accountId: checking.id, debitCents: 0, creditCents: 2500 },
      ],
    },
    undefined,
    sydneyUser
  );

  assert.match(tx.createdAt, /Z$/);
  assert.match(tx.createdAtLocal, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+1[01]:00$/);
  assert.equal(tx.createdByTimezone, 'Australia/Sydney');
  assert.match(tx.createdByTzName, /^Australian Eastern (Daylight|Standard) Time$/);

  // User later relocates to Europe/London; historical transaction keeps Australia/Sydney snapshot!
  auth.updateUser(sydneyUser.id, { timezone: 'Europe/London' }, admin.id);
  const reloaded = ledger.listJournalEntries()[0];
  assert.equal(reloaded.createdByTimezone, 'Australia/Sydney');
  assert.equal(reloaded.createdAtLocal, tx.createdAtLocal);
  assert.equal(reloaded.createdByTzName, tx.createdByTzName);

  db.close();
});

test('end users can update regional settings by country with sane defaults and individual overrides', () => {
  const db = createDatabase(':memory:');
  const auth = createAuth(db);
  const regularUser = auth.createUser({
    username: 'jane',
    displayName: 'Jane',
    password: 'password123',
    role: 'user',
  });

  // Switching country to AU applies Australia defaults automatically
  const au = auth.updateUserRegionalSettings(regularUser.id, { country: 'AU' });
  assert.equal(au.country, 'AU');
  assert.equal(au.timezone, 'Australia/Sydney');
  assert.equal(au.locale, 'en-AU');
  assert.equal(au.dateFormat, 'DMY_TEXT');
  assert.equal(au.timeFormat, '12h');
  assert.equal(au.defaultCurrency, 'AUD');

  // Switching to GB while overriding timezone and dateFormat keeps the overrides
  const gbCustom = auth.updateUserRegionalSettings(regularUser.id, {
    country: 'GB',
    timezone: 'Australia/Perth',
    dateFormat: 'YMD',
  });
  assert.equal(gbCustom.country, 'GB');
  assert.equal(gbCustom.timezone, 'Australia/Perth');
  assert.equal(gbCustom.dateFormat, 'YMD');
  assert.equal(gbCustom.locale, 'en-GB');
  assert.equal(gbCustom.timeFormat, '24h');
  assert.equal(gbCustom.defaultCurrency, 'GBP');

  // Verify date formatting honors each dateFormat preference
  const sampleUtc = '2026-11-29T09:00:00.000Z';
  assert.equal(formatDateInZone(sampleUtc, { timezone: 'UTC', dateFormat: 'YMD' }), '2026-11-29');
  assert.equal(formatDateInZone(sampleUtc, { timezone: 'UTC', dateFormat: 'DMY' }), '29/11/2026');
  assert.equal(formatDateInZone(sampleUtc, { timezone: 'UTC', dateFormat: 'MDY' }), '11/29/2026');
  assert.equal(
    formatDateInZone(sampleUtc, { timezone: 'UTC', locale: 'en-US', dateFormat: 'MDY_TEXT' }),
    'Nov 29, 2026'
  );
  assert.equal(
    formatDateInZone(sampleUtc, { timezone: 'UTC', locale: 'en-AU', dateFormat: 'DMY_TEXT' }),
    '29 Nov 2026'
  );

  // Invalid values rejected
  assert.throws(
    () => auth.updateUserRegionalSettings(regularUser.id, { country: 'ZZ' }),
    LedgerError
  );
  assert.throws(
    () => auth.updateUserRegionalSettings(regularUser.id, { dateFormat: 'INVALID' }),
    LedgerError
  );
  assert.throws(
    () => auth.updateUserRegionalSettings(regularUser.id, { timeFormat: '99h' }),
    LedgerError
  );

  db.close();
});

test('system settings propagate to inheriting users while personal overrides stay independent', () => {
  const db = createDatabase(':memory:');
  const auth = createAuth(db);
  const ledger = createLedger(db);

  const inheritingUser = auth.createUser({
    username: 'alex',
    displayName: 'Alex',
    password: 'password123',
    role: 'user',
  });
  const customUser = auth.createUser({
    username: 'maya',
    displayName: 'Maya',
    password: 'password123',
    role: 'user',
  });

  // Maya sets her own personal regional settings (UK)
  auth.updateUserRegionalSettings(customUser.id, { country: 'GB' });

  // Admin updates System Settings to Australia (Sydney)
  const { systemSettings, changes } = auth.updateSystemSettingsWithDiff({ country: 'AU' });
  assert.equal(systemSettings.country, 'AU');
  assert.equal(systemSettings.timezone, 'Australia/Sydney');
  assert.deepEqual(changes.country, { from: 'INTL', to: 'AU' });

  // Alex inherits System Settings automatically; Maya keeps GB
  const allUsers = auth.listUsers();
  const alexAfter = allUsers.find((u) => u.id === inheritingUser.id);
  const mayaAfter = allUsers.find((u) => u.id === customUser.id);
  assert.equal(alexAfter.useSystemRegional, true);
  assert.equal(alexAfter.country, 'AU');
  assert.equal(alexAfter.timezone, 'Australia/Sydney');
  assert.equal(mayaAfter.useSystemRegional, false);
  assert.equal(mayaAfter.country, 'GB');
  assert.equal(mayaAfter.timezone, 'Europe/London');

  // Transaction posted by Alex records the inherited Australia/Sydney timezone!
  const checking = ledger.listAccounts().find((a) => a.code === '1100');
  const expense = ledger.listAccounts().find((a) => a.code === '5000');
  const tx = ledger.createJournalEntry(
    {
      entryDate: '2026-11-29',
      description: 'Coffee',
      lines: [
        { accountId: expense.id, debitCents: 500, creditCents: 0 },
        { accountId: checking.id, debitCents: 0, creditCents: 500 },
      ],
    },
    undefined,
    alexAfter
  );
  assert.equal(tx.createdByTimezone, 'Australia/Sydney');

  // Maya switches back to inheriting System Settings -> now gets AU / Australia/Sydney
  const mayaReset = auth.updateUserRegionalSettings(customUser.id, { useSystemRegional: true });
  assert.equal(mayaReset.useSystemRegional, true);
  assert.equal(mayaReset.country, 'AU');
  assert.equal(mayaReset.timezone, 'Australia/Sydney');

  db.close();
});

test('users can update their own display name and password without modifying username or role', () => {
  const db = createDatabase(':memory:');
  const auth = createAuth(db);

  const user = auth.createUser({
    username: 'alex',
    displayName: 'Alex',
    password: 'initialpassword',
    role: 'user',
  });

  // Structured name with title, first, middle(s), surname, suffix (while ignoring username/role/isDisabled)
  const updated = auth.updateMyProfile(user.id, {
    title: 'Dr',
    givenName: 'Christopher',
    middleNames: 'James Arthur',
    familyName: 'Sherlock',
    suffix: 'PhD',
    isMononym: false,
    nameOrder: 'given_first',
    username: 'hacked',
    role: 'admin',
    isDisabled: true,
  });
  assert.equal(updated.title, 'Dr');
  assert.equal(updated.givenName, 'Christopher');
  assert.equal(updated.middleNames, 'James Arthur');
  assert.equal(updated.familyName, 'Sherlock');
  assert.equal(updated.suffix, 'PhD');
  assert.equal(updated.formattedName, 'Dr Christopher James Arthur Sherlock PhD');
  assert.equal(updated.username, 'alex');
  assert.equal(updated.role, 'bookkeeper');
  assert.equal(updated.isDisabled, false);

  // Religious title + mononym + post-nominal (e.g. Br. Francis OFS)
  const brother = auth.updateMyProfile(user.id, {
    title: 'Br.',
    givenName: 'Francis',
    suffix: 'OFS',
    isMononym: true,
  });
  assert.equal(brother.isMononym, true);
  assert.equal(brother.middleNames, '');
  assert.equal(brother.familyName, '');
  assert.equal(brother.formattedName, 'Br. Francis OFS');

  // Pure mononym without title/suffix (e.g. Sukarno)
  const mononym = auth.updateMyProfile(user.id, {
    title: '',
    givenName: 'Sukarno',
    suffix: '',
    isMononym: true,
  });
  assert.equal(mononym.formattedName, 'Sukarno');

  // Eastern family-name-first order (e.g. Tanaka Tarō)
  const eastern = auth.updateMyProfile(user.id, {
    title: '',
    givenName: 'Tarō',
    middleNames: '',
    familyName: 'Tanaka',
    suffix: '',
    isMononym: false,
    nameOrder: 'family_first',
  });
  assert.equal(eastern.formattedName, 'Tanaka Tarō');

  // Two active sessions for Alex
  const sess1 = auth.login({ username: 'alex', password: 'initialpassword' });
  const sess2 = auth.login({ username: 'alex', password: 'initialpassword' });

  // Wrong current password rejected
  assert.throws(
    () =>
      auth.changeMyPassword(
        user.id,
        { currentPassword: 'wrongpassword', newPassword: 'newpassword123' },
        sess1.token
      ),
    (err) => err instanceof LedgerError && err.status === 401
  );

  // Valid password change keeps current session alive and revokes other sessions
  auth.changeMyPassword(
    user.id,
    { currentPassword: 'initialpassword', newPassword: 'newpassword123' },
    sess1.token
  );
  assert.ok(auth.getSessionUser(sess1.token));
  assert.equal(auth.getSessionUser(sess2.token), null);

  // Old password rejected, new password works
  assert.throws(
    () => auth.login({ username: 'alex', password: 'initialpassword' }),
    (err) => err instanceof LedgerError && err.status === 401
  );
  assert.equal(auth.login({ username: 'alex', password: 'newpassword123' }).user.username, 'alex');

  // Default admin starts with hasDefaultPassword = true and clears it once changed
  const adminLogin = auth.login({ username: 'admin', password: 'admin' });
  assert.equal(adminLogin.user.hasDefaultPassword, true);
  const changed = auth.changeMyPassword(
    adminLogin.user.id,
    { currentPassword: 'admin', newPassword: 'strong-new-admin-pass' },
    adminLogin.token
  );
  assert.equal(changed.user.hasDefaultPassword, false);
  assert.equal(changed.clearedDefaultPassword, true);
  assert.equal(auth.getSessionUser(adminLogin.token).hasDefaultPassword, false);

  db.close();
});

test('self-service My Settings changes (profile, regional, password) produce auditable diffs without leaking passwords', () => {
  const db = createDatabase(':memory:');
  const auth = createAuth(db);
  const audit = createAuditLog(db);

  const user = auth.createUser({
    username: 'claire',
    givenName: 'Claire',
    familyName: 'Ng',
    password: 'initialpassword',
    role: 'user',
    timezone: 'Australia/Sydney',
  });

  // 1. Profile change with diff + no-op produces empty diff
  const profRes = auth.updateMyProfileWithDiff(user.id, {
    title: 'Dr',
    givenName: 'Claire',
    middleNames: 'May',
    familyName: 'Ng',
    suffix: 'CPA',
    isMononym: false,
    nameOrder: 'given_first',
  });
  assert.deepEqual(profRes.changes.title, { from: '(none)', to: 'Dr' });
  assert.deepEqual(profRes.changes.middleNames, { from: '(none)', to: 'May' });
  assert.deepEqual(profRes.changes.suffix, { from: '(none)', to: 'CPA' });
  assert.deepEqual(profRes.changes.fullName, { from: 'Claire Ng', to: 'Dr Claire May Ng CPA' });

  const profNoop = auth.updateMyProfileWithDiff(user.id, {
    title: 'Dr',
    givenName: 'Claire',
    middleNames: 'May',
    familyName: 'Ng',
    suffix: 'CPA',
    isMononym: false,
    nameOrder: 'given_first',
  });
  assert.deepEqual(profNoop.changes, {});

  audit.record({
    actor: user,
    action: 'user.profile_update',
    targetType: 'user',
    targetId: profRes.user.id,
    targetLabel: `${profRes.user.formattedName} (${profRes.user.username})`,
    details: profRes.changes,
  });

  // 2. Regional settings change (personal override -> back to system defaults -> no-op)
  const regRes = auth.updateUserRegionalSettingsWithDiff(user.id, {
    useSystemRegional: false,
    country: 'JP',
    timezone: 'Asia/Tokyo',
  });
  assert.deepEqual(regRes.changes.country, { from: 'INTL', to: 'JP' });
  assert.deepEqual(regRes.changes.timezone, { from: 'Australia/Sydney', to: 'Asia/Tokyo' });
  assert.deepEqual(regRes.changes.defaultCurrency, { from: 'AUD', to: 'JPY' });

  const regNoop = auth.updateUserRegionalSettingsWithDiff(user.id, {
    useSystemRegional: false,
    country: 'JP',
    timezone: 'Asia/Tokyo',
  });
  assert.deepEqual(regNoop.changes, {});

  audit.record({
    actor: profRes.user,
    action: 'user.regional_update',
    targetType: 'user',
    targetId: regRes.user.id,
    targetLabel: `${regRes.user.formattedName} (${regRes.user.username})`,
    details: regRes.changes,
  });

  const regBack = auth.updateUserRegionalSettingsWithDiff(user.id, { useSystemRegional: true });
  assert.deepEqual(regBack.changes.useSystemRegional, { from: false, to: true });
  assert.deepEqual(regBack.changes.country, { from: 'JP', to: 'INTL' });

  // 3. Password change records metadata without leaking passwords
  const s1 = auth.login({ username: 'claire', password: 'initialpassword' });
  auth.login({ username: 'claire', password: 'initialpassword' });
  const pwRes = auth.changeMyPassword(
    user.id,
    { currentPassword: 'initialpassword', newPassword: 'supersecretpassword99' },
    s1.token
  );
  assert.equal(pwRes.clearedDefaultPassword, false);
  assert.equal(pwRes.otherSessionsRevoked, 1);

  audit.record({
    actor: regBack.user,
    action: 'user.password_change',
    targetType: 'user',
    targetId: pwRes.user.id,
    targetLabel: `${pwRes.user.formattedName} (${pwRes.user.username})`,
    details: {
      passwordChanged: true,
      selfService: true,
      clearedDefaultPassword: pwRes.clearedDefaultPassword,
      otherSessionsRevoked: pwRes.otherSessionsRevoked,
    },
  });

  const logs = audit.list({ targetType: 'user' });
  assert.equal(logs.length, 3);
  assert.deepEqual(
    logs.map((l) => l.action),
    ['user.password_change', 'user.regional_update', 'user.profile_update']
  );
  assert.equal(logs[0].details.passwordChanged, true);
  assert.equal(logs[0].details.selfService, true);
  assert.equal(logs[0].details.otherSessionsRevoked, 1);
  assert.ok(!JSON.stringify(logs).includes('supersecretpassword99'));
  assert.ok(!JSON.stringify(logs).includes('initialpassword'));
  assert.match(logs[2].createdAt, /Z$/);
  assert.equal(logs[2].actorTimezone, 'Australia/Sydney');

  db.close();
});

test('only administrators can set opening balances', () => {
  const db = createDatabase(':memory:');
  const auth = createAuth(db);
  const ledger = createLedger(db);

  const admin = auth.listUsers()[0];
  const member = auth.createUser({
    username: 'bookkeeper',
    givenName: 'Sam',
    familyName: 'Taylor',
    password: 'password123',
    role: 'user',
  });

  const checking = ledger.listAccounts().find((a) => a.code === '1100');

  // Standard user blocked from saving opening balances
  assert.throws(
    () =>
      ledger.saveOpeningBalances(
        { entryDate: '2026-11-29', balances: [{ accountId: checking.id, amount: '500.00' }] },
        undefined,
        member
      ),
    (err) => err instanceof LedgerError && err.status === 403
  );

  // Standard user blocked from creating a system with opening balances
  assert.throws(
    () =>
      ledger.createLedgerSystem(
        {
          name: 'Blocked System',
          currency: 'AUD',
          openingDate: '2026-11-29',
          openingBalances: [{ accountCode: '1100', balanceCents: 10000 }],
        },
        member
      ),
    (err) => err instanceof LedgerError && err.status === 403
  );

  // Admin succeeds on both
  const saved = ledger.saveOpeningBalances(
    { entryDate: '2026-11-29', balances: [{ accountId: checking.id, amount: '500.00' }] },
    undefined,
    admin
  );
  assert.equal(saved.balances.length, 1);
  assert.equal(saved.balances[0].balanceCents, 50000);

  const createdByAdmin = ledger.createLedgerSystem(
    {
      name: 'Admin Opening System',
      currency: 'AUD',
      openingDate: '2026-11-29',
      openingBalances: [{ accountCode: '1100', balanceCents: 25000 }],
    },
    admin
  );
  assert.equal(ledger.getOpeningBalances(createdByAdmin.id).balances[0].balanceCents, 25000);

  db.close();
});

test('period locking blocks backdated mutations and year-end close rolls net income/loss into Retained Earnings', () => {
  const db = createDatabase(':memory:');
  const auth = createAuth(db);
  const ledger = createLedger(db);

  const admin = auth.listUsers()[0];
  const member = auth.createUser({
    username: 'staff',
    givenName: 'Jordan',
    familyName: 'Lee',
    password: 'password123',
    role: 'user',
  });

  // Create an AUD system with explicit FY 2025-07-01 .. 2026-06-30
  const sys = ledger.createLedgerSystem(
    {
      name: 'AU Business',
      currency: 'AUD',
      fiscalYearStart: '2025-07-01',
      fiscalYearEnd: '2026-06-30',
      openingDate: '2025-07-01',
      openingBalances: [{ accountCode: '1100', balanceCents: 500000 }], // $5,000 checking
    },
    admin
  );

  const checking = ledger.listAccounts(sys.id).find((a) => a.code === '1100');
  const income = ledger.listAccounts(sys.id).find((a) => a.code === '4000');
  const expense = ledger.listAccounts(sys.id).find((a) => a.code === '5000');

  // Post FY1 income ($10,000) and expense ($3,500) -> Net Income = +$6,500
  const incEntry = ledger.createJournalEntry(
    {
      entryDate: '2026-02-15',
      description: 'Consulting invoice',
      lines: [
        { accountId: checking.id, debit: '10000.00' },
        { accountId: income.id, credit: '10000.00' },
      ],
    },
    sys.id,
    admin
  );
  ledger.createJournalEntry(
    {
      entryDate: '2026-04-10',
      description: 'Cloud hosting',
      lines: [
        { accountId: expense.id, debit: '3500.00' },
        { accountId: checking.id, credit: '3500.00' },
      ],
    },
    sys.id,
    admin
  );

  // Non-admin blocked from locking period or closing year
  assert.throws(
    () => ledger.setPeriodLock(sys.id, { lockThroughDate: '2026-03-31' }, member),
    (err) => err instanceof LedgerError && err.status === 403
  );
  assert.throws(
    () => ledger.closeFiscalYear(sys.id, { periodEnd: '2026-06-30' }, member),
    (err) => err instanceof LedgerError && err.status === 403
  );

  // Admin locks through 2026-03-31
  const lockRes = ledger.setPeriodLock(sys.id, { lockThroughDate: '2026-03-31' }, admin);
  assert.equal(lockRes.lockThroughDate, '2026-03-31T00:00:00.000Z');

  // Backdated posting, opening balance edit, and in-period void are blocked with 423 Locked
  assert.throws(
    () =>
      ledger.createJournalEntry(
        {
          entryDate: '2026-03-31',
          description: 'Backdated expense',
          lines: [
            { accountId: expense.id, debit: '10.00' },
            { accountId: checking.id, credit: '10.00' },
          ],
        },
        sys.id,
        admin
      ),
    (err) => err instanceof LedgerError && err.status === 423
  );
  assert.throws(
    () =>
      ledger.voidJournalEntry(
        incEntry.id,
        { reversalDate: '2026-03-01', reason: 'Locked date test' },
        sys.id,
        admin
      ),
    (err) => err instanceof LedgerError && err.status === 423
  );
  assert.throws(
    () =>
      ledger.saveOpeningBalances(
        { entryDate: '2025-07-01', balances: [{ accountId: checking.id, amount: '6000' }] },
        sys.id,
        admin
      ),
    (err) => err instanceof LedgerError && err.status === 423
  );

  // Unlock works before any fiscal year is closed
  const unlocked = ledger.setPeriodLock(sys.id, { lockThroughDate: '' }, admin);
  assert.equal(unlocked.lockThroughDate, null);

  // Preview Year-End Close for FY1
  const preview = ledger.previewYearEndClose(sys.id);
  assert.equal(preview.alreadyClosed, false);
  assert.equal(preview.totalIncomeCents, 1000000);
  assert.equal(preview.totalExpensesCents, 350000);
  assert.equal(preview.netIncomeCents, 650000);
  assert.equal(preview.totalDebitCents, 1000000);
  assert.equal(preview.totalCreditCents, 1000000);

  // Execute Year-End Close for FY1
  const close1 = ledger.closeFiscalYear(sys.id, {}, admin);
  assert.equal(close1.closeRecord.netIncomeCents, 650000);
  assert.equal(close1.closingEntry.entryType, 'closing');
  assert.equal(close1.activeLedger.lockThroughDate, '2026-06-30T00:00:00.000Z');
  assert.equal(close1.activeLedger.fiscalYearStart, '2026-07-01T00:00:00.000Z');
  assert.equal(close1.activeLedger.fiscalYearEnd, '2027-06-30T00:00:00.000Z');

  // Verify temporary accounts zeroed, Retained Earnings credited $6,500, books balanced
  const summary1 = ledger.getSummary(sys.id);
  assert.equal(summary1.totals.incomeCents, 0);
  assert.equal(summary1.totals.expensesCents, 0);
  assert.equal(summary1.totals.netIncomeCents, 0);
  assert.equal(summary1.totals.isTrialBalanceBalanced, true);
  assert.equal(summary1.totals.isAccountingEquationBalanced, true);
  const retained1 = summary1.accounts.find((a) => a.code === '3200');
  assert.equal(retained1.balanceCents, 650000);

  // Closing entry cannot be voided; FY1 cannot be closed twice or unlocked before 2026-06-30
  assert.throws(
    () => ledger.voidJournalEntry(close1.closingEntry.id, {}, sys.id, admin),
    (err) => err instanceof LedgerError && err.status === 400
  );
  assert.throws(
    () => ledger.closeFiscalYear(sys.id, { periodEnd: '2026-06-30' }, admin),
    (err) => err instanceof LedgerError && err.status === 409
  );
  assert.throws(
    () => ledger.setPeriodLock(sys.id, { lockThroughDate: '' }, admin),
    (err) => err instanceof LedgerError && err.status === 409
  );
  assert.throws(
    () => ledger.setPeriodLock(sys.id, { lockThroughDate: '2026-05-31' }, admin),
    (err) => err instanceof LedgerError && err.status === 409
  );

  // FY2 Net Loss test: $1,000 income vs $2,500 expense -> -$1,500 reduces Retained Earnings to $5,000
  ledger.createJournalEntry(
    {
      entryDate: '2026-09-01',
      description: 'FY2 invoice',
      lines: [
        { accountId: checking.id, debit: '1000.00' },
        { accountId: income.id, credit: '1000.00' },
      ],
    },
    sys.id,
    admin
  );
  ledger.createJournalEntry(
    {
      entryDate: '2026-10-01',
      description: 'FY2 equipment',
      lines: [
        { accountId: expense.id, debit: '2500.00' },
        { accountId: checking.id, credit: '2500.00' },
      ],
    },
    sys.id,
    admin
  );

  const close2 = ledger.closeFiscalYear(sys.id, {}, admin);
  assert.equal(close2.closeRecord.netIncomeCents, -150000);
  const summary2 = ledger.getSummary(sys.id);
  assert.equal(summary2.totals.incomeCents, 0);
  assert.equal(summary2.totals.expensesCents, 0);
  assert.equal(summary2.totals.isTrialBalanceBalanced, true);
  assert.equal(summary2.totals.isAccountingEquationBalanced, true);
  const retained2 = summary2.accounts.find((a) => a.code === '3200');
  assert.equal(retained2.balanceCents, 500000);
  assert.equal(ledger.listFiscalCloses(sys.id).length, 2);

  db.close();
});

test('RBAC provides predefined accounting-industry roles, separation of duties, and custom role management', () => {
  const db = createDatabase(':memory:');
  const auth = createAuth(db);
  const ledger = createLedger(db);

  // 1. All 8 predefined accounting-industry roles are seeded automatically
  const allRoles = auth.listRoles();
  assert.deepEqual(
    allRoles.map((r) => r.key),
    ['admin', 'owner', 'controller', 'accountant', 'bookkeeper', 'clerk', 'auditor', 'viewer']
  );
  assert.ok(allRoles.every((r) => r.isSystem === true));

  const controller = auth.createUser({
    username: 'ctrl',
    givenName: 'Morgan',
    familyName: 'Reid',
    password: 'password123',
    role: 'controller',
  });
  const accountant = auth.createUser({
    username: 'cpa',
    givenName: 'Priya',
    familyName: 'Patel',
    password: 'password123',
    role: 'accountant',
  });
  const bookkeeper = auth.createUser({
    username: 'bkpr',
    givenName: 'Sam',
    familyName: 'Chen',
    password: 'password123',
    role: 'bookkeeper',
  });
  const clerk = auth.createUser({
    username: 'clk',
    givenName: 'Alex',
    familyName: 'Kim',
    password: 'password123',
    role: 'clerk',
  });
  const auditor = auth.createUser({
    username: 'aud',
    givenName: 'Elena',
    familyName: 'Rossi',
    password: 'password123',
    role: 'auditor',
  });
  const viewer = auth.createUser({
    username: 'exec',
    givenName: 'David',
    familyName: 'Park',
    password: 'password123',
    role: 'viewer',
  });

  // Separation of duties checks on permission arrays
  assert.ok(controller.permissions.includes('period.close_year'));
  assert.ok(controller.permissions.includes('audit.view'));
  assert.ok(!controller.permissions.includes('users.manage'));
  assert.ok(!controller.permissions.includes('roles.manage'));
  assert.ok(!controller.permissions.includes('settings.system'));

  assert.deepEqual(auditor.permissions, ['ledger.view', 'audit.view']);
  assert.deepEqual(viewer.permissions, ['ledger.view']);

  const checking = ledger.listAccounts().find((a) => a.code === '1100');
  const expense = ledger.listAccounts().find((a) => a.code === '5000');

  // 2. Read-only roles (Auditor & Viewer) cannot post transactions
  for (const readOnlyUser of [auditor, viewer]) {
    assert.throws(
      () =>
        ledger.createJournalEntry(
          {
            entryDate: '2026-11-29',
            description: 'Blocked',
            lines: [
              { accountId: expense.id, debit: '10.00' },
              { accountId: checking.id, credit: '10.00' },
            ],
          },
          undefined,
          readOnlyUser
        ),
      (err) => err instanceof LedgerError && err.status === 403
    );
  }

  // 3. Maker-checker: Accounting Clerk can post transactions, but CANNOT void them
  const clerkEntry = ledger.createJournalEntry(
    {
      entryDate: '2026-11-29',
      description: 'Clerk entered stationery',
      lines: [
        { accountId: expense.id, debit: '45.00' },
        { accountId: checking.id, credit: '45.00' },
      ],
    },
    undefined,
    clerk
  );
  assert.throws(
    () => ledger.voidJournalEntry(clerkEntry.id, { reason: 'Oops' }, undefined, clerk),
    (err) => err instanceof LedgerError && err.status === 403
  );

  // Bookkeeper CAN void the clerk's entry, but CANNOT set opening balances or lock periods
  const voided = ledger.voidJournalEntry(
    clerkEntry.id,
    { reason: 'Duplicate receipt' },
    undefined,
    bookkeeper
  );
  assert.equal(voided.originalEntry.isVoided, true);
  assert.throws(
    () =>
      ledger.saveOpeningBalances(
        { entryDate: '2026-01-01', balances: [{ accountId: checking.id, amount: '100' }] },
        undefined,
        bookkeeper
      ),
    (err) => err instanceof LedgerError && err.status === 403
  );
  assert.throws(
    () => ledger.setPeriodLock(undefined, { lockThroughDate: '2026-06-30' }, bookkeeper),
    (err) => err instanceof LedgerError && err.status === 403
  );

  // 4. Senior Accountant CAN set opening balances & lock periods, but CANNOT close fiscal year
  ledger.saveOpeningBalances(
    { entryDate: '2026-01-01', balances: [{ accountId: checking.id, amount: '500' }] },
    undefined,
    accountant
  );
  ledger.setPeriodLock(undefined, { lockThroughDate: '2026-03-31' }, accountant);
  assert.throws(
    () => ledger.closeFiscalYear(undefined, {}, accountant),
    (err) => err instanceof LedgerError && err.status === 403
  );

  // 5. Financial Controller CAN create systems with opening balances AND execute year-end close
  const ctrlSys = ledger.createLedgerSystem(
    {
      name: 'Controller Division',
      currency: 'AUD',
      fiscalYearStart: '2025-07-01',
      fiscalYearEnd: '2026-06-30',
      openingDate: '2025-07-01',
      openingBalances: [{ accountCode: '1100', balanceCents: 100000 }],
    },
    controller
  );
  const closed = ledger.closeFiscalYear(ctrlSys.id, {}, controller);
  assert.equal(closed.activeLedger.lockThroughDate, '2026-06-30T00:00:00.000Z');

  // 6. Custom role CRUD, immutability of system roles, and delete guard while assigned
  const custom = auth.createRole({
    key: 'treasurer',
    name: 'Treasury Analyst',
    description: 'Views books, posts entries, and locks periods',
    permissions: ['ledger.view', 'journal.create', 'period.lock'],
  });
  assert.equal(custom.isSystem, false);
  assert.deepEqual(custom.permissions, ['ledger.view', 'journal.create', 'period.lock']);

  const treasurerUser = auth.createUser({
    username: 'treas',
    givenName: 'Taylor',
    familyName: 'Ng',
    password: 'password123',
    role: 'treasurer',
  });
  assert.equal(treasurerUser.roleName, 'Treasury Analyst');
  assert.deepEqual(treasurerUser.permissions, ['ledger.view', 'journal.create', 'period.lock']);

  // Cannot edit or delete predefined system roles
  assert.throws(
    () => auth.updateRoleWithDiff('auditor', { name: 'Hacked Auditor' }),
    (err) => err instanceof LedgerError && err.status === 400
  );
  assert.throws(
    () => auth.deleteRole('auditor'),
    (err) => err instanceof LedgerError && err.status === 400
  );

  // Update custom role permissions with accurate diff
  const { role: updatedCustom, changes: roleChanges } = auth.updateRoleWithDiff('treasurer', {
    permissions: ['ledger.view', 'journal.create', 'journal.void'],
  });
  assert.deepEqual(roleChanges.permissionsAdded, ['journal.void']);
  assert.deepEqual(roleChanges.permissionsRemoved, ['period.lock']);
  assert.deepEqual(updatedCustom.permissions, ['ledger.view', 'journal.create', 'journal.void']);

  // Cannot delete custom role while a user is assigned (409)
  assert.throws(
    () => auth.deleteRole('treasurer'),
    (err) => err instanceof LedgerError && err.status === 409
  );

  // Reassign user, then custom role deletes cleanly
  auth.updateUserWithDiff(treasurerUser.id, { role: 'bookkeeper' }, 1);
  assert.equal(auth.deleteRole('treasurer').deletedKey, 'treasurer');

  db.close();
});

test('getAccountLedger returns chronological account register with running balance, counterparties, carry-forward, and void links', () => {
  const db = createDatabase(':memory:');
  const auth = createAuth(db);
  const ledger = createLedger(db);
  const admin = auth.listUsers()[0];

  const checking = ledger.listAccounts().find((a) => a.code === '1100');
  const income = ledger.listAccounts().find((a) => a.code === '4000');
  const expense = ledger.listAccounts().find((a) => a.code === '5000');

  // Opening balance $1,000 on Jan 1
  ledger.saveOpeningBalances(
    { entryDate: '2026-01-01', balances: [{ accountId: checking.id, amount: '1000.00' }] },
    undefined,
    admin
  );
  // Income $500 on Feb 10
  ledger.createJournalEntry(
    {
      entryDate: '2026-02-10',
      description: 'Client retainer',
      lines: [
        { accountId: checking.id, debit: '500.00' },
        { accountId: income.id, credit: '500.00' },
      ],
    },
    undefined,
    admin
  );
  // Expense $200 on Mar 15 -> later voided on Mar 16
  const errExp = ledger.createJournalEntry(
    {
      entryDate: '2026-03-15',
      description: 'Wrong charge',
      lines: [
        { accountId: expense.id, debit: '200.00' },
        { accountId: checking.id, credit: '200.00' },
      ],
    },
    undefined,
    admin
  );
  const { reversalEntry } = ledger.voidJournalEntry(
    errExp.id,
    { reason: 'Duplicate charge', reversalDate: '2026-03-16' },
    undefined,
    admin
  );

  // Full register for Checking Account (4 chronological rows)
  const full = ledger.getAccountLedger(checking.id);
  assert.equal(full.account.code, '1100');
  assert.equal(full.entries.length, 4);
  assert.deepEqual(
    full.entries.map((e) => e.runningBalanceCents),
    [100000, 150000, 130000, 150000]
  );
  assert.equal(full.entries[1].counterpartySummary, '4000 Sales / Income');
  assert.equal(full.entries[2].isVoided, true);
  assert.equal(full.entries[2].voidedByEntryId, reversalEntry.id);
  assert.equal(full.entries[3].entryType, 'reversal');
  assert.equal(full.entries[3].reversesEntryId, errExp.id);
  assert.equal(full.closingBalanceCents, 150000);

  // Date-filtered register starting Mar 1 carries forward $1,500 from Jan–Feb
  const marchOnly = ledger.getAccountLedger(checking.id, {
    startDate: '2026-03-01',
    endDate: '2026-03-31',
  });
  assert.equal(marchOnly.openingCarryForwardCents, 150000);
  assert.equal(marchOnly.entries.length, 2);
  assert.deepEqual(
    marchOnly.entries.map((e) => e.runningBalanceCents),
    [130000, 150000]
  );
  assert.equal(marchOnly.closingBalanceCents, 150000);

  db.close();
});

test('createItemizedExpense rolls items up into balanced category journal lines while keeping full item traceability and one-click void', () => {
  const db = createDatabase(':memory:');
  const auth = createAuth(db);
  const ledger = createLedger(db);
  const admin = auth.listUsers()[0];
  const viewer = auth.createUser({
    username: 'readonly_v',
    givenName: 'Pat',
    familyName: 'Viewer',
    password: 'password123',
    role: 'viewer',
  });

  const checking = ledger.listAccounts().find((a) => a.code === '1100');
  const groceries = ledger.createAccount({ code: '5100', name: 'Groceries', type: 'expense' });
  const household = ledger.createAccount({ code: '5200', name: 'Household', type: 'expense' });

  // Viewer blocked (403)
  assert.throws(
    () =>
      ledger.createItemizedExpense(
        {
          entryDate: '2026-11-29',
          merchant: 'Woolworths',
          paidFromAccountId: checking.id,
          items: [{ itemName: 'Milk', accountId: groceries.id, quantity: 1, unitPrice: '4.50' }],
        },
        undefined,
        viewer
      ),
    (err) => err instanceof LedgerError && err.status === 403
  );

  // Item targeting same account as Paid From rejected (400)
  assert.throws(
    () =>
      ledger.createItemizedExpense(
        {
          entryDate: '2026-11-29',
          merchant: 'Woolworths',
          paidFromAccountId: checking.id,
          items: [{ itemName: 'Self', accountId: checking.id, quantity: 1, unitPrice: '10.00' }],
        },
        undefined,
        admin
      ),
    (err) => err instanceof LedgerError && err.status === 400
  );

  // Post 5-item Woolworths receipt (2 groceries + 1 coupon discount on groceries + 1 multi-qty household)
  // Groceries: Milk $4.50 + Bread $5.00 - Member Discount $1.50 = $8.00
  // Household: 2 x Lightbulbs @ $9.00 = $18.00
  // Total paid from Checking = $26.00 (2600 cents)
  const receipt = ledger.createItemizedExpense(
    {
      entryDate: '2026-11-29',
      merchant: 'Woolworths',
      receiptNumber: 'WW-9012',
      description: 'Weekly shop',
      paidFromAccountId: checking.id,
      items: [
        { itemName: 'Milk', accountId: groceries.id, quantity: 1, unitPrice: '4.50' },
        { itemName: 'Bread', accountId: groceries.id, quantity: 1, unitPrice: '5.00' },
        { itemName: 'Everyday Rewards Discount', accountId: groceries.id, quantity: 1, unitPrice: '-1.50' },
        { itemName: 'LED Lightbulbs', accountId: household.id, quantity: 2, unitPrice: '9.00' },
      ],
    },
    undefined,
    admin
  );

  assert.equal(receipt.merchant, 'Woolworths');
  assert.equal(receipt.receiptNumber, 'WW-9012');
  assert.equal(receipt.receiptItems.length, 4);
  assert.equal(receipt.totalDebitCents, 2600);
  assert.equal(receipt.totalCreditCents, 2600);
  // Rolled up into exactly 3 journal lines: DR Groceries $8.00, DR Household $18.00, CR Checking $26.00
  assert.equal(receipt.lines.length, 3);
  assert.equal(receipt.lines.find((l) => l.accountId === groceries.id).debitCents, 800);
  assert.equal(receipt.lines.find((l) => l.accountId === household.id).debitCents, 1800);
  assert.equal(receipt.lines.find((l) => l.accountId === checking.id).creditCents, 2600);

  // Two-way traceability from both Groceries register and Checking register
  const grocLedger = ledger.getAccountLedger(groceries.id);
  assert.equal(grocLedger.entries.length, 1);
  assert.equal(grocLedger.entries[0].entryId, receipt.id);
  assert.equal(grocLedger.entries[0].debitCents, 800);
  assert.equal(grocLedger.entries[0].merchant, 'Woolworths');
  assert.equal(grocLedger.entries[0].receiptItems.length, 4);

  const checkLedger = ledger.getAccountLedger(checking.id);
  assert.equal(checkLedger.entries[0].creditCents, 2600);
  assert.equal(checkLedger.entries[0].receiptItems.length, 4);

  // Trial balance & accounting equation balanced
  const sum = ledger.getSummary();
  assert.equal(sum.totals.isTrialBalanceBalanced, true);
  assert.equal(sum.totals.isAccountingEquationBalanced, true);
  assert.equal(sum.totals.expensesCents, 2600);

  // One-click void reverses all rolled-up accounts back to $0.00
  const voided = ledger.voidJournalEntry(receipt.id, { reason: 'Returned all items' }, undefined, admin);
  assert.equal(voided.originalEntry.isVoided, true);
  assert.equal(ledger.getSummary().totals.expensesCents, 0);
  assert.equal(ledger.getSummary().totals.assetsCents, 0);

  db.close();
});

test('hierarchical sub-accounts roll up parent balances without double-counting and provide diet/category breakdowns', () => {
  const db = createDatabase(':memory:');
  const auth = createAuth(db);
  const ledger = createLedger(db);
  const admin = auth.listUsers()[0];

  const checking = ledger.listAccounts().find((a) => a.code === '1100');

  // Create hierarchy: 5100 Groceries -> 5110 Fruit & Veg -> 5111 Fresh Fruit, 5120 Dairy, 5130 Sweets & Snacks
  const groceries = ledger.createAccount({ code: '5100', name: 'Groceries', type: 'expense' });
  const produce = ledger.createAccount({
    code: '5110',
    name: 'Fruit & Veg',
    type: 'expense',
    parentAccountId: groceries.id,
  });
  const freshFruit = ledger.createAccount({
    code: '5111',
    name: 'Fresh Fruit',
    type: 'expense',
    parentAccountId: produce.id,
  });
  const dairy = ledger.createAccount({
    code: '5120',
    name: 'Dairy',
    type: 'expense',
    parentAccountId: groceries.id,
  });
  const sweets = ledger.createAccount({
    code: '5130',
    name: 'Sweets & Snacks',
    type: 'expense',
    parentAccountId: groceries.id,
  });

  // Type mismatch rejected (asset under expense parent)
  assert.throws(
    () =>
      ledger.createAccount({
        code: '1500',
        name: 'Wrong Type',
        type: 'asset',
        parentAccountId: groceries.id,
      }),
    (err) => err instanceof LedgerError && err.status === 400
  );

  // Circular move rejected (moving Groceries under its own grandchild Fresh Fruit)
  assert.throws(
    () => ledger.updateAccount(groceries.id, { parentAccountId: freshFruit.id }),
    (err) => err instanceof LedgerError && err.status === 400
  );

  // Cannot delete parent while sub-accounts exist (409)
  assert.throws(
    () => ledger.deleteAccount(groceries.id),
    (err) => err instanceof LedgerError && err.status === 409
  );

  // Post a single itemized Woolworths receipt spanning 3 grocery sub-accounts ($15 + $10 + $5 = $30)
  ledger.createItemizedExpense(
    {
      entryDate: '2026-11-29',
      merchant: 'Woolworths',
      description: 'Weekly groceries',
      paidFromAccountId: checking.id,
      items: [
        { itemName: 'Apples & Bananas', accountId: freshFruit.id, quantity: 1, unitPrice: '15.00' },
        { itemName: 'Milk & Yoghurt', accountId: dairy.id, quantity: 1, unitPrice: '10.00' },
        { itemName: 'Dark Chocolate', accountId: sweets.id, quantity: 1, unitPrice: '5.00' },
      ],
    },
    undefined,
    admin
  );

  // Check tree metadata & roll-up balances (with ZERO double-counting in Trial Balance totals!)
  const accounts = ledger.listAccounts();
  const grocNode = accounts.find((a) => a.id === groceries.id);
  const produceNode = accounts.find((a) => a.id === produce.id);
  const fruitNode = accounts.find((a) => a.id === freshFruit.id);

  assert.equal(grocNode.depth, 0);
  assert.equal(grocNode.hasChildren, true);
  assert.equal(grocNode.balanceCents, 0); // direct
  assert.equal(grocNode.rollupBalanceCents, 3000); // rolled-up $30.00

  assert.equal(produceNode.depth, 1);
  assert.equal(produceNode.rollupBalanceCents, 1500); // rolled-up $15.00 from Fresh Fruit

  assert.equal(fruitNode.depth, 2);
  assert.equal(fruitNode.fullPath, 'Groceries › Fruit & Veg › Fresh Fruit');

  const summary = ledger.getSummary();
  assert.equal(summary.totals.expensesCents, 3000); // NOT double-counted!
  assert.equal(summary.totals.isTrialBalanceBalanced, true);
  assert.equal(summary.totals.isAccountingEquationBalanced, true);

  // Parent Account Ledger includes all sub-accounts + percentage breakdown (50% / 33.3% / 16.7%)
  const grocRegister = ledger.getAccountLedger(groceries.id, { includeSubaccounts: true });
  assert.equal(grocRegister.entries.length, 3);
  assert.equal(grocRegister.closingBalanceCents, 3000);
  assert.equal(grocRegister.subaccountBreakdown.length, 4); // produce (0), freshFruit (50%), dairy (33.3%), sweets (16.7%)
  const fruitShare = grocRegister.subaccountBreakdown.find((b) => b.accountId === freshFruit.id);
  const dairyShare = grocRegister.subaccountBreakdown.find((b) => b.accountId === dairy.id);
  const sweetsShare = grocRegister.subaccountBreakdown.find((b) => b.accountId === sweets.id);
  assert.equal(fruitShare.percent, 50);
  assert.equal(dairyShare.percent, 33.3);
  assert.equal(sweetsShare.percent, 16.7);

  // Direct-only register on Groceries parent returns 0 entries
  const grocDirect = ledger.getAccountLedger(groceries.id, { includeSubaccounts: false });
  assert.equal(grocDirect.entries.length, 0);

  // Promote Sweets & Snacks to top-level via updateAccount
  const promoted = ledger.updateAccount(sweets.id, { parentAccountId: null });
  assert.equal(promoted.parentAccountId, null);
  assert.equal(promoted.depth, 0);
  assert.equal(ledger.listAccounts().find((a) => a.id === groceries.id).rollupBalanceCents, 2500);

  db.close();
});

test('receipt image and PDF attachments enforce magic-byte validation, RBAC, period locks, and exact binary round-trip', () => {
  const db = createDatabase(':memory:');
  const auth = createAuth(db);
  const ledger = createLedger(db);

  const admin = auth.listUsers()[0];
  const clerk = auth.createUser({
    username: 'clerk_att',
    givenName: 'Sam',
    familyName: 'Clerk',
    password: 'password123',
    role: 'clerk',
  });
  const viewer = auth.createUser({
    username: 'view_att',
    givenName: 'Pat',
    familyName: 'Viewer',
    password: 'password123',
    role: 'viewer',
  });

  const checking = ledger.listAccounts().find((a) => a.code === '1100');
  const expense = ledger.listAccounts().find((a) => a.code === '5000');

  const entry = ledger.createJournalEntry(
    {
      entryDate: '2026-05-15',
      description: 'Hardware receipt',
      lines: [
        { accountId: expense.id, debit: '49.95' },
        { accountId: checking.id, credit: '49.95' },
      ],
    },
    undefined,
    admin
  );

  // Minimal valid PNG and PDF buffers
  const pngBytes = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  ]);
  const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n', 'utf8');
  const spoofedScript = Buffer.from('<svg><script>alert(1)</script></svg>', 'utf8');

  // Spoofed/unsupported file rejected with 400
  assert.throws(
    () =>
      ledger.addEntryAttachment(
        entry.id,
        { filename: 'evil.jpg', buffer: spoofedScript },
        undefined,
        admin
      ),
    (err) => err instanceof LedgerError && err.status === 400
  );

  // Read-only Viewer blocked from uploading (403)
  assert.throws(
    () =>
      ledger.addEntryAttachment(
        entry.id,
        { filename: 'scan.png', buffer: pngBytes },
        undefined,
        viewer
      ),
    (err) => err instanceof LedgerError && err.status === 403
  );

  // Clerk CAN attach a PNG receipt, stored on disk under db.attachmentsDir (no BLOB in SQLite)
  const attCols = db.prepare('PRAGMA table_info(entry_attachments)').all().map((c) => c.name);
  assert.ok(attCols.includes('storage_key'));
  assert.ok(!attCols.includes('data'));

  const attPng = ledger.addEntryAttachment(
    entry.id,
    { filename: '../../secret/bunnings.png', buffer: pngBytes },
    undefined,
    clerk
  );
  assert.equal(attPng.filename, 'bunnings.png');
  assert.equal(attPng.mimeType, 'image/png');
  assert.equal(attPng.sizeBytes, pngBytes.length);
  assert.equal(attPng.uploadedByUsername, 'clerk_att');
  assert.equal(attPng.sha256.length, 64);
  const pngDiskPath = path.join(db.attachmentsDir, attPng.storageKey);
  assert.equal(fs.existsSync(pngDiskPath), true);

  // Admin attaches a PDF receipt + a duplicate copy of the same PNG (deduplicates on disk)
  const attPdf = ledger.addEntryAttachment(
    entry.id,
    { filename: 'invoice-42.pdf', buffer: pdfBytes },
    undefined,
    admin
  );
  assert.equal(attPdf.mimeType, 'application/pdf');
  const pdfDiskPath = path.join(db.attachmentsDir, attPdf.storageKey);
  assert.equal(fs.existsSync(pdfDiskPath), true);

  const attPngDup = ledger.addEntryAttachment(
    entry.id,
    { filename: 'bunnings-copy.png', buffer: pngBytes },
    undefined,
    admin
  );
  assert.equal(attPngDup.storageKey, attPng.storageKey);

  // Exact binary round-trip from disk
  const fetchedPdf = ledger.getEntryAttachment(attPdf.id);
  assert.equal(Buffer.compare(fetchedPdf.data, pdfBytes), 0);

  // Lightweight metadata included on listJournalEntries and getAccountLedger
  const listed = ledger.listJournalEntries().find((e) => e.id === entry.id);
  assert.equal(listed.attachments.length, 3);
  assert.equal(listed.attachments[0].data, undefined);

  const accReg = ledger.getAccountLedger(expense.id);
  assert.equal(accReg.entries[0].attachments.length, 3);

  // Maker-checker: Clerk CANNOT delete attachment (403)
  assert.throws(
    () => ledger.deleteEntryAttachment(attPng.id, clerk),
    (err) => err instanceof LedgerError && err.status === 403
  );

  // Period lock blocks removing attachments from locked-period entries (423)
  ledger.setPeriodLock(undefined, { lockThroughDate: '2026-05-31' }, admin);
  assert.throws(
    () => ledger.deleteEntryAttachment(attPng.id, admin),
    (err) => err instanceof LedgerError && err.status === 423
  );

  // Unlocking allows Admin to remove attachments; disk file stays while dup references it, then cleans up when last ref is deleted
  ledger.setPeriodLock(undefined, { lockThroughDate: '' }, admin);
  const removed = ledger.deleteEntryAttachment(attPng.id, admin);
  assert.equal(removed.deletedId, attPng.id);
  assert.equal(fs.existsSync(pngDiskPath), true); // still referenced by attPngDup

  ledger.deleteEntryAttachment(attPngDup.id, admin);
  assert.equal(fs.existsSync(pngDiskPath), false); // unreferenced -> cleaned up from disk
  assert.equal(fs.existsSync(pdfDiskPath), true); // PDF still present
  assert.equal(ledger.listJournalEntries().find((e) => e.id === entry.id).attachments.length, 1);

  db.close();
});

test('receipt OCR parser extracts merchant, date, receipt number, itemized goods, and categorizes into sub-accounts and history', () => {
  const db = createDatabase(':memory:');
  const ledger = createLedger(db);
  const auth = createAuth(db);
  const admin = auth.listUsers()[0];

  const checking = ledger.listAccounts().find((a) => a.code === '1100');
  const groceries = ledger.createAccount({ code: '5100', name: 'Groceries', type: 'expense' });
  const fruitVeg = ledger.createAccount({
    code: '5101',
    name: 'Fruit & Veg',
    type: 'expense',
    parentAccountId: groceries.id,
  });
  const dairy = ledger.createAccount({
    code: '5102',
    name: 'Dairy',
    type: 'expense',
    parentAccountId: groceries.id,
  });
  const sweets = ledger.createAccount({
    code: '5103',
    name: 'Sweets & Snacks',
    type: 'expense',
    parentAccountId: groceries.id,
  });
  const bakery = ledger.createAccount({
    code: '5104',
    name: 'Bakery',
    type: 'expense',
    parentAccountId: groceries.id,
  });
  const hardware = ledger.createAccount({ code: '5200', name: 'Home & Hardware', type: 'expense' });
  const customFerments = ledger.createAccount({
    code: '5105',
    name: 'Health Tonics',
    type: 'expense',
    parentAccountId: groceries.id,
  });

  // Record a past itemized purchase so ledger history learns a custom item -> sub-account mapping
  ledger.createItemizedExpense(
    {
      entryDate: '2026-05-01',
      merchant: 'Woolworths',
      description: 'Previous shop',
      paidFromAccountId: checking.id,
      items: [
        {
          itemName: 'Zingy Kefir Shot',
          accountId: customFerments.id,
          quantity: 1,
          unitPrice: '5.50',
        },
      ],
    },
    undefined,
    admin
  );

  const accounts = ledger.listAccounts();
  const history = ledger.getCategorizationHistory();

  // 1. Realistic Australian supermarket receipt with weighted multi-line produce, dairy, sweets, inline qty, and member saving
  const woolworthsText = [
    'TAX INVOICE',
    'WOOLWORTHS SUPERMARKETS',
    'ABN 88 000 014 675',
    '123 George St Sydney NSW 2000',
    'Receipt #: WW-90421',
    'Date: 04/07/2026 14:32',
    'BANANAS CAVENDISH',
    '  1.250 kg @ $4.00/kg     5.00',
    'FULL CREAM MILK 2L       $3.40',
    'TIM TAM ORIGINAL 200G     4.50 *',
    '2 x Sourdough Loaf       11.00',
    'ZINGY KEFIR SHOT          5.50',
    'MEMBER SAVING            -1.50',
    'SUBTOTAL                 27.90',
    'GST INCLUDED IN TOTAL     0.41',
    'TOTAL AUD                27.90',
    'EFTPOS DEBIT             27.90',
    'APPROVED',
  ].join('\n');

  const parsedAu = parseReceiptOcr({
    rawText: woolworthsText,
    accounts,
    history,
    dateFormat: 'DMY',
  });

  assert.equal(parsedAu.merchant, 'Woolworths');
  assert.equal(parsedAu.receiptDate, '2026-07-04'); // DMY -> 4 July 2026
  assert.equal(parsedAu.receiptNumber, 'WW-90421');
  assert.equal(parsedAu.detectedTotalCents, 2790);
  assert.equal(parsedAu.itemsSumCents, 2790);
  assert.equal(parsedAu.totalMatches, true);
  assert.equal(parsedAu.items.length, 6);

  // Verify itemization & automatic hierarchical sub-account classification
  const bananas = parsedAu.items[0];
  assert.match(bananas.itemName, /Bananas Cavendish/i);
  assert.equal(bananas.quantity, 1.25);
  assert.equal(bananas.unitPriceCents, 400);
  assert.equal(bananas.lineTotalCents, 500);
  assert.equal(bananas.suggestedAccountId, fruitVeg.id);

  const milk = parsedAu.items[1];
  assert.equal(milk.lineTotalCents, 340);
  assert.equal(milk.suggestedAccountId, dairy.id);

  const timtam = parsedAu.items[2];
  assert.equal(timtam.lineTotalCents, 450);
  assert.equal(timtam.suggestedAccountId, sweets.id);

  const bread = parsedAu.items[3];
  assert.equal(bread.itemName, 'Sourdough Loaf');
  assert.equal(bread.quantity, 2);
  assert.equal(bread.unitPriceCents, 550);
  assert.equal(bread.suggestedAccountId, bakery.id);

  // Learned from user's own past receipt history!
  const kefir = parsedAu.items[4];
  assert.equal(kefir.suggestedAccountId, customFerments.id);
  assert.match(kefir.matchReason, /past receipts/i);

  // Negative discount line preserved
  const discount = parsedAu.items[5];
  assert.equal(discount.lineTotalCents, -150);

  // 2. MDY date preference resolves ambiguous 04/07/2026 as April 7
  const parsedUs = parseReceiptOcr({
    rawText: woolworthsText,
    accounts,
    history,
    dateFormat: 'MDY',
  });
  assert.equal(parsedUs.receiptDate, '2026-04-07');

  // 3. Hardware store merchant categorization & independent local merchant header heuristic
  const bunningsParsed = parseReceiptOcr({
    rawText: [
      'TAX INVOICE',
      'BUNNINGS WAREHOUSE',
      '29 Nov 2026',
      'EXP 08/28',
      'Dulux Wash & Wear 4L    78.00',
      'TOTAL                   78.00',
    ].join('\n'),
    accounts,
    dateFormat: 'DMY',
  });
  assert.equal(bunningsParsed.merchant, 'Bunnings');
  assert.equal(bunningsParsed.receiptDate, '2026-11-29');
  assert.equal(bunningsParsed.merchantSuggestedAccountId, hardware.id);
  assert.equal(bunningsParsed.items[0].suggestedAccountId, hardware.id);

  // 4. 2D bounding-box visual row reconstruction pairs slightly misaligned item name + price
  const rows = reconstructVisualRows([
    { text: 'ORGANIC APPLES', x: 0.05, y: 0.20, width: 0.4, height: 0.03, page: 1, confidence: 0.98 },
    { text: '$6.20', x: 0.78, y: 0.205, width: 0.14, height: 0.03, page: 1, confidence: 0.99 },
    { text: 'GREEK YOGHURT', x: 0.05, y: 0.26, width: 0.38, height: 0.03, page: 1, confidence: 0.97 },
    { text: '$5.80', x: 0.78, y: 0.258, width: 0.14, height: 0.03, page: 1, confidence: 0.99 },
  ]);
  assert.equal(rows.length, 2);
  assert.match(rows[0].text, /^ORGANIC APPLES\s+\$6\.20$/);
  assert.match(rows[1].text, /^GREEK YOGHURT\s+\$5\.80$/);

  db.close();
});

test('local OCR engine extracts text end-to-end from a real PDF receipt and parses items accurately', async () => {
  const db = createDatabase(':memory:');
  const ledger = createLedger(db);
  const groceries = ledger.createAccount({ code: '5100', name: 'Groceries', type: 'expense' });
  const fruitVeg = ledger.createAccount({
    code: '5101',
    name: 'Fruit & Veg',
    type: 'expense',
    parentAccountId: groceries.id,
  });
  const dairy = ledger.createAccount({
    code: '5102',
    name: 'Dairy',
    type: 'expense',
    parentAccountId: groceries.id,
  });

  // Build a real, valid minimal PDF receipt with Helvetica text stream
  const receiptLines = [
    'COLES SUPERMARKETS',
    'Receipt #: CL-5510',
    'Date: 29/11/2026',
    'Hass Avocados 2pk        6.00',
    'A2 Full Cream Milk 2L    5.20',
    'TOTAL                   11.20',
  ];
  let contentStream = 'BT\n/F1 12 Tf\n';
  receiptLines.forEach((line, idx) => {
    const y = 740 - idx * 20;
    const escaped = line.replace(/([()\\])/g, '\\$1');
    contentStream += `1 0 0 1 50 ${y} Tm (${escaped}) Tj\n`;
  });
  contentStream += 'ET\n';

  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(contentStream, 'utf8')} >>\nstream\n${contentStream}endstream\nendobj\n`,
  ];

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj;
  }
  const xrefPos = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;

  const pdfBuffer = Buffer.from(pdf, 'utf8');
  const ocr = await extractTextFromReceiptBuffer({
    buffer: pdfBuffer,
    mimeType: 'application/pdf',
  });
  assert.ok(['pdftotext', 'apple-vision', 'tesseract'].includes(ocr.engine));
  assert.match(ocr.rawText, /COLES SUPERMARKETS/i);

  const parsed = parseReceiptOcr({
    rawText: ocr.rawText,
    rows: ocr.rows,
    accounts: ledger.listAccounts(),
    dateFormat: 'DMY',
  });

  assert.equal(parsed.merchant, 'Coles');
  assert.equal(parsed.receiptDate, '2026-11-29');
  assert.equal(parsed.receiptNumber, 'CL-5510');
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.items[0].suggestedAccountId, fruitVeg.id);
  assert.equal(parsed.items[1].suggestedAccountId, dairy.id);
  assert.equal(parsed.totalMatches, true);
  assert.equal(parsed.detectedTotalCents, 1120);

  db.close();
});

test('Phase 1 account taxonomy, contra-account math, archiving, and cost center tags work end-to-end', () => {
  const db = createDatabase(':memory:');
  const ledger = createLedger(db);
  const auth = createAuth(db);
  const admin = auth.listUsers()[0];

  const initialAccounts = ledger.listAccounts();
  const cash = initialAccounts.find((a) => a.code === '1000');
  const equity = initialAccounts.find((a) => a.code === '3000');
  const sales = initialAccounts.find((a) => a.code === '4000');
  const retained = initialAccounts.find((a) => a.code === '3200');

  // 1. Default taxonomy metadata
  assert.equal(cash.subtype, 'cash_bank');
  assert.equal(cash.cashFlowBucket, 'cash');
  assert.equal(cash.normalSide, 'debit');
  assert.equal(cash.isContra, false);
  assert.equal(cash.isActive, true);
  assert.equal(retained.subtype, 'retained_earnings');
  assert.equal(retained.cashFlowBucket, 'none');

  // 2. PP&E parent with Equipment + Contra-Asset Accumulated Depreciation + Non-Cash Depreciation Expense
  const ppe = ledger.createAccount({
    code: '1500',
    name: 'Property, Plant & Equipment',
    type: 'asset',
    subtype: 'ppe',
  });
  assert.equal(ppe.cashFlowBucket, 'investing');

  const equipment = ledger.createAccount({
    code: '1510',
    name: 'Equipment',
    type: 'asset',
    subtype: 'ppe',
    parentAccountId: ppe.id,
  });
  const accumDepr = ledger.createAccount({
    code: '1590',
    name: 'Accumulated Depreciation',
    type: 'asset',
    subtype: 'ppe',
    isContra: true,
    parentAccountId: ppe.id,
  });
  assert.equal(accumDepr.isContra, true);
  assert.equal(accumDepr.normalSide, 'credit');

  const deprExp = ledger.createAccount({
    code: '5900',
    name: 'Depreciation Expense',
    type: 'expense',
    subtype: 'operating_expense',
    isNonCash: true,
  });
  assert.equal(deprExp.isNonCash, true);

  // Contra-Income (Sales Discounts) & Contra-Equity (Owner Draws)
  const salesDiscounts = ledger.createAccount({
    code: '4050',
    name: 'Sales Discounts',
    type: 'income',
    subtype: 'operating_revenue',
    isContra: true,
  });
  assert.equal(salesDiscounts.normalSide, 'debit');

  const ownerDraws = ledger.createAccount({
    code: '3100',
    name: 'Owner Draws',
    type: 'equity',
    subtype: 'dividends_draws',
  });
  assert.equal(ownerDraws.isContra, true);
  assert.equal(ownerDraws.normalSide, 'debit');
  assert.equal(ownerDraws.isTemporary, true);

  // Fund cash & buy equipment ($10,000), record $1,000 depreciation, $500 sale with $50 discount, $200 draw
  ledger.createJournalEntry(
    {
      entryDate: '2026-01-01',
      description: 'Owner capital',
      lines: [
        { accountId: cash.id, debit: '12000.00' },
        { accountId: equity.id, credit: '12000.00' },
      ],
    },
    undefined,
    admin
  );
  ledger.createJournalEntry(
    {
      entryDate: '2026-01-02',
      description: 'Purchase equipment',
      lines: [
        { accountId: equipment.id, debit: '10000.00' },
        { accountId: cash.id, credit: '10000.00' },
      ],
    },
    undefined,
    admin
  );
  ledger.createJournalEntry(
    {
      entryDate: '2026-01-31',
      description: 'Monthly depreciation',
      lines: [
        { accountId: deprExp.id, debit: '1000.00' },
        { accountId: accumDepr.id, credit: '1000.00' },
      ],
    },
    undefined,
    admin
  );
  ledger.createJournalEntry(
    {
      entryDate: '2026-02-01',
      description: 'Cash sale with discount',
      lines: [
        { accountId: cash.id, debit: '450.00' },
        { accountId: salesDiscounts.id, debit: '50.00' },
        { accountId: sales.id, credit: '500.00' },
      ],
    },
    undefined,
    admin
  );
  ledger.createJournalEntry(
    {
      entryDate: '2026-02-05',
      description: 'Owner draw',
      lines: [
        { accountId: ownerDraws.id, debit: '200.00' },
        { accountId: cash.id, credit: '200.00' },
      ],
    },
    undefined,
    admin
  );

  const summary = ledger.getSummary();
  const ppeAfter = summary.accounts.find((a) => a.id === ppe.id);
  const accumAfter = summary.accounts.find((a) => a.id === accumDepr.id);
  assert.equal(accumAfter.balanceCents, 100000); // $1,000 credit-normal
  assert.equal(accumAfter.categorySignedBalanceCents, -100000); // reduces Assets
  assert.equal(ppeAfter.rollupBalanceCents, 900000); // Net PP&E = $10,000 - $1,000 = $9,000

  // Cash: 12000 - 10000 + 450 - 200 = 2250; Net PP&E: 9000 -> Total Assets = 11250
  assert.equal(summary.totals.assetsCents, 1125000);
  // Equity: 12000 - 200 draw = 11800; Net Income: (500 - 50) - 1000 = -550 -> 11800 - 550 = 11250
  assert.equal(summary.totals.equityCents, 1180000);
  assert.equal(summary.totals.incomeCents, 45000);
  assert.equal(summary.totals.expensesCents, 100000);
  assert.equal(summary.totals.netIncomeCents, -55000);
  assert.equal(summary.totals.isTrialBalanceBalanced, true);
  assert.equal(summary.totals.isAccountingEquationBalanced, true);

  // 3. Soft-Archiving rules
  // Cannot archive parent while children are active
  assert.throws(
    () => ledger.updateAccount(ppe.id, { isActive: false }),
    (err) => err instanceof LedgerError && err.status === 409
  );
  // Can archive a used account (unlike delete)
  const archivedDepr = ledger.updateAccount(deprExp.id, { isActive: false });
  assert.equal(archivedDepr.isActive, false);
  // Posting to archived account is blocked
  assert.throws(
    () =>
      ledger.createJournalEntry(
        {
          entryDate: '2026-02-28',
          description: 'Blocked posting',
          lines: [
            { accountId: deprExp.id, debit: '100.00' },
            { accountId: accumDepr.id, credit: '100.00' },
          ],
        },
        undefined,
        admin
      ),
    (err) => err instanceof LedgerError && err.status === 400
  );
  // Restoring re-enables posting
  const restoredDepr = ledger.updateAccount(deprExp.id, { isActive: true });
  assert.equal(restoredDepr.isActive, true);

  // 4. Cost Centers / Tags (departments)
  const deptHome = ledger.createDepartment({ code: 'HOME', name: 'Household', description: 'Home costs' });
  assert.equal(deptHome.isActive, true);
  assert.equal(deptHome.usageCount, 0);

  const taggedEntry = ledger.createItemizedExpense(
    {
      entryDate: '2026-02-10',
      merchant: 'Woolworths',
      description: 'Tagged groceries',
      paidFromAccountId: cash.id,
      departmentId: deptHome.id,
      items: [
        { itemName: 'Milk', accountId: ledger.listAccounts().find((a) => a.code === '5000').id, quantity: 1, unitPrice: '4.00' },
      ],
    },
    undefined,
    admin
  );
  const expLine = taggedEntry.lines.find((l) => l.debitCents > 0);
  assert.equal(expLine.departmentId, deptHome.id);
  assert.equal(expLine.departmentName, 'Household');

  // Reversal preserves department_id
  const { reversalEntry } = ledger.voidJournalEntry(taggedEntry.id, { reason: 'Test void' }, undefined, admin);
  const revLine = reversalEntry.lines.find((l) => l.creditCents > 0);
  assert.equal(revLine.departmentId, deptHome.id);

  // Used tag cannot be deleted, but can be archived and then blocks new postings
  assert.throws(
    () => ledger.deleteDepartment(deptHome.id),
    (err) => err instanceof LedgerError && err.status === 409
  );
  const archivedDept = ledger.updateDepartment(deptHome.id, { isActive: false });
  assert.equal(archivedDept.isActive, false);
  assert.throws(
    () =>
      ledger.createJournalEntry(
        {
          entryDate: '2026-02-12',
          description: 'Blocked archived tag',
          lines: [
            { accountId: deprExp.id, debit: '10.00', departmentId: deptHome.id },
            { accountId: cash.id, credit: '10.00' },
          ],
        },
        undefined,
        admin
      ),
    (err) => err instanceof LedgerError && err.status === 400
  );

  // Unused tag can be deleted cleanly
  const unusedDept = ledger.createDepartment({ name: 'Temp Project' });
  const deletedDept = ledger.deleteDepartment(unusedDept.id);
  assert.equal(deletedDept.deletedId, unusedDept.id);

  db.close();
});

test('Phase 2 financial statements (Balance Sheet, Income Statement, Indirect Cash Flow, Equity, As-Of Trial Balance) satisfy all GAAP invariants', () => {
  const db = createDatabase(':memory:');
  const ledger = createLedger(db);
  const reports = createReports(db, ledger);
  const auth = createAuth(db);
  const admin = auth.listUsers()[0];

  const initial = ledger.listAccounts();
  const cash = initial.find((a) => a.code === '1000');
  const ap = initial.find((a) => a.code === '2100');
  const equity = initial.find((a) => a.code === '3000');
  const sales = initial.find((a) => a.code === '4000');
  const genExp = initial.find((a) => a.code === '5000');

  // Create classified accounts spanning every Balance Sheet, Income Statement & Cash Flow bucket
  const ar = ledger.createAccount({ code: '1150', name: 'Accounts Receivable', type: 'asset', subtype: 'current_asset' });
  const equipment = ledger.createAccount({ code: '1510', name: 'Equipment', type: 'asset', subtype: 'ppe' });
  const accumDepr = ledger.createAccount({
    code: '1590',
    name: 'Accumulated Depreciation',
    type: 'asset',
    subtype: 'ppe',
    isContra: true,
  });
  const shortLoan = ledger.createAccount({
    code: '2200',
    name: 'Short-Term Loan Payable',
    type: 'liability',
    subtype: 'short_term_debt',
  });
  const ownerDraws = ledger.createAccount({
    code: '3100',
    name: 'Owner Draws',
    type: 'equity',
    subtype: 'dividends_draws',
  });
  const salesDiscounts = ledger.createAccount({
    code: '4050',
    name: 'Sales Discounts',
    type: 'income',
    subtype: 'operating_revenue',
    isContra: true,
  });
  const interestInc = ledger.createAccount({
    code: '4900',
    name: 'Interest Income',
    type: 'income',
    subtype: 'non_operating_revenue',
  });
  const cogs = ledger.createAccount({ code: '5050', name: 'Cost of Goods Sold', type: 'expense', subtype: 'cogs' });
  const deprExp = ledger.createAccount({
    code: '5900',
    name: 'Depreciation Expense',
    type: 'expense',
    subtype: 'operating_expense',
    isNonCash: true,
  });
  const interestExp = ledger.createAccount({
    code: '5950',
    name: 'Interest Expense',
    type: 'expense',
    subtype: 'non_operating_expense',
  });

  const deptOps = ledger.createDepartment({ code: 'OPS', name: 'Operations' });

  // Jan 2026: Capital, Equipment, Short-Term Loan, Non-Cash Equipment-for-Equity Exchange, and Operations
  ledger.createJournalEntry(
    {
      entryDate: '2026-01-01',
      description: 'Owner capital contribution',
      lines: [
        { accountId: cash.id, debit: '12000.00' },
        { accountId: equity.id, credit: '12000.00' },
      ],
    },
    undefined,
    admin
  );
  ledger.createJournalEntry(
    {
      entryDate: '2026-01-02',
      description: 'Buy equipment for cash',
      lines: [
        { accountId: equipment.id, debit: '10000.00' },
        { accountId: cash.id, credit: '10000.00' },
      ],
    },
    undefined,
    admin
  );
  ledger.createJournalEntry(
    {
      entryDate: '2026-01-05',
      description: 'Short-term bank loan',
      lines: [
        { accountId: cash.id, debit: '2000.00' },
        { accountId: shortLoan.id, credit: '2000.00' },
      ],
    },
    undefined,
    admin
  );
  // Pure non-cash Investing <-> Financing exchange (disclosed in Supplemental, excluded from CFI/CFF)
  ledger.createJournalEntry(
    {
      entryDate: '2026-01-06',
      description: 'Acquire equipment by issuing equity',
      lines: [
        { accountId: equipment.id, debit: '3000.00' },
        { accountId: equity.id, credit: '3000.00' },
      ],
    },
    undefined,
    admin
  );
  // Credit sale $1,000 + Cash sale $500 less $50 discount = $450 + COGS $300 paid cash
  ledger.createJournalEntry(
    {
      entryDate: '2026-01-10',
      description: 'Credit service sale',
      lines: [
        { accountId: ar.id, debit: '1000.00' },
        { accountId: sales.id, credit: '1000.00', departmentId: deptOps.id },
      ],
    },
    undefined,
    admin
  );
  ledger.createJournalEntry(
    {
      entryDate: '2026-01-15',
      description: 'Cash sale with discount',
      lines: [
        { accountId: cash.id, debit: '450.00' },
        { accountId: salesDiscounts.id, debit: '50.00' },
        { accountId: sales.id, credit: '500.00' },
      ],
    },
    undefined,
    admin
  );
  ledger.createJournalEntry(
    {
      entryDate: '2026-01-16',
      description: 'Inventory COGS paid cash',
      lines: [
        { accountId: cogs.id, debit: '300.00', departmentId: deptOps.id },
        { accountId: cash.id, credit: '300.00' },
      ],
    },
    undefined,
    admin
  );
  // Unpaid vendor bill $200, Interest Income $40, Interest Expense $60 (cash), Depreciation $1,000, Owner Draw $200
  ledger.createJournalEntry(
    {
      entryDate: '2026-01-20',
      description: 'Unpaid utility bill',
      lines: [
        { accountId: genExp.id, debit: '200.00' },
        { accountId: ap.id, credit: '200.00' },
      ],
    },
    undefined,
    admin
  );
  ledger.createJournalEntry(
    {
      entryDate: '2026-01-25',
      description: 'Bank interest earned',
      lines: [
        { accountId: cash.id, debit: '40.00' },
        { accountId: interestInc.id, credit: '40.00' },
      ],
    },
    undefined,
    admin
  );
  ledger.createJournalEntry(
    {
      entryDate: '2026-01-26',
      description: 'Loan interest paid',
      lines: [
        { accountId: interestExp.id, debit: '60.00' },
        { accountId: cash.id, credit: '60.00' },
      ],
    },
    undefined,
    admin
  );
  ledger.createJournalEntry(
    {
      entryDate: '2026-01-31',
      description: 'Monthly depreciation',
      lines: [
        { accountId: deprExp.id, debit: '1000.00' },
        { accountId: accumDepr.id, credit: '1000.00' },
      ],
    },
    undefined,
    admin
  );
  ledger.createJournalEntry(
    {
      entryDate: '2026-01-31',
      description: 'Owner draw',
      lines: [
        { accountId: ownerDraws.id, debit: '200.00' },
        { accountId: cash.id, credit: '200.00' },
      ],
    },
    undefined,
    admin
  );

  // 1. Classified Balance Sheet (Interim, before year-end close) + Comparative vs Jan 5
  const bs = reports.getBalanceSheet(undefined, { asOf: '2026-01-31', compareAsOf: '2026-01-05' });
  assert.equal(bs.totals.isBalanced, true);
  // Cash: 12000 - 10000 + 2000 + 450 - 300 + 40 - 60 - 200 = 3930; AR = 1000 -> Current Assets = 4930
  assert.equal(bs.totals.currentAssetsCents, 493000);
  // Net PP&E: 10000 + 3000 - 1000 = 12000
  assert.equal(bs.sections.ppe.totalCents, 1200000);
  assert.equal(bs.totals.totalAssetsCents, 1693000);
  // Current Liabilities: Short-Term Loan 2000 + AP 200 = 2200
  assert.equal(bs.totals.currentLiabilitiesCents, 220000);
  // Working Capital = 4930 - 2200 = 2730
  assert.equal(bs.totals.workingCapitalCents, 273000);
  assert.equal(bs.totals.totalLiabilitiesAndEquityCents, bs.totals.totalAssetsCents);
  assert.ok(bs.compareTotals !== null);
  assert.equal(bs.compareTotals.totalAssetsCents, 1400000);

  // 2. Income Statement: Multi-Step vs Single-Step + Tag filter
  const isMulti = reports.getIncomeStatement(undefined, {
    startDate: '2026-01-01',
    endDate: '2026-01-31',
    format: 'multi',
  });
  const isSingle = reports.getIncomeStatement(undefined, {
    startDate: '2026-01-01',
    endDate: '2026-01-31',
    format: 'single',
  });
  // Net Operating Revenue = 1000 + 500 - 50 = 1450; COGS = 300 -> Gross Profit = 1150
  assert.equal(isMulti.totals.totalOperatingRevenueCents, 145000);
  assert.equal(isMulti.totals.totalCogsCents, 30000);
  assert.equal(isMulti.totals.grossProfitCents, 115000);
  // Operating Expenses = 200 + 1000 = 1200 -> Operating Income = -50
  assert.equal(isMulti.totals.operatingIncomeCents, -5000);
  // Non-op +40 - 60 = -20 -> Net Income = -70
  assert.equal(isMulti.totals.netIncomeCents, -7000);
  assert.equal(isSingle.totals.netIncomeCents, isMulti.totals.netIncomeCents);

  // Tag filter (Operations): Sales $1,000 - COGS $300 = $700
  const isOps = reports.getIncomeStatement(undefined, {
    startDate: '2026-01-01',
    endDate: '2026-01-31',
    departmentId: deptOps.id,
  });
  assert.equal(isOps.totals.netIncomeCents, 70000);

  // 3. Indirect Cash Flow Statement
  const cf = reports.getCashFlowStatement(undefined, {
    startDate: '2026-01-01',
    endDate: '2026-01-31',
  });
  assert.equal(cf.reconciliation.isReconciled, true);
  assert.equal(cf.reconciliation.beginningCashCents, 0);
  assert.equal(cf.reconciliation.endingCashCents, 393000);
  // Operating: NI (-70) + Depr (+1000) - ΔAR (-1000) + ΔAP (+200) = +130
  assert.equal(cf.operating.totalCents, 13000);
  // Investing: Cash equipment purchase (-10000); non-cash $3,000 exchange excluded!
  assert.equal(cf.investing.totalCents, -1000000);
  // Financing: Cash owner capital (+12000) + Short-term loan (+2000) - Owner draw (-200) = +13800
  assert.equal(cf.financing.totalCents, 1380000);
  assert.equal(cf.operating.totalCents + cf.investing.totalCents + cf.financing.totalCents, 393000);
  // Supplemental disclosures
  assert.equal(cf.supplemental.cashPaidForInterestCents, 6000);
  assert.equal(cf.supplemental.nonCashInvestingFinancing.length, 1);
  assert.equal(cf.supplemental.nonCashInvestingFinancing[0].amountCents, 300000);

  // 4. Statement of Equity matches Balance Sheet Total Equity
  const eq = reports.getEquityStatement(undefined, {
    startDate: '2026-01-01',
    endDate: '2026-01-31',
  });
  assert.equal(eq.totals.beginningEquityCents, 0);
  assert.equal(eq.totals.netIncomeCents, -7000);
  // Ending Equity: 12000 + 3000 - 200 draw - 70 net loss = 14730
  assert.equal(eq.totals.endingEquityCents, bs.totals.totalEquityCents);
  assert.equal(eq.totals.endingEquityCents, 1473000);

  // 5. As-Of Trial Balance: Adjusted vs Post-Closing after Year-End Close
  ledger.closeFiscalYear(undefined, { periodEnd: '2026-12-31', description: 'Close FY 2026' }, admin);
  const tbPost = reports.getTrialBalance(undefined, { asOf: '2026-12-31', mode: 'post_closing' });
  const tbAdj = reports.getTrialBalance(undefined, { asOf: '2026-12-31', mode: 'adjusted' });
  assert.equal(tbPost.totals.isBalanced, true);
  assert.equal(tbAdj.totals.isBalanced, true);
  // Post-closing: temporary Sales account has net 0 balance
  const postSales = tbPost.rows.find((r) => r.accountId === sales.id);
  assert.equal(postSales ? postSales.netCreditCents : 0, 0);
  // Income Statement for 2026 still shows exact -$70 Net Income even after closing entry!
  const isAfterClose = reports.getIncomeStatement(undefined, {
    startDate: '2026-01-01',
    endDate: '2026-12-31',
  });
  assert.equal(isAfterClose.totals.netIncomeCents, -7000);
  // Balance Sheet post-close stays balanced with zero unclosed net income
  const bsPostClose = reports.getBalanceSheet(undefined, { asOf: '2026-12-31' });
  assert.equal(bsPostClose.totals.isBalanced, true);
  assert.equal(bsPostClose.totals.totalEquityCents, 1473000);

  db.close();
});

test('Phase 3 bank & credit card reconciliation, CSV/OFX import, bank-fee adjustments, void protection, and reopen work end-to-end', () => {
  const db = createDatabase(':memory:');
  const ledger = createLedger(db);
  const rec = createReconciliation(db, ledger);
  const auth = createAuth(db);
  const admin = auth.listUsers()[0];

  const initial = ledger.listAccounts();
  const checking = initial.find((a) => a.code === '1100');
  const card = initial.find((a) => a.code === '2000');
  const equity = initial.find((a) => a.code === '3000');
  const sales = initial.find((a) => a.code === '4000');
  const expense = initial.find((a) => a.code === '5000');
  const bankFees = ledger.createAccount({ code: '5400', name: 'Bank Fees Expense', type: 'expense' });

  // Checking transactions for Nov 2026:
  // 1) Deposit $1,000 (cleared on bank stmt)
  const dep1 = ledger.createJournalEntry(
    {
      entryDate: '2026-11-01',
      description: 'Client payment',
      lines: [
        { accountId: checking.id, debit: '1000.00' },
        { accountId: sales.id, credit: '1000.00' },
      ],
    },
    undefined,
    admin
  );
  // 2) Check #101 $250 (cleared on bank stmt)
  ledger.createJournalEntry(
    {
      entryDate: '2026-11-10',
      description: 'Check #101 Supplies',
      lines: [
        { accountId: expense.id, debit: '250.00' },
        { accountId: checking.id, credit: '250.00' },
      ],
    },
    undefined,
    admin
  );
  // 3) Check #102 $120 (outstanding check - NOT yet on bank stmt)
  ledger.createJournalEntry(
    {
      entryDate: '2026-11-28',
      description: 'Check #102 Vendor',
      lines: [
        { accountId: expense.id, debit: '120.00' },
        { accountId: checking.id, credit: '120.00' },
      ],
    },
    undefined,
    admin
  );
  // 4) Deposit in transit $300 (NOT yet on bank stmt)
  ledger.createJournalEntry(
    {
      entryDate: '2026-11-30',
      description: 'Late month deposit',
      lines: [
        { accountId: checking.id, debit: '300.00' },
        { accountId: sales.id, credit: '300.00' },
      ],
    },
    undefined,
    admin
  );

  // Bank statement shows ending balance $716.00 ($1,000 - $250 - $34 bank fee not yet in GL)
  const started = rec.startOrUpdateReconciliation(
    {
      accountId: checking.id,
      statementDate: '2026-11-30',
      statementEndingBalance: '716.00',
      notes: 'Nov 2026 checking statement',
    },
    undefined,
    admin
  );
  assert.equal(started.summary.beginningBalanceCents, 0);
  assert.equal(started.summary.differenceCents, 71600);
  assert.equal(started.lines.length, 4);

  // Cannot finish while difference != 0
  assert.throws(
    () => rec.completeReconciliation(started.reconciliation.id, undefined, admin),
    (err) => err instanceof LedgerError && err.status === 400
  );

  // Import CSV bank statement: 2 match GL lines (auto-cleared), 1 unmatched ($34 bank fee)
  const csvContent = [
    'Date,Description,Amount',
    '02/11/2026,CLIENT PAYMENT,1000.00',
    '11/11/2026,CHECK 101,-250.00',
    '30/11/2026,MONTHLY BANK FEE,-34.00',
  ].join('\n');

  const imported = rec.importAndMatchStatement(
    started.reconciliation.id,
    { content: csvContent, dateFormat: 'DMY', autoClear: true },
    undefined,
    admin
  );
  assert.equal(imported.format, 'csv');
  assert.equal(imported.totalImported, 3);
  assert.equal(imported.matchedCount, 2);
  assert.equal(imported.unmatchedCount, 1);
  assert.equal(imported.unmatched[0].amountCents, -3400);
  assert.equal(imported.workspace.summary.clearedBalanceCents, 75000); // 1000 - 250
  assert.equal(imported.workspace.summary.differenceCents, -3400); // 716 - 750 = -34

  // Post missing $34 bank service charge -> auto-clears and brings difference to $0.00!
  const adj = rec.postReconciliationAdjustment(
    started.reconciliation.id,
    {
      entryDate: '2026-11-30',
      direction: 'decrease',
      amount: '34.00',
      offsetAccountId: bankFees.id,
      description: 'Monthly bank fee',
    },
    undefined,
    admin
  );
  assert.equal(adj.workspace.summary.differenceCents, 0);
  assert.equal(adj.workspace.summary.isReadyToFinish, true);
  assert.equal(adj.workspace.summary.depositsInTransitCents, 30000);
  assert.equal(adj.workspace.summary.outstandingPaymentsCents, 12000);
  // Adjusted Bank Balance ($716 + $300 - $120 = $896) === Book Balance as of Nov 30 ($896)!
  assert.equal(adj.workspace.summary.adjustedBankBalanceCents, 89600);
  assert.equal(adj.workspace.summary.bookBalanceAsOfStatementCents, 89600);

  // Reimporting recognises all three cleared entries, including the posted fee.
  const reimported = rec.importAndMatchStatement(
    started.reconciliation.id,
    { content: csvContent, dateFormat: 'DMY', autoClear: true },
    undefined,
    admin
  );
  assert.equal(reimported.matchedCount, 3);
  assert.equal(reimported.unmatchedCount, 0);

  // Finish reconciliation
  const finished = rec.completeReconciliation(started.reconciliation.id, undefined, admin);
  assert.equal(finished.reconciliation.status, 'completed');
  assert.equal(finished.summary.clearedCount, 3);

  // Reconciled entry is protected against voiding (409)
  assert.throws(
    () => ledger.voidJournalEntry(dep1.id, { reason: 'Try void reconciled' }, undefined, admin),
    (err) => err instanceof LedgerError && err.status === 409
  );

  // Account ledger reports isReconciled flags accurately
  const accReg = ledger.getAccountLedger(checking.id);
  const reconciledCount = accReg.entries.filter((e) => e.isReconciled).length;
  assert.equal(reconciledCount, 3);

  // Next month reconciliation starts with beginningBalanceCents === 71600
  const listAfter = rec.listReconciliations(checking.id);
  assert.equal(listAfter.lastEndingBalanceCents, 71600);
  assert.equal(listAfter.history.length, 1);

  // Period lock blocks reopening (423); unlocking allows reopening (journal.void)
  ledger.setPeriodLock(undefined, { lockThroughDate: '2026-11-30' }, admin);
  assert.throws(
    () => rec.reopenReconciliation(finished.reconciliation.id, undefined, admin),
    (err) => err instanceof LedgerError && err.status === 423
  );
  ledger.setPeriodLock(undefined, { lockThroughDate: '' }, admin);
  const reopened = rec.reopenReconciliation(finished.reconciliation.id, undefined, admin);
  assert.equal(reopened.reconciliation.status, 'in_progress');

  // OFX statement parser + Credit Card (credit-normal) reconciliation
  const ofxSample = `
    <OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
      <STMTTRN><DTPOSTED>20261115120000<TRNAMT>-85.50<FITID>CC1<NAME>WOOLWORTHS</STMTTRN>
      <STMTTRN><DTPOSTED>20261120120000<TRNAMT>50.00<FITID>CC2<NAME>CARD PAYMENT</STMTTRN>
    </BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>
  `;
  const parsedOfx = parseBankStatement(ofxSample, { invertSign: true });
  assert.equal(parsedOfx.format, 'ofx');
  assert.equal(parsedOfx.transactions.length, 2);
  assert.equal(parsedOfx.transactions[0].amountCents, 8550); // charge increases credit card liability
  assert.equal(parsedOfx.transactions[1].amountCents, -5000); // payment reduces liability

  ledger.createJournalEntry(
    {
      entryDate: '2026-11-15',
      description: 'Woolworths groceries',
      lines: [
        { accountId: expense.id, debit: '85.50' },
        { accountId: card.id, credit: '85.50' },
      ],
    },
    undefined,
    admin
  );
  ledger.createJournalEntry(
    {
      entryDate: '2026-11-20',
      description: 'Credit card payment',
      lines: [
        { accountId: card.id, debit: '50.00' },
        { accountId: equity.id, credit: '50.00' },
      ],
    },
    undefined,
    admin
  );

  const ccStart = rec.startOrUpdateReconciliation(
    { accountId: card.id, statementDate: '2026-11-30', statementEndingBalance: '35.50' },
    undefined,
    admin
  );
  const ccImp = rec.importAndMatchStatement(
    ccStart.reconciliation.id,
    { content: ofxSample, autoClear: true },
    undefined,
    admin
  );
  assert.equal(ccImp.matchedCount, 2);
  assert.equal(ccImp.workspace.summary.differenceCents, 0);
  const ccDone = rec.completeReconciliation(ccStart.reconciliation.id, undefined, admin);
  assert.equal(ccDone.reconciliation.status, 'completed');

  db.close();
});

test('Phase 4 budgeting, hierarchical sub-account roll-ups, variance analysis, and copy-from-prior-year work end-to-end', () => {
  const db = createDatabase(':memory:');
  const ledger = createLedger(db);
  const budgets = createBudgets(db, ledger);
  const auth = createAuth(db);
  const admin = auth.listUsers()[0];
  const viewer = auth.createUser({
    username: 'budget_viewer',
    givenName: 'View',
    familyName: 'Only',
    password: 'password123',
    role: 'viewer',
  });

  const initial = ledger.listAccounts();
  const cash = initial.find((a) => a.code === '1000');
  const sales = initial.find((a) => a.code === '4000');

  const groceries = ledger.createAccount({ code: '5100', name: 'Groceries', type: 'expense' });
  const fruitVeg = ledger.createAccount({
    code: '5101',
    name: 'Fruit & Veg',
    type: 'expense',
    parentAccountId: groceries.id,
  });
  const sweets = ledger.createAccount({
    code: '5102',
    name: 'Sweets',
    type: 'expense',
    parentAccountId: groceries.id,
  });

  // Viewer cannot create budgets (403)
  assert.throws(
    () => budgets.createBudget({ name: 'Blocked', fiscalYear: 2026 }, undefined, viewer),
    (err) => err instanceof LedgerError && err.status === 403
  );

  // Create 2026 budget and set January targets
  const created = budgets.createBudget(
    { name: '2026 Household Budget', fiscalYear: 2026, notes: 'Diet & grocery targets' },
    undefined,
    admin
  );
  budgets.updateBudget(
    created.budget.id,
    {
      lines: [
        { accountId: sales.id, periodMonth: 1, amount: '3000.00' },
        { accountId: fruitVeg.id, periodMonth: 1, amount: '200.00' },
        { accountId: sweets.id, periodMonth: 1, amount: '50.00' },
      ],
    },
    undefined,
    admin
  );

  // Post actual January 2026 transactions
  ledger.createJournalEntry(
    {
      entryDate: '2026-01-10',
      description: 'January salary / sales',
      lines: [
        { accountId: cash.id, debit: '3200.00' },
        { accountId: sales.id, credit: '3200.00' },
      ],
    },
    undefined,
    admin
  );
  ledger.createItemizedExpense(
    {
      entryDate: '2026-01-15',
      merchant: 'Woolworths',
      description: 'Grocery shop',
      paidFromAccountId: cash.id,
      items: [
        { itemName: 'Fresh Produce', accountId: fruitVeg.id, quantity: 1, unitPrice: '180.00' },
        { itemName: 'Chocolate & Biscuits', accountId: sweets.id, quantity: 1, unitPrice: '75.00' },
      ],
    },
    undefined,
    admin
  );

  // Run Budget vs. Actual variance for Jan 2026
  const report = budgets.getBudgetVariance(undefined, {
    budgetId: created.budget.id,
    startDate: '2026-01-01',
    endDate: '2026-01-31',
  });
  assert.deepEqual(report.monthsIncluded, [1]);

  // Income: Actual $3,200 vs Budget $3,000 -> +$200 Favorable
  assert.equal(report.totals.actualRevenueCents, 320000);
  assert.equal(report.totals.budgetRevenueCents, 300000);
  assert.equal(report.totals.revenueVarianceCents, 20000);

  // Groceries parent rolls up children ($255 actual vs $250 budget -> -$5 Unfavorable), with NO double-counting in grand totals!
  const grocRow = report.expenseRows.find((r) => r.accountId === groceries.id);
  const fvRow = report.expenseRows.find((r) => r.accountId === fruitVeg.id);
  const swRow = report.expenseRows.find((r) => r.accountId === sweets.id);
  assert.equal(grocRow.budgetCents, 25000);
  assert.equal(grocRow.actualCents, 25500);
  assert.equal(grocRow.varianceCents, -500);
  assert.equal(grocRow.isFavorable, false);

  assert.equal(fvRow.varianceCents, 2000); // $20 under budget (favorable)
  assert.equal(fvRow.isFavorable, true);
  assert.equal(fvRow.utilizationPercent, 90);

  assert.equal(swRow.varianceCents, -2500); // $25 over budget (unfavorable)
  assert.equal(swRow.isFavorable, false);
  assert.equal(swRow.utilizationPercent, 150);

  assert.equal(report.totals.budgetExpenseCents, 25000);
  assert.equal(report.totals.actualExpenseCents, 25500);
  assert.equal(report.totals.expenseVarianceCents, -500);
  assert.equal(report.totals.netIncomeVarianceCents, 19500);

  // Seed 2027 budget from 2026 actuals
  const seeded = budgets.createBudget(
    { name: '2027 Budget', fiscalYear: 2027, copyFromYear: 2026 },
    undefined,
    admin
  );
  const seededSales = seeded.rows.find((r) => r.accountId === sales.id);
  const seededFv = seeded.rows.find((r) => r.accountId === fruitVeg.id);
  const seededSw = seeded.rows.find((r) => r.accountId === sweets.id);
  assert.equal(seededSales.months[1], 320000);
  assert.equal(seededFv.months[1], 18000);
  assert.equal(seededSw.months[1], 7500);

  // Delete budget cleanly
  const deleted = budgets.deleteBudget(seeded.budget.id, undefined, admin);
  assert.equal(deleted.deletedId, seeded.budget.id);
  assert.equal(budgets.listBudgets().length, 1);

  db.close();
});

test('Phase 5 adjusting entry guardrails, auto-reversing accruals, and fixed/formula recurring templates work end-to-end', () => {
  const db = createDatabase(':memory:');
  const ledger = createLedger(db);
  const reports = createReports(db, ledger);
  const recurring = createRecurring(db, ledger);
  const auth = createAuth(db);
  const admin = auth.listUsers()[0];

  const initial = ledger.listAccounts();
  const cash = initial.find((a) => a.code === '1000');
  const ap = initial.find((a) => a.code === '2100');
  const sales = initial.find((a) => a.code === '4000');
  const genExp = initial.find((a) => a.code === '5000');

  const accruedLiab = ledger.createAccount({ code: '2150', name: 'Accrued Liabilities', type: 'liability', subtype: 'current_liability' });
  const repairsExp = ledger.createAccount({ code: '5300', name: 'Repairs Expense', type: 'expense' });
  const rentExp = ledger.createAccount({ code: '5310', name: 'Rent Expense', type: 'expense' });
  const badDebtExp = ledger.createAccount({ code: '5320', name: 'Bad Debts Expense', type: 'expense' });
  const allowance = ledger.createAccount({
    code: '1155',
    name: 'Allowance for Doubtful Accounts',
    type: 'asset',
    subtype: 'current_asset',
    isContra: true,
  });

  // 1. Adjusting Entry Guardrails (Section 12)
  // Reject Cash account in an adjusting entry
  assert.throws(
    () =>
      ledger.createJournalEntry(
        {
          entryDate: '2026-12-31',
          description: 'Invalid cash adjusting entry',
          entryType: 'adjusting',
          lines: [
            { accountId: repairsExp.id, debit: '100.00' },
            { accountId: cash.id, credit: '100.00' },
          ],
        },
        undefined,
        admin
      ),
    (err) => err instanceof LedgerError && err.status === 400
  );

  // Reject BS-only adjusting entry (must touch >= 1 BS AND >= 1 IS)
  assert.throws(
    () =>
      ledger.createJournalEntry(
        {
          entryDate: '2026-12-31',
          description: 'Invalid BS-only adjusting entry',
          entryType: 'adjusting',
          lines: [
            { accountId: accruedLiab.id, debit: '100.00' },
            { accountId: ap.id, credit: '100.00' },
          ],
        },
        undefined,
        admin
      ),
    (err) => err instanceof LedgerError && err.status === 400
  );

  // 2. Section 13 Auto-Reversing Accrual Worked Example (Dec 31 $6,000 Repairs accrual -> Jan 1 auto-reverse -> Jan 5 bill)
  const accrual = ledger.createJournalEntry(
    {
      entryDate: '2026-12-31',
      description: 'Accrue December repairs',
      entryType: 'adjusting',
      adjustingCategory: 'accrued_expense',
      autoReverse: true,
      lines: [
        { accountId: repairsExp.id, debit: '6000.00' },
        { accountId: accruedLiab.id, credit: '6000.00' },
      ],
    },
    undefined,
    admin
  );
  assert.equal(accrual.entryType, 'adjusting');
  assert.equal(accrual.autoReverse, true);
  assert.equal(accrual.reverseDate.slice(0, 10), '2027-01-01');

  // Unadjusted vs Adjusted Trial Balance distinguishes adjusting entries!
  const tbUnadj = reports.getTrialBalance(undefined, { asOf: '2026-12-31', mode: 'unadjusted' });
  const tbAdj = reports.getTrialBalance(undefined, { asOf: '2026-12-31', mode: 'adjusted' });
  assert.equal(tbUnadj.rows.find((r) => r.accountId === repairsExp.id), undefined);
  assert.equal(tbAdj.rows.find((r) => r.accountId === repairsExp.id).netDebitCents, 600000);

  // Year-end close 2026, then post due auto-reversals on 2027-01-01
  ledger.closeFiscalYear(undefined, { periodEnd: '2026-12-31', description: 'Close FY 2026' }, admin);
  const revRun1 = recurring.postDueAutoReversals(undefined, { asOf: '2027-01-01' }, admin);
  assert.equal(revRun1.postedCount, 1);
  // Idempotent on second run
  const revRun2 = recurring.postDueAutoReversals(undefined, { asOf: '2027-01-01' }, admin);
  assert.equal(revRun2.postedCount, 0);

  // Routine Jan 5 vendor invoice for $6,000 -> Jan 2027 Repairs Expense nets to $0.00!
  ledger.createJournalEntry(
    {
      entryDate: '2027-01-05',
      description: 'Repairs vendor invoice',
      lines: [
        { accountId: repairsExp.id, debit: '6000.00' },
        { accountId: ap.id, credit: '6000.00' },
      ],
    },
    undefined,
    admin
  );
  const isJan2027 = reports.getIncomeStatement(undefined, {
    startDate: '2027-01-01',
    endDate: '2027-01-31',
  });
  assert.equal(isJan2027.totals.totalExpenseCents, 0);

  // 3. Fixed Recurring Template (JE10 Monthly Rent $2,000) & Idempotency
  const rentTpl = recurring.createTemplate(
    {
      code: 'JE10',
      name: 'Monthly Rent',
      templateKind: 'fixed',
      entryType: 'standard',
      frequency: 'monthly',
      startDate: '2027-01-01',
      lines: [
        { accountId: rentExp.id, debit: '2000.00', credit: '0' },
        { accountId: cash.id, debit: '0', credit: '2000.00' },
      ],
    },
    undefined,
    admin
  );
  const runFixed1 = recurring.postDueTemplates(undefined, { asOf: '2027-02-05' }, admin);
  assert.equal(runFixed1.postedCount, 2); // Jan 1 and Feb 1
  const runFixed2 = recurring.postDueTemplates(undefined, { asOf: '2027-02-05' }, admin);
  assert.equal(runFixed2.postedCount, 0); // Idempotent!
  const rentAfter = recurring.listTemplates().find((t) => t.id === rentTpl.id);
  assert.equal(rentAfter.nextRunDate.slice(0, 10), '2027-03-01');
  assert.equal(rentAfter.runCount, 2);

  // 4. Formula Recurring Template (JE03 Bad Debts = 0.2% of Monthly Sales)
  ledger.createJournalEntry(
    {
      entryDate: '2027-01-15',
      description: 'January credit sales',
      lines: [
        { accountId: cash.id, debit: '100000.00' },
        { accountId: sales.id, credit: '100000.00' },
      ],
    },
    undefined,
    admin
  );
  const badDebtTpl = recurring.createTemplate(
    {
      code: 'JE03',
      name: 'Monthly Bad Debt Estimate',
      templateKind: 'formula',
      entryType: 'adjusting',
      adjustingCategory: 'other',
      frequency: 'monthly',
      startDate: '2027-01-31',
      formula: {
        sourceAccountId: sales.id,
        rate: 0.002,
        debitAccountId: badDebtExp.id,
        creditAccountId: allowance.id,
      },
    },
    undefined,
    admin
  );
  const runFormula = recurring.postDueTemplates(
    undefined,
    { asOf: '2027-01-31', templateIds: [badDebtTpl.id] },
    admin
  );
  assert.equal(runFormula.postedCount, 1);
  assert.equal(runFormula.posted[0].amountCents, 20000); // 0.2% of $100,000 = $200.00

  db.close();
});

test('Phase 6 monthly fiscal periods (OPEN/SOFT_CLOSED/CLOSED), closing checklist dependencies, and upgraded year-end close work end-to-end', () => {
  const db = createDatabase(':memory:');
  const ledger = createLedger(db);
  const auth = createAuth(db);
  const periods = createPeriods(db, ledger);
  const admin = auth.listUsers().find((u) => u.role === 'admin');
  const clerk = auth.createUser({
    username: 'p6clerk',
    givenName: 'Sam',
    familyName: 'Clerk',
    password: 'password123',
    role: 'clerk',
  });

  // Set calendar fiscal year 2026 (Jan 1 – Dec 31, 2026)
  const active = ledger.getLedger();
  db.prepare(
    "UPDATE ledgers SET fiscal_year_start = '2026-01-01T00:00:00.000Z', fiscal_year_end = '2026-12-31T00:00:00.000Z', fiscal_year_start_month = 1 WHERE id = ?"
  ).run(active.id);

  // 1. Auto-seed 12 monthly periods and 7 default closing tasks per period
  const fy2026 = periods.listFiscalPeriods(active.id, { fiscalYear: 2026 });
  assert.equal(fy2026.periods.length, 12);
  assert.equal(fy2026.periods[0].label, 'Jan 2026');
  assert.equal(fy2026.periods[0].startDate, '2026-01-01');
  assert.equal(fy2026.periods[0].endDate, '2026-01-31');
  assert.equal(fy2026.periods[11].label, 'Dec 2026');
  assert.equal(fy2026.periods[11].endDate, '2026-12-31');
  assert.equal(fy2026.counts.open, 12);

  const janDetail = periods.getFiscalPeriod(fy2026.periods[0].id, active.id);
  assert.equal(janDetail.tasks.length, 7);
  assert.equal(janDetail.tasks[0].dueLabel, 'Close + 2');
  assert.equal(janDetail.tasks[0].dueDate, '2026-02-02');

  // 2. Checklist dependency enforcement: Task 4 depends on Task 1 (Bank Rec)
  const bankRecTask = janDetail.tasks[0];
  const adjustingTask = janDetail.tasks[3];
  assert.equal(adjustingTask.dependsOnTaskId, bankRecTask.id);
  assert.equal(adjustingTask.isBlockedByDependency, true);

  assert.throws(
    () => periods.updateClosingTask(adjustingTask.id, { status: 'completed' }, active.id, admin),
    (err) => err instanceof LedgerError && err.status === 409
  );

  // Completing prerequisite unblocks dependent task
  periods.updateClosingTask(bankRecTask.id, { status: 'completed' }, active.id, admin);
  const unlocked = periods.updateClosingTask(adjustingTask.id, { status: 'completed' }, active.id, admin);
  assert.equal(unlocked.task.status, 'completed');
  assert.equal(unlocked.period.completedTasks, 2);

  // Custom task create & delete
  const custom = periods.createClosingTask(
    janDetail.id,
    { title: 'Verify petty cash count', relativeDueDay: 1 },
    active.id,
    admin
  );
  assert.equal(custom.period.totalTasks, 8);
  const afterDel = periods.deleteClosingTask(custom.task.id, active.id, admin);
  assert.equal(afterDel.period.totalTasks, 7);

  // Accounts for posting tests
  const cash = ledger.listAccounts(active.id).find((a) => a.code === '1100');
  const sales = ledger.listAccounts(active.id).find((a) => a.code === '4000');
  const generalExp = ledger.listAccounts(active.id).find((a) => a.code === '5000');
  const accruedLiab = ledger.createAccount(
    { code: '2150', name: 'Accrued Expenses', type: 'liability', subtype: 'current_liability' },
    active.id
  );
  const ownerDraws = ledger.createAccount(
    {
      code: '3300',
      name: 'Owner Draws',
      type: 'equity',
      subtype: 'dividends_draws',
      isContra: true,
    },
    active.id
  );

  // 3. SOFT_CLOSED enforcement on Jan 2026
  periods.setPeriodStatus(janDetail.id, { status: 'soft_closed' }, active.id, admin);

  // Routine standard entry in soft_closed period is blocked (423) even for admin
  assert.throws(
    () =>
      ledger.createJournalEntry(
        {
          entryDate: '2026-01-15',
          description: 'Late routine sale',
          lines: [
            { accountId: cash.id, debit: '500.00' },
            { accountId: sales.id, credit: '500.00' },
          ],
        },
        active.id,
        admin
      ),
    (err) => err instanceof LedgerError && err.status === 423
  );

  // Adjusting entry in soft_closed period is BLOCKED for clerk (no period.lock / period.close_year)
  assert.throws(
    () =>
      ledger.createJournalEntry(
        {
          entryDate: '2026-01-31',
          description: 'Clerk accrual attempt',
          entryType: 'adjusting',
          lines: [
            { accountId: generalExp.id, debit: '100.00' },
            { accountId: accruedLiab.id, credit: '100.00' },
          ],
        },
        active.id,
        clerk
      ),
    (err) => err instanceof LedgerError && err.status === 423
  );

  // Adjusting entry in soft_closed period IS PERMITTED for admin
  const softAdj = ledger.createJournalEntry(
    {
      entryDate: '2026-01-31',
      description: 'Controller Jan accrual',
      entryType: 'adjusting',
      adjustingCategory: 'accrued_expense',
      lines: [
        { accountId: generalExp.id, debit: '100.00' },
        { accountId: accruedLiab.id, credit: '100.00' },
      ],
    },
    active.id,
    admin
  );
  assert.equal(softAdj.entryType, 'adjusting');

  // 4. CLOSED enforcement on Jan 2026 blocks BOTH standard and adjusting entries (423)
  periods.setPeriodStatus(janDetail.id, { status: 'closed' }, active.id, admin);
  assert.throws(
    () =>
      ledger.createJournalEntry(
        {
          entryDate: '2026-01-31',
          description: 'Adjusting in closed period',
          entryType: 'adjusting',
          lines: [
            { accountId: generalExp.id, debit: '50.00' },
            { accountId: accruedLiab.id, credit: '50.00' },
          ],
        },
        active.id,
        admin
      ),
    (err) => err instanceof LedgerError && err.status === 423
  );

  // 5. Upgraded Year-End Close: closes Income, Expense, AND dividends_draws into Retained Earnings + closes all 12 periods
  // Post Feb 2026 revenue ($10,000), expense ($3,900 + $100 Jan accrual = $4,000), and Owner Draws ($1,500)
  ledger.createJournalEntry(
    {
      entryDate: '2026-02-10',
      description: 'Consulting revenue',
      lines: [
        { accountId: cash.id, debit: '10000.00' },
        { accountId: sales.id, credit: '10000.00' },
      ],
    },
    active.id,
    admin
  );
  ledger.createJournalEntry(
    {
      entryDate: '2026-02-12',
      description: 'Operating expenses',
      lines: [
        { accountId: generalExp.id, debit: '3900.00' },
        { accountId: cash.id, credit: '3900.00' },
      ],
    },
    active.id,
    admin
  );
  ledger.createJournalEntry(
    {
      entryDate: '2026-02-20',
      description: 'Owner cash draw',
      lines: [
        { accountId: ownerDraws.id, debit: '1500.00' },
        { accountId: cash.id, credit: '1500.00' },
      ],
    },
    active.id,
    admin
  );

  const preview = ledger.previewYearEndClose(active.id);
  assert.equal(preview.netIncomeCents, 600000); // $10,000 - $4,000
  assert.equal(preview.totalDividendsDrawsCents, 150000); // $1,500
  assert.equal(preview.retainedEarningsTransferCents, 450000); // $6,000 - $1,500 = $4,500

  ledger.closeFiscalYear(active.id, { description: 'Close FY 2026' }, admin);

  const accountsAfterClose = ledger.listAccounts(active.id);
  const drawsAfter = accountsAfterClose.find((a) => a.id === ownerDraws.id);
  const retainedAfter = accountsAfterClose.find((a) => a.code === '3200');
  assert.equal(drawsAfter.balanceCents, 0); // Owner Draws zeroed out!
  assert.equal(retainedAfter.balanceCents, 450000); // Net Income ($6,000) - Draws ($1,500) = $4,500

  // All 12 periods of FY 2026 are now permanently closed and cannot be reopened
  const fy2026After = periods.listFiscalPeriods(active.id, { fiscalYear: 2026 });
  assert.equal(fy2026After.counts.closed, 12);
  assert.throws(
    () => periods.setPeriodStatus(fy2026After.periods[5].id, { status: 'open' }, active.id, admin),
    (err) => err instanceof LedgerError && err.status === 409
  );

  db.close();
});

test('Phase 7 fixed assets (land never depreciated, straight-line cap, gain/loss disposal) and prepaid/deferred amortization schedules work end-to-end', () => {
  const db = createDatabase(':memory:');
  const ledger = createLedger(db);
  const auth = createAuth(db);
  const assets = createAssets(db, ledger);
  const admin = auth.listUsers().find((u) => u.role === 'admin');
  const active = ledger.getLedger();

  const cash = ledger.listAccounts(active.id).find((a) => a.code === '1100');
  const sales = ledger.listAccounts(active.id).find((a) => a.code === '4000');
  const vehiclesAcc = ledger.createAccount(
    { code: '1500', name: 'Vehicles', type: 'asset', subtype: 'ppe' },
    active.id
  );
  const landAcc = ledger.createAccount(
    { code: '1510', name: 'Land', type: 'asset', subtype: 'ppe' },
    active.id
  );
  const equipmentAcc = ledger.createAccount(
    { code: '1520', name: 'Computer Equipment', type: 'asset', subtype: 'ppe' },
    active.id
  );
  const accumDeprAcc = ledger.createAccount(
    {
      code: '1590',
      name: 'Accumulated Depreciation',
      type: 'asset',
      subtype: 'ppe',
      isContra: true,
    },
    active.id
  );
  const deprExpAcc = ledger.createAccount(
    {
      code: '5400',
      name: 'Depreciation Expense',
      type: 'expense',
      subtype: 'operating_expense',
      isNonCash: true,
    },
    active.id
  );
  const gainDispAcc = ledger.createAccount(
    { code: '4900', name: 'Gain on Asset Disposal', type: 'income', subtype: 'non_operating_revenue' },
    active.id
  );
  const lossDispAcc = ledger.createAccount(
    { code: '5900', name: 'Loss on Asset Disposal', type: 'expense', subtype: 'non_operating_expense' },
    active.id
  );
  const prepaidInsAcc = ledger.createAccount(
    { code: '1300', name: 'Prepaid Insurance', type: 'asset', subtype: 'current_asset' },
    active.id
  );
  const insExpAcc = ledger.createAccount(
    { code: '5300', name: 'Insurance Expense', type: 'expense', subtype: 'operating_expense' },
    active.id
  );
  const deferredRevAcc = ledger.createAccount(
    { code: '2300', name: 'Deferred Subscription Revenue', type: 'liability', subtype: 'current_liability' },
    active.id
  );

  // Record purchase journal entries for Van ($10,000) and Laptop ($3,000)
  ledger.createJournalEntry(
    {
      entryDate: '2026-01-01',
      description: 'Purchase Delivery Van',
      lines: [
        { accountId: vehiclesAcc.id, debit: '10000.00' },
        { accountId: cash.id, credit: '10000.00' },
      ],
    },
    active.id,
    admin
  );
  ledger.createJournalEntry(
    {
      entryDate: '2026-01-01',
      description: 'Purchase Office Laptop',
      lines: [
        { accountId: equipmentAcc.id, debit: '3000.00' },
        { accountId: cash.id, credit: '3000.00' },
      ],
    },
    active.id,
    admin
  );

  // 1. Register Land (NEVER depreciated) + Delivery Van ($10,000 cost, $1,000 salvage, 3 mo = $3,000/mo)
  const land = assets.createFixedAsset(
    {
      assetCode: 'FA-LAND',
      name: 'Warehouse Land',
      assetAccountId: landAcc.id,
      purchaseDate: '2026-01-01',
      cost: '100000.00',
      isLand: true,
    },
    active.id,
    admin
  );
  assert.equal(land.isLand, true);
  assert.equal(land.monthlyDepreciationCents, 0);
  assert.equal(land.depreciableBaseCents, 0);

  const van = assets.createFixedAsset(
    {
      assetCode: 'FA-001',
      name: 'Delivery Van',
      assetAccountId: vehiclesAcc.id,
      accumDeprAccountId: accumDeprAcc.id,
      deprExpenseAccountId: deprExpAcc.id,
      purchaseDate: '2026-01-01',
      cost: '10000.00',
      salvageValue: '1000.00',
      usefulLifeMonths: 3,
    },
    active.id,
    admin
  );
  assert.equal(van.monthlyDepreciationCents, 300000);

  // 2. Monthly depreciation runner + idempotency + strict cap
  const runJan = assets.postMonthlyDepreciation(active.id, { periodMonth: '2026-01' }, admin);
  assert.equal(runJan.postedCount, 1); // Land skipped!
  assert.equal(runJan.totalAmountCents, 300000);
  // Idempotent on re-run
  const runJanDup = assets.postMonthlyDepreciation(active.id, { periodMonth: '2026-01' }, admin);
  assert.equal(runJanDup.postedCount, 0);

  assets.postMonthlyDepreciation(active.id, { periodMonth: '2026-02' }, admin);
  assets.postMonthlyDepreciation(active.id, { periodMonth: '2026-03' }, admin);

  const vanFull = assets.getFixedAsset(van.id, active.id);
  assert.equal(vanFull.accumulatedDepreciationCents, 900000); // Capped at $9,000 (cost - salvage)
  assert.equal(vanFull.bookValueCents, 100000); // $1,000 salvage
  assert.equal(vanFull.status, 'fully_depreciated');

  // Month 4 posts nothing
  const runApr = assets.postMonthlyDepreciation(active.id, { periodMonth: '2026-04' }, admin);
  assert.equal(runApr.postedCount, 0);

  // 3. Asset Disposal with Gain ($2,500 proceeds - $1,000 NBV = +$1,500 Gain)
  const dispVan = assets.disposeFixedAsset(
    van.id,
    {
      disposalDate: '2026-04-15',
      proceeds: '2500.00',
      proceedsAccountId: cash.id,
      gainLossAccountId: gainDispAcc.id,
    },
    active.id,
    admin
  );
  assert.equal(dispVan.bookValueCents, 100000);
  assert.equal(dispVan.gainLossCents, 150000);
  assert.equal(dispVan.asset.status, 'disposed');

  const accountsAfterVanDisp = ledger.listAccounts(active.id);
  assert.equal(accountsAfterVanDisp.find((a) => a.id === vehiclesAcc.id).balanceCents, 0);
  assert.equal(accountsAfterVanDisp.find((a) => a.id === accumDeprAcc.id).balanceCents, 0);
  assert.equal(accountsAfterVanDisp.find((a) => a.id === gainDispAcc.id).balanceCents, 150000);

  // 4. Asset Disposal with Loss (Laptop $3,000 cost, 1 mo depr $1,000 -> NBV $2,000, sold for $1,200 -> -$800 Loss)
  const laptop = assets.createFixedAsset(
    {
      name: 'Office Laptop',
      assetAccountId: equipmentAcc.id,
      accumDeprAccountId: accumDeprAcc.id,
      deprExpenseAccountId: deprExpAcc.id,
      purchaseDate: '2026-01-01',
      cost: '3000.00',
      salvageValue: '0.00',
      usefulLifeMonths: 3,
    },
    active.id,
    admin
  );
  assets.postMonthlyDepreciation(active.id, { periodMonth: '2026-01', assetIds: [laptop.id] }, admin);
  const dispLaptop = assets.disposeFixedAsset(
    laptop.id,
    {
      disposalDate: '2026-02-10',
      proceeds: '1200.00',
      proceedsAccountId: cash.id,
      gainLossAccountId: lossDispAcc.id,
    },
    active.id,
    admin
  );
  assert.equal(dispLaptop.bookValueCents, 200000);
  assert.equal(dispLaptop.gainLossCents, -80000);
  assert.equal(ledger.listAccounts(active.id).find((a) => a.id === lossDispAcc.id).balanceCents, 80000);

  // 5. Prepaid Expense ($1,000 over 3 months -> exact penny reconciliation $333.33 + $333.33 + $333.34 = $1,000.00)
  const prepaidSched = assets.createAmortizationSchedule(
    {
      name: 'Quarterly Business Insurance',
      scheduleType: 'prepaid_expense',
      balanceSheetAccountId: prepaidInsAcc.id,
      incomeStatementAccountId: insExpAcc.id,
      startDate: '2026-01-01',
      totalAmount: '1000.00',
      totalMonths: 3,
    },
    active.id,
    admin
  );
  const defRevSched = assets.createAmortizationSchedule(
    {
      name: 'Bi-Monthly SaaS Retainer',
      scheduleType: 'deferred_revenue',
      balanceSheetAccountId: deferredRevAcc.id,
      incomeStatementAccountId: sales.id,
      startDate: '2026-01-01',
      totalAmount: '600.00',
      totalMonths: 2,
    },
    active.id,
    admin
  );

  const am1 = assets.postMonthlyAmortization(active.id, { periodMonth: '2026-01' }, admin);
  assert.equal(am1.postedCount, 2);
  // Idempotent
  const am1Dup = assets.postMonthlyAmortization(active.id, { periodMonth: '2026-01' }, admin);
  assert.equal(am1Dup.postedCount, 0);

  assets.postMonthlyAmortization(active.id, { periodMonth: '2026-02' }, admin);
  const am3 = assets.postMonthlyAmortization(active.id, { periodMonth: '2026-03' }, admin);
  assert.equal(am3.postedCount, 1); // Only prepaid insurance left for month 3 ($333.34)
  assert.equal(am3.posted[0].amountCents, 33334);

  const prepaidAfter = assets.listAmortizationSchedules(active.id).schedules.find((s) => s.id === prepaidSched.id);
  const defRevAfter = assets.listAmortizationSchedules(active.id).schedules.find((s) => s.id === defRevSched.id);
  assert.equal(prepaidAfter.status, 'completed');
  assert.equal(prepaidAfter.recognizedCents, 100000);
  assert.equal(prepaidAfter.remainingCents, 0);
  assert.equal(defRevAfter.status, 'completed');
  assert.equal(defRevAfter.recognizedCents, 60000);
  assert.equal(ledger.listAccounts(active.id).find((a) => a.id === insExpAcc.id).balanceCents, 100000);
  assert.equal(ledger.listAccounts(active.id).find((a) => a.id === sales.id).balanceCents, 60000);

  db.close();
});

test('Phase 8 contacts, purchase orders, vendor bills, partial/multi-bill payments, and AP Aging reconciled to GL work end-to-end', () => {
  const db = createDatabase(':memory:');
  const ledger = createLedger(db);
  const auth = createAuth(db);
  const payables = createPayables(db, ledger);
  const admin = auth.listUsers().find((u) => u.role === 'admin');
  const active = ledger.getLedger();

  const cash = ledger.listAccounts(active.id).find((a) => a.code === '1100');
  const ap = ledger.listAccounts(active.id).find((a) => a.code === '2100');
  const generalExp = ledger.listAccounts(active.id).find((a) => a.code === '5000');

  // 1. Vendors & duplicate name check
  const acme = payables.createContact(
    {
      contactType: 'vendor',
      name: 'Acme Supplies',
      paymentTermsDays: 30,
      email: 'ap@acme.test',
      taxId: 'ABN-111',
    },
    active.id,
    admin
  );
  assert.equal(acme.paymentTermsLabel, 'Net 30');
  assert.throws(
    () => payables.createContact({ contactType: 'vendor', name: 'acme supplies' }, active.id, admin),
    (err) => err instanceof LedgerError && err.status === 409
  );

  const cloudCo = payables.createContact(
    { contactType: 'vendor', name: 'Cloud Hosting Co', paymentTermsDays: 15 },
    active.id,
    admin
  );

  // 2. Purchase Order -> Convert to Bill (auto-posts Dr Expense / Cr AP + stamps contact_id)
  const po = payables.createPurchaseOrder(
    {
      vendorId: acme.id,
      poDate: '2026-01-10',
      description: 'Office chairs order',
      lines: [{ accountId: generalExp.id, amount: '1000.00', description: '5 ergonomic chairs' }],
    },
    active.id,
    admin
  );
  assert.equal(po.poNumber, 'PO-0001');
  assert.equal(po.status, 'open');

  const conv = payables.convertPurchaseOrderToBill(po.id, {}, active.id, admin);
  assert.equal(conv.purchaseOrder.status, 'billed');
  assert.equal(conv.bill.dueDate, '2026-02-09'); // 2026-01-10 + 30 days
  assert.equal(conv.bill.totalCents, 100000);

  // Verify contact_id stamped on journal_lines
  const stampedLines = db
    .prepare('SELECT contact_id AS contactId FROM journal_lines WHERE entry_id = ?')
    .all(conv.journalEntry.id);
  assert.ok(stampedLines.every((l) => Number(l.contactId) === acme.id));

  // 3. Additional bills across aging buckets (as of 2026-06-01)
  // Bill B (Acme): due 2026-06-15 -> Current ($500)
  const billB = payables.createBill(
    {
      vendorId: acme.id,
      billNumber: 'AC-002',
      billDate: '2026-05-16',
      dueDate: '2026-06-15',
      lines: [{ accountId: generalExp.id, amount: '500.00' }],
    },
    active.id,
    admin
  ).bill;

  // Bill C (CloudCo): due 2026-05-15 -> 17 days past due -> 1-30 bucket ($200)
  payables.createBill(
    {
      vendorId: cloudCo.id,
      billNumber: 'CL-101',
      billDate: '2026-04-30',
      dueDate: '2026-05-15',
      lines: [{ accountId: generalExp.id, amount: '200.00' }],
    },
    active.id,
    admin
  );

  // Bill D (CloudCo): due 2026-04-15 -> 47 days past due -> 31-60 bucket ($300)
  payables.createBill(
    {
      vendorId: cloudCo.id,
      billNumber: 'CL-102',
      billDate: '2026-03-31',
      dueDate: '2026-04-15',
      lines: [{ accountId: generalExp.id, amount: '300.00' }],
    },
    active.id,
    admin
  );

  // Bill E (CloudCo): due 2026-03-20 -> 73 days past due -> 61-90 bucket ($400)
  payables.createBill(
    {
      vendorId: cloudCo.id,
      billNumber: 'CL-103',
      billDate: '2026-03-05',
      dueDate: '2026-03-20',
      lines: [{ accountId: generalExp.id, amount: '400.00' }],
    },
    active.id,
    admin
  );

  // Bill F (Acme, unpaid) to test voiding
  const billToVoid = payables.createBill(
    {
      vendorId: acme.id,
      billNumber: 'AC-ERR',
      billDate: '2026-05-20',
      lines: [{ accountId: generalExp.id, amount: '99.00' }],
    },
    active.id,
    admin
  ).bill;
  const voided = payables.voidBill(billToVoid.id, { reason: 'Duplicate invoice' }, active.id, admin);
  assert.equal(voided.bill.status, 'void');

  // 4. Multi-bill partial + full payment run on 2026-05-25:
  // Pay $300 of PO Bill ($1,000 -> $700 remaining, 90+ days past due as of 2026-06-01) + $500 of Bill B (paid in full)
  const payRes = payables.payBills(
    {
      paymentDate: '2026-05-25',
      paymentAccountId: cash.id,
      paymentMethod: 'check',
      referenceNumber: 'CHK-1001',
      allocations: [
        { billId: conv.bill.id, amount: '300.00' },
        { billId: billB.id, amount: '500.00' },
      ],
    },
    active.id,
    admin
  );
  assert.equal(payRes.payment.totalCents, 80000);
  assert.equal(payRes.payment.allocations.length, 2);

  // Cannot void a partially paid bill
  assert.throws(
    () => payables.voidBill(conv.bill.id, {}, active.id, admin),
    (err) => err instanceof LedgerError && err.status === 409
  );

  // 5. AP Aging as of 2026-06-01 -> Reconciles to GL Accounts Payable ($1,600.00)!
  const aging = payables.getApAging(active.id, { asOf: '2026-06-01' });
  assert.equal(aging.totals.currentCents, 0); // Bill B was paid!
  assert.equal(aging.totals.days1to30Cents, 20000); // CL-101 ($200)
  assert.equal(aging.totals.days31to60Cents, 30000); // CL-102 ($300)
  assert.equal(aging.totals.days61to90Cents, 40000); // CL-103 ($400)
  assert.equal(aging.totals.days90PlusCents, 70000); // PO Bill ($700 remaining, due 2026-02-09 = 112 days past due)
  assert.equal(aging.totals.totalCents, 160000); // $1,600.00
  assert.equal(aging.glApBalanceCents, 160000);
  assert.equal(aging.reconcilesToGl, true);
  assert.equal(ledger.listAccounts(active.id).find((a) => a.id === ap.id).balanceCents, 160000);

  db.close();
});

test('Phase 9 customer invoices, payments, credit memos, AR aging reconciled to GL, bad debt allowance, and customer statements work end-to-end', () => {
  const db = createDatabase(':memory:');
  const ledger = createLedger(db);
  const auth = createAuth(db);
  const payables = createPayables(db, ledger);
  const receivables = createReceivables(db, ledger, payables);
  const admin = auth.listUsers().find((u) => u.role === 'admin');
  const active = ledger.getLedger();

  const cash = ledger.listAccounts(active.id).find((a) => a.code === '1100');
  const sales = ledger.listAccounts(active.id).find((a) => a.code === '4000');
  const salesReturns = ledger.createAccount(
    { code: '4050', name: 'Sales Returns & Allowances', type: 'income', isContra: true },
    active.id
  );
  const badDebtExp = ledger.createAccount(
    { code: '5450', name: 'Bad Debt Expense', type: 'expense', subtype: 'operating_expense' },
    active.id
  );
  const allowanceAcc = ledger.createAccount(
    {
      code: '1155',
      name: 'Allowance for Doubtful Accounts',
      type: 'asset',
      subtype: 'current_asset',
      isContra: true,
    },
    active.id
  );

  const cust = payables.createContact(
    { contactType: 'customer', name: 'Northstar Retail', paymentTermsDays: 30, email: 'ap@northstar.test' },
    active.id,
    admin
  );

  // 1. Issue INV-0001 ($2,000, due 2026-02-09 -> 90+ days past due on 2026-06-01) — auto-provisions 1150 AR!
  const inv1 = receivables.createInvoice(
    {
      customerId: cust.id,
      invoiceDate: '2026-01-10',
      description: 'Annual software license',
      lines: [{ accountId: sales.id, amount: '2000.00' }],
    },
    active.id,
    admin
  ).invoice;
  assert.equal(inv1.invoiceNumber, 'INV-0001');
  assert.equal(inv1.dueDate, '2026-02-09');
  assert.equal(inv1.arAccountCode, '1150');

  // Issue INV-0002 ($1,000, due 2026-06-20 -> Current on 2026-06-01)
  const inv2 = receivables.createInvoice(
    {
      customerId: cust.id,
      invoiceDate: '2026-05-21',
      dueDate: '2026-06-20',
      description: 'May support retainer',
      lines: [{ accountId: sales.id, amount: '1000.00' }],
    },
    active.id,
    admin
  ).invoice;

  // 2. Receive partial payment ($800) on INV-0001 on 2026-02-20
  const pmt = receivables.receivePayment(
    {
      paymentDate: '2026-02-20',
      depositAccountId: cash.id,
      paymentMethod: 'bank_transfer',
      referenceNumber: 'WIRE-901',
      allocations: [{ invoiceId: inv1.id, amount: '800.00' }],
    },
    active.id,
    admin
  );
  assert.equal(pmt.payment.totalCents, 80000);

  // 3. Issue Credit Memo ($200) applied to INV-0001 on 2026-03-01 -> INV-0001 balance drops to $1,000
  const cm = receivables.createCreditMemo(
    {
      customerId: cust.id,
      invoiceId: inv1.id,
      memoDate: '2026-03-01',
      returnsAccountId: salesReturns.id,
      amount: '200.00',
      reason: 'Volume rebate credit',
    },
    active.id,
    admin
  );
  assert.equal(cm.creditMemo.memoNumber, 'CM-0001');
  assert.throws(
    () => receivables.voidInvoice(inv1.id, {}, active.id, admin),
    (err) => err instanceof LedgerError && err.status === 409
  );

  // 4. AR Aging as of 2026-06-01 -> Current: $1,000 (INV-0002), 90+: $1,000 (INV-0001) = $2,000 total
  const aging = receivables.getArAging(active.id, { asOf: '2026-06-01' });
  assert.equal(aging.totals.currentCents, 100000);
  assert.equal(aging.totals.days90PlusCents, 100000);
  assert.equal(aging.totals.totalCents, 200000);
  assert.equal(aging.glArBalanceCents, 200000);
  assert.equal(aging.reconcilesToGl, true);

  // Bad Debt Estimation: 1% of $1,000 ($10) + 50% of $1,000 ($500) = $510 (51000 cents)
  assert.equal(aging.badDebtEstimate.totalEstimatedAllowanceCents, 51000);

  // Post Bad Debt Allowance Adjustment -> posts $510 adjusting entry; second call posts nothing!
  const bd1 = receivables.postBadDebtAdjustment(
    active.id,
    {
      entryDate: '2026-06-01',
      badDebtExpenseAccountId: badDebtExp.id,
      allowanceAccountId: allowanceAcc.id,
    },
    admin
  );
  assert.equal(bd1.posted, true);
  assert.equal(bd1.deltaCents, 51000);

  const bd2 = receivables.postBadDebtAdjustment(
    active.id,
    {
      entryDate: '2026-06-01',
      badDebtExpenseAccountId: badDebtExp.id,
      allowanceAccountId: allowanceAcc.id,
    },
    admin
  );
  assert.equal(bd2.posted, false);
  assert.equal(bd2.deltaCents, 0);

  // 5. Customer Statement (2026-02-01 to 2026-06-01):
  // Opening balance (before Feb 1) = $2,000 (INV-0001)
  // Activity: Feb 20 Payment (-$800), Mar 1 Credit Memo (-$200), May 21 INV-0002 (+$1,000) -> Closing = $2,000
  const stmt = receivables.getCustomerStatement(cust.id, active.id, {
    startDate: '2026-02-01',
    endDate: '2026-06-01',
  });
  assert.equal(stmt.openingBalanceCents, 200000);
  assert.equal(stmt.lines.length, 3);
  assert.equal(stmt.totalChargesCents, 100000);
  assert.equal(stmt.totalCreditsCents, 100000);
  assert.equal(stmt.closingBalanceCents, 200000);

  db.close();
});

test('Phase 10 enterprise 4-eyes approvals, SoD permissions, FIFO/weighted-avg inventory & COGS, and payroll CSV import work end-to-end', () => {
  const db = createDatabase(':memory:');
  const ledger = createLedger(db);
  const auth = createAuth(db);
  const payables = createPayables(db, ledger);
  const receivables = createReceivables(db, ledger, payables);
  const enterprise = createEnterprise(db, ledger, payables, receivables);
  const admin = auth.listUsers().find((u) => u.role === 'admin');
  const controller = auth.createUser({
    username: 'p10ctrl',
    givenName: 'Clara',
    familyName: 'Controller',
    password: 'password123',
    role: 'controller',
  });
  const bookkeeper = auth.createUser({
    username: 'p10bk',
    givenName: 'Ben',
    familyName: 'Bookkeeper',
    password: 'password123',
    role: 'bookkeeper',
  });
  const active = ledger.getLedger();

  // 10A. Granular SoD permissions & conflict detection
  assert.ok(bookkeeper.permissions.includes('cash.receive'));
  assert.ok(!bookkeeper.permissions.includes('bank.reconcile'));
  assert.ok(!bookkeeper.permissions.includes('journal.approve'));
  assert.ok(controller.permissions.includes('journal.approve'));
  assert.ok(controller.permissions.includes('ap.approve'));
  assert.ok(controller.permissions.includes('bank.reconcile'));
  assert.ok(detectSodWarnings(['cash.receive', 'bank.reconcile']).length >= 1);

  // Per-ledger enterprise controls toggle
  const cfg = enterprise.updateControlsConfig(
    active.id,
    {
      approvalEnabled: true,
      approvalThreshold: '500.00',
      enableInventory: true,
      enablePayroll: true,
    },
    admin
  );
  assert.equal(cfg.approvalEnabled, true);
  assert.equal(cfg.approvalThresholdCents, 50000);
  assert.equal(cfg.enableInventory, true);
  assert.equal(cfg.enablePayroll, true);

  const cash = ledger.listAccounts(active.id).find((a) => a.code === '1100');
  const generalExp = ledger.listAccounts(active.id).find((a) => a.code === '5000');

  // 4-Eyes Approval: admin submits -> admin CANNOT self-approve -> controller CAN approve
  const req = enterprise.submitApprovalRequest(
    {
      entityType: 'journal_entry',
      amountCents: 75000,
      summary: 'High-value consulting fee',
      payload: {
        entryDate: '2026-06-01',
        description: 'High-value consulting fee',
        lines: [
          { accountId: generalExp.id, debit: '750.00' },
          { accountId: cash.id, credit: '750.00' },
        ],
      },
    },
    active.id,
    admin
  );
  assert.equal(req.status, 'pending_approval');

  // Self-approval blocked (403)
  assert.throws(
    () => enterprise.approveRequest(req.id, active.id, admin),
    (err) => err instanceof LedgerError && err.status === 403
  );

  // DB CHECK constraint also blocks created_by_user_id == approved_by_user_id
  assert.throws(() => {
    db.prepare('UPDATE approval_requests SET approved_by_user_id = created_by_user_id WHERE id = ?').run(
      req.id
    );
  });

  // Second authorized user (controller) approves -> entry posts to GL!
  const approved = enterprise.approveRequest(req.id, active.id, controller);
  assert.equal(approved.request.status, 'posted');
  assert.equal(approved.request.approvedByUserId, controller.id);
  assert.ok(approved.postedEntry.id > 0);

  // 10B. Perpetual Inventory & COGS (FIFO + Weighted Average + Physical Count Shrinkage)
  const invAsset = ledger.createAccount(
    { code: '1350', name: 'Merchandise Inventory', type: 'asset', subtype: 'current_asset' },
    active.id
  );
  const cogsAcc = ledger.createAccount(
    { code: '5100', name: 'Cost of Goods Sold', type: 'expense', subtype: 'cogs' },
    active.id
  );
  const shrinkAcc = ledger.createAccount(
    { code: '5150', name: 'Inventory Shrinkage', type: 'expense', subtype: 'operating_expense' },
    active.id
  );

  // FIFO: Buy 10 @ $10, Buy 10 @ $20, Sell 12 -> COGS = 10*$10 + 2*$20 = $140
  const fifoItem = enterprise.createInventoryItem(
    {
      sku: 'FIFO-01',
      name: 'Espresso Machine',
      costingMethod: 'fifo',
      inventoryAccountId: invAsset.id,
      cogsAccountId: cogsAcc.id,
      shrinkageAccountId: shrinkAcc.id,
    },
    active.id,
    admin
  );
  enterprise.recordInventoryPurchase(
    fifoItem.id,
    { movementDate: '2026-06-02', quantity: 10, unitCost: '10.00', offsetAccountId: cash.id },
    active.id,
    admin
  );
  enterprise.recordInventoryPurchase(
    fifoItem.id,
    { movementDate: '2026-06-03', quantity: 10, unitCost: '20.00', offsetAccountId: cash.id },
    active.id,
    admin
  );
  const fifoSale = enterprise.recordInventorySale(
    fifoItem.id,
    { movementDate: '2026-06-04', quantity: 12 },
    active.id,
    admin
  );
  assert.equal(fifoSale.cogsCents, 14000); // $140.00
  assert.equal(fifoSale.item.quantityOnHand, 8);
  assert.equal(fifoSale.item.totalValueCents, 16000); // 8 * $20 = $160.00

  // Weighted Average: Buy 10 @ $10, Buy 10 @ $20 (avg $15), Sell 4 ($60 COGS), Count 14 (-2 shrinkage = $30)
  const avgItem = enterprise.createInventoryItem(
    {
      sku: 'AVG-01',
      name: 'Coffee Beans 1kg',
      costingMethod: 'weighted_average',
      inventoryAccountId: invAsset.id,
      cogsAccountId: cogsAcc.id,
      shrinkageAccountId: shrinkAcc.id,
    },
    active.id,
    admin
  );
  enterprise.recordInventoryPurchase(
    avgItem.id,
    { movementDate: '2026-06-02', quantity: 10, unitCost: '10.00', offsetAccountId: cash.id },
    active.id,
    admin
  );
  enterprise.recordInventoryPurchase(
    avgItem.id,
    { movementDate: '2026-06-03', quantity: 10, unitCost: '20.00', offsetAccountId: cash.id },
    active.id,
    admin
  );
  const avgSale = enterprise.recordInventorySale(
    avgItem.id,
    { movementDate: '2026-06-04', quantity: 4 },
    active.id,
    admin
  );
  assert.equal(avgSale.cogsCents, 6000); // 4 * $15 = $60.00
  const countAdj = enterprise.recordPhysicalCount(
    avgItem.id,
    { movementDate: '2026-06-30', countedQuantity: 14 },
    active.id,
    admin
  );
  assert.equal(countAdj.quantityDelta, -2);
  assert.equal(countAdj.adjustmentCents, 3000); // 2 * $15 = $30.00 shrinkage
  assert.equal(countAdj.item.totalValueCents, 21000); // 14 * $15 = $210.00
  assert.equal(ledger.listAccounts(active.id).find((a) => a.id === shrinkAcc.id).balanceCents, 3000);

  // 10C. Payroll Register & CSV Import
  const wagesExp = ledger.createAccount(
    { code: '5200', name: 'Salaries & Wages Expense', type: 'expense', subtype: 'operating_expense' },
    active.id
  );
  const payrollTaxExp = ledger.createAccount(
    { code: '5210', name: 'Payroll Tax & Super Expense', type: 'expense', subtype: 'operating_expense' },
    active.id
  );
  const taxPayable = ledger.createAccount(
    { code: '2200', name: 'Payroll Tax Payable', type: 'liability', subtype: 'current_liability' },
    active.id
  );
  const superPayable = ledger.createAccount(
    { code: '2210', name: 'Superannuation Payable', type: 'liability', subtype: 'current_liability' },
    active.id
  );

  const csv = [
    'Employee, Gross, Employer Tax, Tax Withheld, Super',
    'Jane Doe, 4000.00, 200.00, 800.00, 440.00',
    'John Smith, 3000.00, 150.00, 600.00, 330.00',
  ].join('\n');

  const prRes = enterprise.createPayrollRun(
    {
      payPeriodStart: '2026-06-01',
      payPeriodEnd: '2026-06-14',
      payDate: '2026-06-15',
      description: 'June Fortnightly Payroll',
      cashAccountId: cash.id,
      wagesExpenseAccountId: wagesExp.id,
      payrollTaxExpenseAccountId: payrollTaxExp.id,
      taxPayableAccountId: taxPayable.id,
      superPayableAccountId: superPayable.id,
      csvText: csv,
    },
    active.id,
    admin
  );
  assert.equal(prRes.run.lines.length, 2);
  assert.equal(prRes.run.totalGrossCents, 700000); // $7,000
  assert.equal(prRes.run.totalNetPayCents, 560000); // $5,600 cash
  const accsAfterPr = ledger.listAccounts(active.id);
  assert.equal(accsAfterPr.find((a) => a.id === wagesExp.id).balanceCents, 700000);
  assert.equal(accsAfterPr.find((a) => a.id === payrollTaxExp.id).balanceCents, 112000); // $350 + $770
  assert.equal(accsAfterPr.find((a) => a.id === taxPayable.id).balanceCents, 175000); // $1,400 + $350
  assert.equal(accsAfterPr.find((a) => a.id === superPayable.id).balanceCents, 77000); // $770

  // Verify Business Owner role and payroll.manage RBAC enforcement
  const owner = auth.createUser({
    username: 'p10owner',
    givenName: 'Alex',
    familyName: 'Founder',
    password: 'password123',
    role: 'owner',
  });
  assert.ok(owner.permissions.includes('cash.receive'));
  assert.ok(owner.permissions.includes('bank.reconcile'));
  assert.ok(owner.permissions.includes('payroll.manage'));
  assert.ok(owner.permissions.includes('period.close_year'));
  assert.ok(!owner.permissions.includes('users.manage'));
  assert.ok(!owner.permissions.includes('roles.manage'));
  assert.ok(!owner.permissions.includes('settings.system'));

  // Bookkeeper cannot view or post payroll (403), while Owner and Controller can
  assert.throws(
    () => enterprise.listPayrollRuns(active.id, bookkeeper),
    (err) => err instanceof LedgerError && err.status === 403
  );
  assert.throws(
    () =>
      enterprise.createPayrollRun(
        {
          payPeriodStart: '2026-06-15',
          payPeriodEnd: '2026-06-28',
          payDate: '2026-06-29',
          cashAccountId: cash.id,
          wagesExpenseAccountId: wagesExp.id,
          lines: [{ employeeName: 'Test', gross: '1000.00' }],
        },
        active.id,
        bookkeeper
      ),
    (err) => err instanceof LedgerError && err.status === 403
  );
  assert.equal(enterprise.listPayrollRuns(active.id, owner).length, 1);
  assert.equal(enterprise.listPayrollRuns(active.id, controller).length, 1);

  db.close();
});

test('per-user bookkeeping system permissions and login system selection', () => {
  const db = createDatabase(':memory:');
  const ledger = createLedger(db);
  const auth = createAuth(db);
  const admin = auth.listUsers()[0];

  const defaultSys = ledger.listLedgers()[0];
  const burgerSys = ledger.createLedgerSystem({ name: 'Burger Van', currency: 'AUD' }, admin);
  const cafeSys = ledger.createLedgerSystem({ name: 'Corner Cafe', currency: 'AUD' }, admin);
  const allLedgers = ledger.listLedgers();
  assert.equal(allLedgers.length, 3);

  // Admin always has access to all systems
  assert.equal(admin.allSystemsAccess, true);
  assert.equal(auth.userCanAccessLedger(admin, defaultSys.id), true);
  assert.equal(auth.userCanAccessLedger(admin, burgerSys.id), true);
  assert.equal(auth.filterLedgersForUser(admin, allLedgers).length, 3);

  // Create a user restricted to only Burger Van
  const sam = auth.createUser({
    username: 'sam',
    givenName: 'Sam',
    password: 'password123',
    role: 'owner',
    allSystemsAccess: false,
    allowedLedgerIds: [burgerSys.id],
  });
  assert.equal(sam.allSystemsAccess, false);
  assert.deepEqual(sam.allowedLedgerIds, [burgerSys.id]);
  assert.equal(auth.userCanAccessLedger(sam, defaultSys.id), false);
  assert.equal(auth.userCanAccessLedger(sam, burgerSys.id), true);
  assert.equal(auth.userCanAccessLedger(sam, cafeSys.id), false);
  assert.deepEqual(
    auth.filterLedgersForUser(sam, allLedgers).map((l) => l.id),
    [burgerSys.id]
  );

  // Login with Auto selects Sam's first permitted system (Burger Van)
  const autoLogin = auth.login({ username: 'sam', password: 'password123' });
  assert.equal(autoLogin.activeLedgerId, burgerSys.id);

  // Login picking Burger Van succeeds
  const explicitLogin = auth.login({
    username: 'sam',
    password: 'password123',
    ledgerId: burgerSys.id,
  });
  assert.equal(explicitLogin.activeLedgerId, burgerSys.id);

  // Login picking an unauthorized system fails with 403
  assert.throws(
    () => auth.login({ username: 'sam', password: 'password123', ledgerId: defaultSys.id }),
    (err) => err instanceof LedgerError && err.status === 403
  );

  // Admin updates Sam to also access Corner Cafe and records audit diff
  const { user: updatedSam, changes } = auth.updateUserWithDiff(
    sam.id,
    { allSystemsAccess: false, allowedLedgerIds: [burgerSys.id, cafeSys.id] },
    admin.id
  );
  assert.deepEqual(updatedSam.allowedLedgerIds, [burgerSys.id, cafeSys.id]);
  assert.equal(changes.systemAccess.from, 'Burger Van');
  assert.equal(changes.systemAccess.to, 'Burger Van, Corner Cafe');

  // Login picking Corner Cafe now succeeds
  const cafeLogin = auth.login({
    username: 'sam',
    password: 'password123',
    ledgerId: cafeSys.id,
  });
  assert.equal(cafeLogin.activeLedgerId, cafeSys.id);

  // Restricting a user to 0 systems blocks login with a clear 403 error
  auth.updateUserWithDiff(
    sam.id,
    { allSystemsAccess: false, allowedLedgerIds: [] },
    admin.id
  );
  assert.throws(
    () => auth.login({ username: 'sam', password: 'password123' }),
    (err) => err instanceof LedgerError && err.status === 403
  );

  // Promoting a user to admin automatically restores all-systems access
  const { user: promoted } = auth.updateUserWithDiff(sam.id, { role: 'admin' }, admin.id);
  assert.equal(promoted.allSystemsAccess, true);
  assert.equal(auth.userCanAccessLedger(promoted, defaultSys.id), true);

  db.close();
});

test('Interactive Tutorial: Mazo Resells (Year 1) full 12-month curriculum, Try-It-Yourself validation, quizzes, replay, and year-end close', () => {
  const db = createDatabase(':memory:');
  const ledger = createLedger(db);
  const auth = createAuth(db);
  const tutorial = createTutorial(db, ledger, auth);
  const admin = auth.listUsers()[0];

  // Start tutorial: provisions dedicated AUD FY2026-27 ledger with all 45 Mazo accounts
  const started = tutorial.startOrResume(admin);
  assert.equal(started.started, true);
  assert.equal(started.totalSteps, MAZO_STEPS.length);
  assert.equal(started.completedCount, 0);
  assert.equal(started.setupSteps.length, 5);

  // Month 0 Australian Business Setup (Steps 0.1–0.5)
  for (const sid of ['0.1', '0.2', '0.3', '0.4', '0.5']) {
    const sRes = tutorial.completeSetupStep(admin, { stepId: sid });
    assert.equal(sRes.ok, true);
  }
  const sysAfterSetup = auth.getSystemSettings();
  assert.equal(sysAfterSetup.country, 'AU');
  assert.equal(sysAfterSetup.defaultCurrency, 'AUD');
  assert.equal(sysAfterSetup.timezone, 'Australia/Sydney');
  const matthewUser = auth.listUsers().find((u) => u.username === 'matthew');
  assert.ok(matthewUser);
  assert.equal(matthewUser.role, 'owner');
  assert.equal(matthewUser.allSystemsAccess, false);
  assert.deepEqual(matthewUser.allowedLedgerIds, [started.ledgerId]);

  const accounts = ledger.listAccounts(started.ledgerId);
  assert.equal(accounts.length, MAZO_ACCOUNTS.length);

  const byCode = new Map(accounts.map((a) => [a.code, a]));

  // Step 1.1 via Try-It-Yourself (manual) mode: wrong side rejected with clear validation hints
  assert.throws(
    () =>
      tutorial.postStep(admin, {
        stepId: '1.1',
        mode: 'manual',
        lines: [
          { accountId: byCode.get('3000').id, debitCents: 1000000, creditCents: 0 },
          { accountId: byCode.get('1000').id, debitCents: 0, creditCents: 1000000 },
        ],
      }),
    (err) => err instanceof LedgerError && err.status === 400 && Array.isArray(err.validationErrors)
  );

  // Step 1.1 via Try-It-Yourself with exact right Debit/Credit succeeds
  const s11 = tutorial.postStep(admin, {
    stepId: '1.1',
    mode: 'manual',
    lines: [
      { accountId: byCode.get('1000').id, debitCents: 1000000, creditCents: 0 },
      { accountId: byCode.get('3000').id, debitCents: 0, creditCents: 1000000 },
    ],
  });
  assert.equal(s11.ok, true);
  assert.equal(s11.affectedAccountIds.length, 2);

  // Walk through the rest of Q1 (steps 1.2 through 3.5)
  const q1Rest = MAZO_STEPS.filter((s) => s.quarter === 1 && s.id !== '1.1');
  let lastQ1Res = null;
  for (const s of q1Rest) {
    lastQ1Res = tutorial.postStep(admin, { stepId: s.id, mode: 'auto' });
    assert.equal(lastQ1Res.ok, true);
  }
  assert.equal(lastQ1Res.quizRequired, 1);

  // Month 4 is blocked until Q1 Quiz is passed
  assert.throws(
    () => tutorial.postStep(admin, { stepId: '4.1', mode: 'auto' }),
    (err) => err instanceof LedgerError && err.status === 400
  );

  // Wrong answer on Q1 Quiz does not unlock Q2
  const q1Wrong = tutorial.submitQuiz(admin, { quarter: 1, selectedKey: 'A' });
  assert.equal(q1Wrong.correct, false);
  assert.equal(q1Wrong.badgeTitle, null);

  // Correct answer on Q1 Quiz awards badge & unlocks Q2
  const q1Right = tutorial.submitQuiz(admin, { quarter: 1, selectedKey: MAZO_QUIZZES[0].correctKey });
  assert.equal(q1Right.correct, true);
  assert.equal(q1Right.badgeTitle, 'Q1 Mastered');

  // Complete Q2, Q3, and Q4 (all remaining steps + quizzes)
  for (const q of [2, 3, 4]) {
    const qSteps = MAZO_STEPS.filter((s) => s.quarter === q);
    let lastRes = null;
    for (const s of qSteps) {
      lastRes = tutorial.postStep(admin, { stepId: s.id, mode: 'auto' });
      assert.equal(lastRes.ok, true);
    }
    assert.equal(lastRes.quizRequired, q);
    const quizDef = MAZO_QUIZZES.find((item) => item.quarter === q);
    const qRes = tutorial.submitQuiz(admin, { quarter: q, selectedKey: quizDef.correctKey });
    assert.equal(qRes.correct, true);
    assert.equal(qRes.badgeTitle, `Q${q} Mastered`);

    const summary = ledger.getSummary(started.ledgerId);
    assert.equal(summary.totals.isTrialBalanceBalanced, true);
    assert.equal(summary.totals.isAccountingEquationBalanced, true);
  }

  // Verify Year 1 Completion & Scorecard
  const finished = tutorial.getTutorialState(admin);
  assert.equal(finished.isFinished, true);
  assert.equal(finished.completedCount, MAZO_STEPS.length);
  assert.deepEqual(finished.passedQuizzes, [1, 2, 3, 4]);
  assert.ok(finished.scorecard);
  assert.equal(finished.scorecard.totalRevenueCents, 3245000);
  assert.equal(finished.scorecard.cogsCents, 1715000);
  assert.equal(finished.scorecard.grossProfitCents, 1530000);
  assert.equal(finished.scorecard.operatingExpensesCents, 1647700);
  assert.equal(finished.scorecard.netProfitCents, -117700);
  assert.equal(finished.scorecard.securityBondCents, 450000);

  // Replay Month 10 rolls back M10–M12 + Q4 quiz cleanly while preserving Q1–Q3
  const replayed = tutorial.replayFromMonth(admin, 10);
  assert.equal(replayed.isFinished, false);
  assert.deepEqual(replayed.passedQuizzes, [1, 2, 3]);
  assert.equal(replayed.steps.find((s) => s.id === '9.4').completed, true);
  assert.equal(replayed.steps.find((s) => s.id === '10.1').completed, false);

  // Full Reset brings tutorial back to 0/48 and $0.00 ledger
  const reset = tutorial.resetTutorial(admin);
  assert.equal(reset.completedCount, 0);
  assert.deepEqual(reset.passedQuizzes, []);
  const zeroSummary = ledger.getSummary(started.ledgerId);
  assert.equal(zeroSummary.totals.assetsCents, 0);
  assert.equal(zeroSummary.totals.totalDebitCents, 0);

  db.close();
});

test('Database-Per-System Catalog: separate SQLite DBs, isolated users, catalog admin, backup, archive, delete, and lossless legacy migration', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'entry-catalog-test-'));
  try {
    // 1. Test fresh Catalog with 2 separate SQLite databases
    const cat = createCatalog(tmpDir);
    const catLogin = cat.loginCatalogAdmin({ username: 'admin', password: 'admin' });
    assert.equal(catLogin.user.role, 'catalog_admin');

    const burgerSys = cat.createSystem(
      {
        name: 'Burger Van',
        currency: 'AUD',
        initialAdmin: { username: 'sam_admin', password: 'sampassword123', displayName: 'Sam Admin' },
      },
      catLogin.user.username
    );
    const cafeSys = cat.createSystem(
      {
        name: 'Corner Cafe',
        currency: 'AUD',
        initialAdmin: { username: 'mia_admin', password: 'miapassword123', displayName: 'Mia Admin' },
      },
      catLogin.user.username
    );

    // Confirm physically separate .db files exist on disk
    assert.ok(fs.existsSync(path.join(cat.systemsDir, burgerSys.dbFilename)));
    assert.ok(fs.existsSync(path.join(cat.systemsDir, cafeSys.dbFilename)));

    // Confirm complete user isolation between the two SQLite databases
    const burgerCtx = cat.getSystemContext(burgerSys.slug);
    const cafeCtx = cat.getSystemContext(cafeSys.slug);
    assert.ok(burgerCtx.auth.login({ username: 'sam_admin', password: 'sampassword123' }).user);
    assert.throws(
      () => cafeCtx.auth.login({ username: 'sam_admin', password: 'sampassword123' }),
      (err) => err instanceof LedgerError && err.status === 401
    );
    assert.ok(cafeCtx.auth.login({ username: 'mia_admin', password: 'miapassword123' }).user);

    // Backup produces a valid .zip archive bundling the SQLite .db + attachments/ + manifest.json
    fs.writeFileSync(path.join(burgerCtx.db.attachmentsDir, 'receipt-1.txt'), 'sample receipt');
    const backup = cat.backupSystemDatabase(burgerSys.id, catLogin.user.username);
    assert.ok(backup.filename.startsWith('burger-van-'));
    assert.ok(backup.filename.endsWith('.zip'));
    assert.equal(backup.buffer.subarray(0, 4).toString('hex'), '504b0304'); // PK\x03\x04 ZIP header
    const zipStr = backup.buffer.toString('latin1');
    assert.ok(zipStr.includes('burger-van.db'));
    assert.ok(zipStr.includes('attachments/receipt-1.txt'));
    assert.ok(zipStr.includes('manifest.json'));

    // Archive hides from active list; restore brings it back
    cat.setSystemArchived(cafeSys.id, true, catLogin.user.username);
    assert.equal(cat.listSystems({ includeArchived: false }).some((s) => s.id === cafeSys.id), false);
    assert.equal(cat.listSystems({ includeArchived: true }).some((s) => s.id === cafeSys.id), true);
    cat.setSystemArchived(cafeSys.id, false, catLogin.user.username);
    assert.equal(cat.listSystems({ includeArchived: false }).some((s) => s.id === cafeSys.id), true);

    // Delete closes DB handle and removes .db file from disk
    cat.deleteSystem(cafeSys.id, catLogin.user.username);
    assert.equal(fs.existsSync(path.join(cat.systemsDir, cafeSys.dbFilename)), false);

    cat.closeAll();

    // 2. Test lossless automatic migration from a legacy single ledger.db
    const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'entry-migrate-test-'));
    try {
      const legacyPath = path.join(migDir, 'ledger.db');
      const legacyDb = createDatabase(legacyPath);
      const legacyAuth = createAuth(legacyDb);
      const legacyLedger = createLedger(legacyDb);
      const legacyAdmin = legacyAuth.listUsers()[0];
      legacyAuth.changeMyPassword(legacyAdmin.id, {
        currentPassword: 'admin',
        newPassword: 'MySecretPassword1!',
      });
      const second = legacyLedger.createLedgerSystem({ name: 'Side Hustle', currency: 'AUD' }, legacyAdmin);
      assert.ok(second.id);
      legacyDb.close();

      // Run migration
      const migratedCat = openOrMigrateCatalog(migDir);
      // Backup created
      assert.ok(fs.existsSync(path.join(migDir, 'ledger.db.pre-split.bak')));
      // Existing admin password carried over into catalog_users
      const migLogin = migratedCat.loginCatalogAdmin({
        username: 'admin',
        password: 'MySecretPassword1!',
      });
      assert.equal(migLogin.user.username, 'admin');
      // Both systems exist as separate .db files
      const migratedSystems = migratedCat.listSystems({ includeArchived: true });
      assert.equal(migratedSystems.length, 2);
      for (const s of migratedSystems) {
        assert.ok(fs.existsSync(path.join(migratedCat.systemsDir, s.dbFilename)));
      }
      migratedCat.closeAll();
    } finally {
      fs.rmSync(migDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('International Tax Engine supports Australian GST/BAS, UK VAT, US Sales Tax, Custom Codes, and Settlement', () => {
  // Exact integer-cent tax breakdown helper
  assert.deepEqual(calculateTaxBreakdown({ amountCents: 11000, rateBps: 1000, priceMode: 'inclusive' }), {
    netCents: 10000,
    taxCents: 1000,
    grossCents: 11000,
    rateBps: 1000,
    priceMode: 'inclusive',
  });
  assert.deepEqual(calculateTaxBreakdown({ amountCents: 10000, rateBps: 1000, priceMode: 'exclusive' }), {
    netCents: 10000,
    taxCents: 1000,
    grossCents: 11000,
    rateBps: 1000,
    priceMode: 'exclusive',
  });
  assert.deepEqual(calculateTaxBreakdown({ amountCents: 10000, rateBps: 825, priceMode: 'exclusive' }), {
    netCents: 10000,
    taxCents: 825,
    grossCents: 10825,
    rateBps: 825,
    priceMode: 'exclusive',
  });

  // 1. Australia (AU) — 10% GST + ATO BAS + Settlement
  {
    const db = createDatabase(':memory:');
    const ledger = createLedger(db);
    const auth = createAuth(db);
    const tax = createTaxEngine(db, ledger);
    const admin = auth.listUsers()[0];

    const cfg = tax.applyJurisdictionPreset(undefined, {
      jurisdiction: 'AU',
      enable: true,
      taxIdNumber: '12 345 678 901',
    });
    assert.equal(cfg.settings.isTaxRegistered, true);
    assert.equal(cfg.settings.jurisdiction, 'AU');
    assert.equal(cfg.settings.taxLabel, 'GST');
    assert.ok(cfg.settings.collectedAccountId);
    assert.ok(cfg.settings.paidAccountId);

    const accounts = ledger.listAccounts();
    const cash = accounts.find((a) => a.code === '1000');
    const sales = accounts.find((a) => a.code === '4000');
    const expense = accounts.find((a) => a.code === '5000');
    const equipment = ledger.createAccount({
      code: '1510',
      name: 'Equipment',
      type: 'asset',
      subtype: 'ppe',
    });

    const gstCode = cfg.codes.find((c) => c.code === 'GST');
    const gstFree = cfg.codes.find((c) => c.code === 'GST_FREE');
    const gstCap = cfg.codes.find((c) => c.code === 'GST_CAP');

    // Sale $550 inclusive -> $500 revenue + $50 GST Collected
    const saleRes = tax.createTaxedTransaction(
      undefined,
      {
        mode: 'income',
        entryDate: '2026-07-15',
        description: 'Consulting invoice',
        amountCents: 55000,
        categoryAccountId: sales.id,
        settlementAccountId: cash.id,
        taxCodeId: gstCode.id,
        priceMode: 'inclusive',
      },
      admin
    );
    assert.equal(saleRes.breakdown.netCents, 50000);
    assert.equal(saleRes.breakdown.taxCents, 5000);

    // GST-Free export sale $200
    tax.createTaxedTransaction(
      undefined,
      {
        mode: 'income',
        entryDate: '2026-07-20',
        description: 'Export consulting',
        amountCents: 20000,
        categoryAccountId: sales.id,
        settlementAccountId: cash.id,
        taxCodeId: gstFree.id,
        priceMode: 'inclusive',
      },
      admin
    );

    // Non-capital expense $110 inclusive -> $100 expense + $10 GST Paid
    tax.createTaxedTransaction(
      undefined,
      {
        mode: 'expense',
        entryDate: '2026-08-05',
        description: 'Office supplies',
        amountCents: 11000,
        categoryAccountId: expense.id,
        settlementAccountId: cash.id,
        taxCodeId: gstCode.id,
        priceMode: 'inclusive',
      },
      admin
    );

    // Capital purchase $220 inclusive -> $200 equipment + $20 GST Paid
    tax.createTaxedTransaction(
      undefined,
      {
        mode: 'expense',
        entryDate: '2026-08-10',
        description: 'Laptop stand & dock',
        amountCents: 22000,
        categoryAccountId: equipment.id,
        settlementAccountId: cash.id,
        taxCodeId: gstCap.id,
        priceMode: 'inclusive',
      },
      admin
    );

    // Generate Q1 AU BAS (Jul-Sep 2026)
    const bas = tax.generateTaxReturnReport(undefined, {
      startDate: '2026-07-01',
      endDate: '2026-09-30',
    });
    const boxMap = Object.fromEntries(bas.boxes.map((b) => [b.box, b.amountCents]));
    assert.equal(boxMap['G1'], 75000); // $550 + $200 total sales
    assert.equal(boxMap['G10'], 22000); // $220 capital purchases
    assert.equal(boxMap['G11'], 11000); // $110 non-capital purchases
    assert.equal(boxMap['1A'], 5000); // $50 GST collected
    assert.equal(boxMap['1B'], 3000); // $10 + $20 GST credits
    assert.equal(bas.summary.netTaxPayableCents, 2000); // $20 net payable to ATO

    // Post BAS settlement -> clears 2200 & 2210 to $0.00
    const { entry: settleEntry } = tax.postTaxSettlement(
      undefined,
      {
        startDate: '2026-07-01',
        endDate: '2026-09-30',
        settlementDate: '2026-10-28',
        bankAccountId: cash.id,
      },
      admin
    );
    assert.ok(settleEntry.id);
    const updatedAccounts = ledger.getSummary().accounts;
    const gstCollAcc = updatedAccounts.find((a) => a.id === cfg.settings.collectedAccountId);
    const gstPaidAcc = updatedAccounts.find((a) => a.id === cfg.settings.paidAccountId);
    assert.equal(gstCollAcc.balanceCents, 0);
    assert.equal(gstPaidAcc.balanceCents, 0);

    // Custom Tax Code (12.5% Luxury / Custom)
    const customCfg = tax.createTaxCode(undefined, {
      code: 'LUXURY',
      name: 'Luxury Levy',
      ratePercent: 12.5,
      appliesTo: 'sales',
      isRecoverable: false,
      reportCategory: 'standard',
    });
    const customCode = customCfg.codes.find((c) => c.code === 'LUXURY');
    assert.equal(customCode.rateBps, 1250);
    const customTx = tax.createTaxedTransaction(
      undefined,
      {
        mode: 'income',
        entryDate: '2026-11-01',
        description: 'Specialty item',
        amountCents: 10000,
        categoryAccountId: sales.id,
        settlementAccountId: cash.id,
        taxCodeId: customCode.id,
        priceMode: 'exclusive',
      },
      admin
    );
    assert.equal(customTx.breakdown.taxCents, 1250);
    assert.equal(customTx.breakdown.grossCents, 11250);

    db.close();
  }

  // 2. United Kingdom (GB) — 20% / 5% HMRC VAT Return
  {
    const db = createDatabase(':memory:');
    const ledger = createLedger(db);
    const auth = createAuth(db);
    const tax = createTaxEngine(db, ledger);
    const admin = auth.listUsers()[0];

    const cfg = tax.applyJurisdictionPreset(undefined, { jurisdiction: 'GB', enable: true });
    const accounts = ledger.listAccounts();
    const cash = accounts.find((a) => a.code === '1000');
    const sales = accounts.find((a) => a.code === '4000');
    const expense = accounts.find((a) => a.code === '5000');
    const vat20 = cfg.codes.find((c) => c.code === 'VAT20');
    const vat5 = cfg.codes.find((c) => c.code === 'VAT5');

    // £120 inclusive @ 20% -> £100 net + £20 VAT
    tax.createTaxedTransaction(
      undefined,
      {
        mode: 'income',
        entryDate: '2026-04-10',
        description: 'UK client invoice',
        amountCents: 12000,
        categoryAccountId: sales.id,
        settlementAccountId: cash.id,
        taxCodeId: vat20.id,
        priceMode: 'inclusive',
      },
      admin
    );
    // £105 inclusive @ 5% -> £100 net + £5 VAT
    tax.createTaxedTransaction(
      undefined,
      {
        mode: 'expense',
        entryDate: '2026-04-12',
        description: 'Domestic energy',
        amountCents: 10500,
        categoryAccountId: expense.id,
        settlementAccountId: cash.id,
        taxCodeId: vat5.id,
        priceMode: 'inclusive',
      },
      admin
    );

    const vatReturn = tax.generateTaxReturnReport(undefined, {
      startDate: '2026-04-01',
      endDate: '2026-06-30',
    });
    const boxMap = Object.fromEntries(vatReturn.boxes.map((b) => [b.box, b.amountCents]));
    assert.equal(boxMap['Box 1'], 2000);
    assert.equal(boxMap['Box 4'], 500);
    assert.equal(boxMap['Box 5'], 1500);
    assert.equal(boxMap['Box 6'], 10000);
    assert.equal(boxMap['Box 7'], 10000);
    db.close();
  }

  // 3. United States (US) — 8.25% Exclusive Non-Recoverable Sales Tax
  {
    const db = createDatabase(':memory:');
    const ledger = createLedger(db);
    const auth = createAuth(db);
    const tax = createTaxEngine(db, ledger);
    const admin = auth.listUsers()[0];

    const cfg = tax.applyJurisdictionPreset(undefined, { jurisdiction: 'US', enable: true });
    assert.equal(cfg.settings.defaultPriceMode, 'exclusive');
    const accounts = ledger.listAccounts();
    const cash = accounts.find((a) => a.code === '1000');
    const sales = accounts.find((a) => a.code === '4000');
    const expense = accounts.find((a) => a.code === '5000');
    const salesTax = cfg.codes.find((c) => c.code === 'SALES_TAX');

    // Retail sale $100 exclusive @ 8.25% -> $108.25 cash, $100 sales, $8.25 Sales Tax Payable
    const saleRes = tax.createTaxedTransaction(
      undefined,
      {
        mode: 'income',
        entryDate: '2026-05-01',
        description: 'Retail order',
        amountCents: 10000,
        categoryAccountId: sales.id,
        settlementAccountId: cash.id,
        taxCodeId: salesTax.id,
        priceMode: 'exclusive',
      },
      admin
    );
    assert.equal(saleRes.breakdown.taxCents, 825);
    assert.equal(saleRes.entry.lines.length, 3);

    // Purchase $100 exclusive with non-recoverable US Use/Sales Tax -> full $108.25 stays in expense (no clearing split)
    const usPurchCfg = tax.createTaxCode(undefined, {
      code: 'US_PURCH_TAX',
      name: 'Non-Recoverable Purchase Sales Tax',
      ratePercent: 8.25,
      appliesTo: 'purchases',
      isRecoverable: false,
      reportCategory: 'standard',
    });
    const usPurchTax = usPurchCfg.codes.find((c) => c.code === 'US_PURCH_TAX');
    const expRes = tax.createTaxedTransaction(
      undefined,
      {
        mode: 'expense',
        entryDate: '2026-05-02',
        description: 'Store supplies',
        amountCents: 10000,
        categoryAccountId: expense.id,
        settlementAccountId: cash.id,
        taxCodeId: usPurchTax.id,
        priceMode: 'exclusive',
      },
      admin
    );
    assert.equal(expRes.entry.lines.length, 2);
    assert.equal(expRes.entry.lines[0].debitCents, 10825);

    const usReport = tax.generateTaxReturnReport(undefined, {
      startDate: '2026-05-01',
      endDate: '2026-05-31',
    });
    assert.equal(usReport.summary.taxCollectedCents, 825);
    assert.equal(usReport.summary.taxPaidCents, 0);
    assert.equal(usReport.summary.netTaxPayableCents, 825);
    db.close();
  }
});

test('Database-Per-System Catalog backup (.zip) and restoreSystemFromZip round-trip DB + attachments', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'entry-zip-restore-test-'));
  try {
    const cat = createCatalog(tmpDir);
    const srcSys = cat.createSystem({ name: 'Coffee Cart', currency: 'AUD' }, 'admin');
    const srcCtx = cat.getSystemContext(srcSys.slug);
    const srcAdmin = srcCtx.auth.listUsers()[0];
    const accounts = srcCtx.ledger.listAccounts();
    const cash = accounts.find((a) => a.code === '1000');
    const sales = accounts.find((a) => a.code === '4000');

    srcCtx.ledger.createJournalEntry(
      {
        entryDate: '2026-08-01',
        description: 'Morning espresso sales',
        lines: [
          { accountId: cash.id, debit: '250.00' },
          { accountId: sales.id, credit: '250.00' },
        ],
      },
      1,
      srcAdmin
    );

    // Write a sample receipt attachment into Coffee Cart's isolated attachments folder
    const srcAttDir = path.join(cat.systemsDir, srcSys.attachmentsDirname);
    fs.mkdirSync(srcAttDir, { recursive: true });
    const sampleReceipt = Buffer.from('RECEIPT-BYTES-001-COFFEE-CART', 'utf8');
    fs.writeFileSync(path.join(srcAttDir, 'receipt-001.bin'), sampleReceipt);

    // 1. Create .zip backup
    const backup = cat.backupSystemDatabase(srcSys.id, 'admin');
    assert.ok(backup.filename.endsWith('.zip'));
    assert.ok(backup.buffer.length > 100);

    // 2. Restore as a brand-new system (auto-appends "(Restored)" when name collides)
    const restoredNew = cat.restoreSystemFromZip(backup.buffer, {}, 'admin');
    assert.equal(restoredNew.mode, 'new');
    assert.equal(restoredNew.system.name, 'Coffee Cart (Restored)');
    assert.equal(restoredNew.attachmentsRestored, 1);

    const newCtx = cat.getSystemContext(restoredNew.system.slug);
    const newEntries = newCtx.ledger.listJournalEntries(1);
    assert.equal(newEntries.length, 1);
    assert.equal(newEntries[0].description, 'Morning espresso sales');
    const newCash = newCtx.ledger.getSummary(1).accounts.find((a) => a.code === '1000');
    assert.equal(newCash.balanceCents, 25000);

    // Attachment restored byte-for-byte in isolated folder
    const newAttPath = path.join(
      cat.systemsDir,
      restoredNew.system.attachmentsDirname,
      'receipt-001.bin'
    );
    assert.equal(fs.existsSync(newAttPath), true);
    assert.deepEqual(fs.readFileSync(newAttPath), sampleReceipt);

    // 3. Overwrite an existing system and verify .pre-restore safety backup is created
    const targetSys = cat.createSystem({ name: 'Target Slot', currency: 'AUD' }, 'admin');
    const overwritten = cat.restoreSystemFromZip(
      backup.buffer,
      { overwriteSystemId: targetSys.id },
      'admin'
    );
    assert.equal(overwritten.mode, 'overwrite');
    assert.equal(overwritten.system.id, targetSys.id);
    const targetCtx = cat.getSystemContext(targetSys.slug);
    assert.equal(targetCtx.ledger.listJournalEntries(1).length, 1);
    const bakFiles = fs
      .readdirSync(cat.systemsDir)
      .filter((f) => f.startsWith(`${targetSys.dbFilename}.pre-restore-`));
    assert.equal(bakFiles.length, 1);

    cat.closeAll();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
