import { normalizeUtcTimestamp, utcNowIso } from './db.js';
import { LedgerError, parseAmountToCents, validateDate } from './ledger.js';
import { actorHasPermission } from './permissions.js';

function runInTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const result = fn();
    db.exec('COMMIT;');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore
    }
    throw err;
  }
}

function endOfDayIso(dateStr) {
  const iso = validateDate(dateStr);
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr).trim())) {
    return `${iso.slice(0, 10)}T23:59:59.999Z`;
  }
  return iso;
}

/* ============================================================================
 * CSV & OFX / QFX Bank Statement Parser (Pure, Zero-Dependency)
 * ============================================================================ */

function parseCsvRows(text, delimiter = ',') {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      if (quoted && text[i + 1] === '"') { field += '"'; i += 1; }
      else quoted = !quoted;
    } else if (!quoted && ch === delimiter) {
      row.push(field.trim()); field = '';
    } else if (!quoted && (ch === '\n' || ch === '\r')) {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field.trim());
      if (row.some(Boolean)) rows.push(row);
      row = []; field = '';
    } else field += ch;
  }
  if (quoted) throw new LedgerError('CSV contains an unterminated quoted field.', 400);
  row.push(field.trim());
  if (row.some(Boolean)) rows.push(row);
  return rows;
}

function isStatementDate(date) {
  if (!date) return false;
  const parsed = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

function parseFlexibleDateToIso(raw, dateFormat = 'DMY') {
  const str = String(raw || '').trim();
  if (!str) return null;

  // OFX timestamp: YYYYMMDD or YYYYMMDDHHMMSS
  const ofxMatch = str.match(/^(\d{4})(\d{2})(\d{2})/);
  if (ofxMatch && !str.includes('-') && !str.includes('/')) {
    const y = Number(ofxMatch[1]);
    const m = Number(ofxMatch[2]);
    const d = Number(ofxMatch[3]);
    if (y >= 1990 && y <= 2099 && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return `${ofxMatch[1]}-${ofxMatch[2]}-${ofxMatch[3]}`;
    }
  }

  // ISO YYYY-MM-DD or YYYY/MM/DD
  const isoMatch = str.match(/^((?:19|20)\d{2})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (isoMatch) {
    const y = Number(isoMatch[1]);
    const m = Number(isoMatch[2]);
    const d = Number(isoMatch[3]);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  // Numeric DD/MM/YYYY or MM/DD/YYYY
  const numMatch = str.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/);
  if (numMatch) {
    const p1 = Number(numMatch[1]);
    const p2 = Number(numMatch[2]);
    let y = Number(numMatch[3]);
    if (numMatch[3].length === 2) y = y <= 69 ? 2000 + y : 1900 + y;
    const pref = String(dateFormat || 'DMY').toUpperCase();
    let day;
    let month;
    if (p1 > 12 && p2 <= 12) {
      day = p1;
      month = p2;
    } else if (p2 > 12 && p1 <= 12) {
      month = p1;
      day = p2;
    } else if (pref.startsWith('MDY')) {
      month = p1;
      day = p2;
    } else {
      day = p1;
      month = p2;
    }
    if (y >= 1990 && y <= 2099 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${String(y).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }

  return null;
}

function parseStatementMoneyToCents(raw) {
  if (raw === null || raw === undefined) return null;
  let str = String(raw).trim();
  if (!str) return null;
  let neg = false;
  if (str.startsWith('(') && str.endsWith(')')) {
    neg = true;
    str = str.slice(1, -1).trim();
  }
  if (str.endsWith('-')) {
    neg = true;
    str = str.slice(0, -1).trim();
  }
  if (str.startsWith('-')) {
    neg = true;
    str = str.slice(1).trim();
  }
  if (str.startsWith('+')) {
    str = str.slice(1).trim();
  }
  str = str.replace(/^(?:AUD|USD|NZD|GBP|EUR|A\$|US\$|NZ\$|\$|£|€)\s*/i, '');
  if (str.startsWith('-')) {
    neg = true;
    str = str.slice(1).trim();
  }
  str = str.replace(/,/g, '').trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(str)) return null;
  const cents = Math.round(Number(str) * 100);
  if (!Number.isSafeInteger(cents)) return null;
  return neg ? -cents : cents;
}

function parseOfxStatement(text, { invertSign = false } = {}) {
  const transactions = [];
  const blocks = String(text || '').split(/<STMTTRN>/i).slice(1);

  blocks.forEach((rawBlock, idx) => {
    const block = rawBlock.split(/<\/STMTTRN>/i)[0] || rawBlock;
    const readTag = (tag) => {
      const m = block.match(new RegExp(`<${tag}>([^<\\r\\n]+)`, 'i'));
      return m ? m[1].trim() : '';
    };
    const dtPosted = readTag('DTPOSTED');
    const trnAmt = readTag('TRNAMT');
    const name = readTag('NAME');
    const memo = readTag('MEMO');
    const fitid = readTag('FITID');

    const date = parseFlexibleDateToIso(dtPosted, 'YMD');
    let amountCents = parseStatementMoneyToCents(trnAmt);
    if (!date || amountCents === null || amountCents === 0) return;

    if (invertSign) amountCents = -amountCents;
    const description = [name, memo && memo !== name ? memo : ''].filter(Boolean).join(' — ') || 'Bank Transaction';

    transactions.push({
      id: fitid || `ofx-${idx + 1}`,
      date,
      description: description.slice(0, 180),
      amountCents,
    });
  });

  return { format: 'ofx', transactions };
}

function parseCsvStatement(text, { dateFormat = 'DMY', invertSign = false, source = 'auto', currency = '' } = {}) {
  const raw = String(text || '').replace(/^\uFEFF/, '');
  // Detect common export separators from the header, respecting quoted fields.
  const rows = [',', ';', '\t'].map((delimiter) => parseCsvRows(raw, delimiter))
    .sort((a, b) => (b[0]?.length || 0) - (a[0]?.length || 0))[0];
  if (rows.length < 2) throw new LedgerError('CSV statement must contain a header row and at least one transaction row.', 400);
  const headers = rows[0].map((h) => h.toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim());
  const findCol = (patterns) => {
    for (const pattern of patterns) {
      const index = headers.findIndex((h) => pattern.test(h));
      if (index !== -1) return index;
    }
    return -1;
  };
  const paypal = source === 'paypal' || (source === 'auto' && headers.includes('net') && headers.includes('gross') && headers.includes('fee'));
  const dateCol = findCol([/^date$/, /trans.*date/, /post.*date/, /value.*date/]);
  const descCol = findCol([/^description$/, /^narrative$/, /^details?$/, /^payee$/, /^memo$/, /^merchant$/, /^name$/, /^type$/]);
  const typeCol = findCol([/^type$/]);
  const idCol = findCol([/^transaction id$/, /^reference$/, /^reference number$/, /^id$/]);
  const currencyCol = findCol([/^currency$/, /^currency code$/]);
  const statusCol = findCol([/^status$/]);
  const amountCol = paypal ? findCol([/^net$/, /^net amount$/]) : findCol([/^amount$/, /^transaction amount$/, /^net amount$/, /^net$/, /^value$/, /^amt$/]);
  const debitCol = findCol([/^debit(?: amount)?$/, /^withdrawal/, /^outflow/, /^money\s*out/, /^dr$/]);
  const creditCol = findCol([/^credit(?: amount)?$/, /^deposit/, /^inflow/, /^money\s*in/, /^cr$/]);
  if (dateCol === -1) throw new LedgerError('Could not find a Date column in the CSV header. Use Date, Description, Amount or Date, Description, Debit, Credit.', 400);
  if (amountCol === -1 && (paypal || (debitCol === -1 && creditCol === -1))) {
    throw new LedgerError(paypal ? 'PayPal CSV must include a Net column. Export transaction activity with balance-affecting transactions.' : 'Could not find an Amount (or Debit/Credit) column in the CSV header.', 400);
  }
  const transactions = [], skippedRows = [], seenIds = new Map(), currencies = new Set();
  for (let i = 1; i < rows.length; i += 1) {
    const cols = rows[i];
    const skip = (reason) => skippedRows.push({ row: i + 1, reason });
    if (cols.length !== headers.length) { skip('Column count does not match the header.'); continue; }
    const date = parseFlexibleDateToIso(cols[dateCol], dateFormat);
    if (!isStatementDate(date)) { skip('Invalid or missing date.'); continue; }
    if (paypal && statusCol !== -1 && /^(pending|denied|failed|cancelled|canceled|voided)$/i.test(cols[statusCol])) {
      skip('PayPal transaction is not completed.'); continue;
    }
    let amountCents;
    if (amountCol !== -1 && cols[amountCol] !== '') amountCents = parseStatementMoneyToCents(cols[amountCol]);
    else {
      const dr = debitCol !== -1 ? parseStatementMoneyToCents(cols[debitCol]) : null;
      const cr = creditCol !== -1 ? parseStatementMoneyToCents(cols[creditCol]) : null;
      if ((debitCol !== -1 && cols[debitCol] && dr === null) || (creditCol !== -1 && cols[creditCol] && cr === null)) {
        skip('Invalid debit or credit amount.'); continue;
      }
      amountCents = Math.abs(cr || 0) - Math.abs(dr || 0);
    }
    if (amountCents === null || amountCents === undefined) { skip('Invalid or missing amount.'); continue; }
    if (amountCents === 0) { skip('Zero amount; no balance movement.'); continue; }
    const rowCurrency = currencyCol !== -1 ? cols[currencyCol].toUpperCase() : '';
    if (currencyCol !== -1 && !/^[A-Z]{3}$/.test(rowCurrency)) { skip('Invalid or missing currency.'); continue; }
    if (rowCurrency) currencies.add(rowCurrency);
    if (currency && rowCurrency && rowCurrency !== currency.toUpperCase()) {
      throw new LedgerError(`Statement row ${i + 1} is in ${rowCurrency}, but this bookkeeping system uses ${currency}. Export only ${currency} transactions; currency conversion is not performed.`, 400);
    }
    if (invertSign) amountCents = -amountCents;
    const id = idCol !== -1 && cols[idCol] ? cols[idCol] : `csv-${i}`;
    // PayPal IDs are stable across exports. Reject conflicting repeats rather than losing money movements.
    if (paypal && idCol !== -1 && cols[idCol]) {
      const signature = `${date}:${amountCents}:${rowCurrency}`;
      if (seenIds.has(id)) {
        if (seenIds.get(id) !== signature) throw new LedgerError(`PayPal transaction ${id} has conflicting rows. Export balance-affecting activity only.`, 400);
        skip('Duplicate PayPal transaction ID.'); continue;
      }
      seenIds.set(id, signature);
    }
    const description = [descCol !== -1 ? cols[descCol] : '', paypal && typeCol !== descCol && typeCol !== -1 ? cols[typeCol] : ''].filter(Boolean).join(' — ') || `Statement row #${i}`;
    transactions.push({ id, date, description: description.slice(0, 180), amountCents });
  }
  if (currencies.size > 1) throw new LedgerError('The CSV contains multiple currencies. Export one currency per statement; currency conversion is not performed.', 400);
  if (!transactions.length) throw new LedgerError('No valid non-zero transactions found. Check the dates, amount columns, and completed transaction status.', 400);
  return { format: 'csv', source: paypal ? 'paypal' : 'bank', transactions, skippedRows };
}

export function parseBankStatement(content, options = {}) {
  const text = String(content || '').trim();
  if (!text) throw new LedgerError('Uploaded statement file is empty.', 400);
  if (/<OFX>/i.test(text) || /<STMTTRN>/i.test(text)) return parseOfxStatement(text, options);
  if (options.source && !['auto', 'bank', 'paypal'].includes(options.source)) throw new LedgerError('Choose Auto, Bank, or PayPal as the statement source.', 400);
  return parseCsvStatement(text, options);
}

/* ============================================================================
 * Reconciliation Engine
 * ============================================================================ */

export function createReconciliation(db, ledger) {
  function resolveReconcilableAccount(accountId, ledgerId) {
    const id = Number(accountId);
    if (!Number.isInteger(id) || id <= 0) {
      throw new LedgerError('Invalid account ID.');
    }
    const activeLedger = ledger.resolveLedger(ledgerId);
    const acc = ledger.listAccounts(activeLedger.id).find((a) => a.id === id);
    if (!acc) {
      throw new LedgerError('Account not found in this bookkeeping system.', 404);
    }
    if (acc.isSystem) {
      throw new LedgerError('System accounts cannot be reconciled.');
    }
    if (acc.type !== 'asset' && acc.type !== 'liability') {
      throw new LedgerError('Only Asset (Cash/Bank) and Liability (Credit Card/Loan) accounts can be reconciled.');
    }
    return { activeLedger, account: acc };
  }

  function computePreviouslyReconciledBalanceCents(accountId, debitNormal, excludeRecId = null) {
    const where = [
      'jl.account_id = ?',
      'jl.is_reconciled = 1',
      "br.status = 'completed'",
    ];
    const params = [accountId];
    if (excludeRecId !== null) {
      where.push('br.id != ?');
      params.push(excludeRecId);
    }
    const row = db
      .prepare(`
        SELECT
          COALESCE(SUM(jl.debit_cents), 0) AS debitCents,
          COALESCE(SUM(jl.credit_cents), 0) AS creditCents
        FROM journal_lines jl
        JOIN bank_reconciliations br ON br.id = jl.reconciliation_id
        WHERE ${where.join(' AND ')}
      `)
      .get(...params);

    const debit = Number(row?.debitCents || 0);
    const credit = Number(row?.creditCents || 0);
    return debitNormal ? debit - credit : credit - debit;
  }

  function mapReconciliationRow(row) {
    return {
      id: Number(row.id),
      ledgerId: Number(row.ledgerId),
      accountId: Number(row.accountId),
      statementDate: normalizeUtcTimestamp(row.statementDate),
      beginningBalanceCents: Number(row.beginningBalanceCents),
      statementEndingBalanceCents: Number(row.statementEndingBalanceCents),
      clearedBalanceCents: Number(row.clearedBalanceCents),
      differenceCents: Number(row.differenceCents),
      status: row.status,
      notes: row.notes || '',
      reconciledByUserId:
        row.reconciledByUserId !== null && row.reconciledByUserId !== undefined
          ? Number(row.reconciledByUserId)
          : null,
      reconciledByUsername: row.reconciledByUsername || '',
      createdAt: normalizeUtcTimestamp(row.createdAt),
      completedAt: row.completedAt ? normalizeUtcTimestamp(row.completedAt) : null,
    };
  }

  function selectRecRowById(reconciliationId, ledgerId = null) {
    const id = Number(reconciliationId);
    if (!Number.isInteger(id) || id <= 0) {
      throw new LedgerError('Invalid reconciliation ID.');
    }
    const row = db
      .prepare(`
        SELECT
          id,
          ledger_id AS ledgerId,
          account_id AS accountId,
          statement_date AS statementDate,
          beginning_balance_cents AS beginningBalanceCents,
          statement_ending_balance_cents AS statementEndingBalanceCents,
          cleared_balance_cents AS clearedBalanceCents,
          difference_cents AS differenceCents,
          status,
          notes,
          reconciled_by_user_id AS reconciledByUserId,
          reconciled_by_username AS reconciledByUsername,
          created_at AS createdAt,
          completed_at AS completedAt
        FROM bank_reconciliations
        WHERE id = ?
      `)
      .get(id);

    if (!row) {
      throw new LedgerError('Reconciliation not found.', 404);
    }
    if (ledgerId !== null && ledgerId !== undefined) {
      const activeLedger = ledger.resolveLedger(ledgerId);
      if (Number(row.ledgerId) !== activeLedger.id) {
        throw new LedgerError('Reconciliation does not belong to the active bookkeeping system.', 404);
      }
    }
    return row;
  }

  function buildWorkspace(recRow) {
    const rec = mapReconciliationRow(recRow);
    const { account } = resolveReconcilableAccount(rec.accountId, rec.ledgerId);
    const debitNormal = account.normalSide === 'debit';
    const statementEndMs = Date.parse(endOfDayIso(rec.statementDate.slice(0, 10)));

    // Fetch all lines on this account that are either:
    // - cleared in THIS reconciliation, OR
    // - not yet reconciled in any completed reconciliation (when in_progress)
    const rawLines = db
      .prepare(`
        SELECT
          jl.id AS lineId,
          jl.entry_id AS entryId,
          jl.debit_cents AS debitCents,
          jl.credit_cents AS creditCents,
          jl.memo,
          jl.is_reconciled AS isReconciled,
          jl.reconciliation_id AS reconciliationId,
          je.entry_date AS entryDate,
          je.description,
          je.entry_type AS entryType,
          je.merchant,
          je.voided_by_entry_id AS voidedByEntryId,
          br.status AS lineRecStatus
        FROM journal_lines jl
        JOIN journal_entries je ON je.id = jl.entry_id
        LEFT JOIN bank_reconciliations br ON br.id = jl.reconciliation_id
        WHERE jl.account_id = ?
          AND je.ledger_id = ?
          AND (
            jl.reconciliation_id = ?
            OR (
              ? = 'in_progress'
              AND (jl.is_reconciled = 0 OR jl.reconciliation_id IS NULL)
            )
          )
        ORDER BY je.entry_date ASC, je.id ASC, jl.id ASC
      `)
      .all(rec.accountId, rec.ledgerId, rec.id, rec.status);

    let clearedDepositsCents = 0;
    let clearedPaymentsCents = 0;
    let clearedNetCents = 0;
    let clearedCount = 0;
    let depositsInTransitCents = 0;
    let outstandingPaymentsCents = 0;

    const lines = rawLines.map((r) => {
      const debit = Number(r.debitCents);
      const credit = Number(r.creditCents);
      const signedAmountCents = debitNormal ? debit - credit : credit - debit;
      const isCleared = Boolean(r.isReconciled) && Number(r.reconciliationId) === rec.id;
      const entryDateIso = normalizeUtcTimestamp(r.entryDate);
      const isAfterStatementDate = Date.parse(entryDateIso) > statementEndMs;

      if (isCleared) {
        clearedCount += 1;
        clearedNetCents += signedAmountCents;
        if (signedAmountCents > 0) clearedDepositsCents += signedAmountCents;
        else clearedPaymentsCents += -signedAmountCents;
      } else if (!isAfterStatementDate) {
        if (signedAmountCents > 0) depositsInTransitCents += signedAmountCents;
        else outstandingPaymentsCents += -signedAmountCents;
      }

      return {
        lineId: Number(r.lineId),
        entryId: Number(r.entryId),
        entryDate: entryDateIso,
        description: r.description,
        merchant: r.merchant || '',
        memo: r.memo || '',
        entryType: r.entryType,
        isVoided: r.voidedByEntryId !== null,
        debitCents: debit,
        creditCents: credit,
        signedAmountCents,
        isCleared,
        isAfterStatementDate,
      };
    });

    const beginningBalanceCents =
      rec.status === 'in_progress'
        ? computePreviouslyReconciledBalanceCents(rec.accountId, debitNormal, rec.id)
        : rec.beginningBalanceCents;

    const clearedBalanceCents = beginningBalanceCents + clearedNetCents;
    const differenceCents = rec.statementEndingBalanceCents - clearedBalanceCents;

    // Book balance as of statement date (all lines <= statement date)
    const bookRow = db
      .prepare(`
        SELECT
          COALESCE(SUM(jl.debit_cents), 0) AS debitCents,
          COALESCE(SUM(jl.credit_cents), 0) AS creditCents
        FROM journal_lines jl
        JOIN journal_entries je ON je.id = jl.entry_id
        WHERE jl.account_id = ?
          AND je.ledger_id = ?
          AND je.entry_date <= ?
      `)
      .get(rec.accountId, rec.ledgerId, endOfDayIso(rec.statementDate.slice(0, 10)));
    const bookDebit = Number(bookRow?.debitCents || 0);
    const bookCredit = Number(bookRow?.creditCents || 0);
    const bookBalanceAsOfStatementCents = debitNormal ? bookDebit - bookCredit : bookCredit - bookDebit;
    const adjustedBankBalanceCents =
      rec.statementEndingBalanceCents + depositsInTransitCents - outstandingPaymentsCents;

    return {
      reconciliation: {
        ...rec,
        beginningBalanceCents,
        clearedBalanceCents,
        differenceCents,
      },
      account: {
        id: account.id,
        code: account.code,
        name: account.name,
        type: account.type,
        subtype: account.subtype,
        normalSide: account.normalSide,
      },
      summary: {
        beginningBalanceCents,
        clearedDepositsCents,
        clearedPaymentsCents,
        clearedCount,
        clearedBalanceCents,
        statementEndingBalanceCents: rec.statementEndingBalanceCents,
        differenceCents,
        bookBalanceAsOfStatementCents,
        depositsInTransitCents,
        outstandingPaymentsCents,
        adjustedBankBalanceCents,
        isReadyToFinish: differenceCents === 0 && rec.status === 'in_progress',
      },
      lines,
    };
  }

  function listReconciliations(accountId, ledgerId = null) {
    const { activeLedger, account } = resolveReconcilableAccount(accountId, ledgerId);
    const debitNormal = account.normalSide === 'debit';

    const rows = db
      .prepare(`
        SELECT
          id,
          ledger_id AS ledgerId,
          account_id AS accountId,
          statement_date AS statementDate,
          beginning_balance_cents AS beginningBalanceCents,
          statement_ending_balance_cents AS statementEndingBalanceCents,
          cleared_balance_cents AS clearedBalanceCents,
          difference_cents AS differenceCents,
          status,
          notes,
          reconciled_by_user_id AS reconciledByUserId,
          reconciled_by_username AS reconciledByUsername,
          created_at AS createdAt,
          completed_at AS completedAt
        FROM bank_reconciliations
        WHERE ledger_id = ? AND account_id = ?
        ORDER BY CASE WHEN status = 'in_progress' THEN 0 ELSE 1 END, statement_date DESC, id DESC
      `)
      .all(activeLedger.id, account.id);

    const activeRow = rows.find((r) => r.status === 'in_progress') || null;
    const history = rows.filter((r) => r.status === 'completed').map(mapReconciliationRow);
    const lastEndingBalanceCents = computePreviouslyReconciledBalanceCents(account.id, debitNormal);

    return {
      account: {
        id: account.id,
        code: account.code,
        name: account.name,
        type: account.type,
        subtype: account.subtype,
        normalSide: account.normalSide,
      },
      activeWorkspace: activeRow ? buildWorkspace(activeRow) : null,
      history,
      lastEndingBalanceCents,
    };
  }

  function getReconciliation(reconciliationId, ledgerId = null) {
    const row = selectRecRowById(reconciliationId, ledgerId);
    return buildWorkspace(row);
  }

  function startOrUpdateReconciliation(
    {
      accountId,
      statementDate,
      statementEndingBalance,
      statementEndingBalanceCents,
      notes = '',
    } = {},
    ledgerId = null,
    actor = null
  ) {
    if (actor && !actorHasPermission(actor, 'journal.create')) {
      throw new LedgerError('Permission "journal.create" is required to reconcile accounts.', 403);
    }

    const { activeLedger, account } = resolveReconcilableAccount(accountId, ledgerId);
    const validDate = validateDate(statementDate);
    const endingCents =
      statementEndingBalanceCents !== undefined && statementEndingBalanceCents !== null && statementEndingBalanceCents !== ''
        ? Number(statementEndingBalanceCents)
        : parseAmountToCents(statementEndingBalance);

    if (!Number.isSafeInteger(endingCents)) {
      throw new LedgerError('Enter a valid statement ending balance.');
    }
    const cleanNotes = typeof notes === 'string' ? notes.trim().slice(0, 300) : '';
    const debitNormal = account.normalSide === 'debit';

    const recId = runInTransaction(db, () => {
      const existing = db
        .prepare(
          "SELECT id FROM bank_reconciliations WHERE ledger_id = ? AND account_id = ? AND status = 'in_progress' LIMIT 1"
        )
        .get(activeLedger.id, account.id);

      const beginningCents = computePreviouslyReconciledBalanceCents(
        account.id,
        debitNormal,
        existing ? Number(existing.id) : null
      );

      if (existing) {
        db.prepare(`
          UPDATE bank_reconciliations
          SET statement_date = ?, beginning_balance_cents = ?, statement_ending_balance_cents = ?, notes = ?
          WHERE id = ?
        `).run(validDate, beginningCents, endingCents, cleanNotes, Number(existing.id));
        return Number(existing.id);
      }

      const info = db
        .prepare(`
          INSERT INTO bank_reconciliations (
            ledger_id,
            account_id,
            statement_date,
            beginning_balance_cents,
            statement_ending_balance_cents,
            cleared_balance_cents,
            difference_cents,
            status,
            notes,
            reconciled_by_user_id,
            reconciled_by_username,
            created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'in_progress', ?, ?, ?, ?)
        `)
        .run(
          activeLedger.id,
          account.id,
          validDate,
          beginningCents,
          endingCents,
          beginningCents,
          endingCents - beginningCents,
          cleanNotes,
          actor?.id ?? null,
          actor?.username || 'system',
          utcNowIso()
        );
      return Number(info.lastInsertRowid);
    });

    return getReconciliation(recId, activeLedger.id);
  }

  function setReconciliationLines(
    reconciliationId,
    { lineIds = [], cleared = true } = {},
    ledgerId = null,
    actor = null
  ) {
    if (actor && !actorHasPermission(actor, 'journal.create')) {
      throw new LedgerError('Permission "journal.create" is required to update reconciliation lines.', 403);
    }
    if (!Array.isArray(lineIds) || lineIds.length === 0) {
      throw new LedgerError('Provide at least one journal line ID.');
    }

    const recRow = selectRecRowById(reconciliationId, ledgerId);
    if (recRow.status !== 'in_progress') {
      throw new LedgerError('Completed reconciliations cannot be edited. Reopen it first.', 409);
    }

    const wantCleared = Boolean(cleared);
    runInTransaction(db, () => {
      const checkLine = db.prepare(`
        SELECT
          jl.id,
          jl.account_id AS accountId,
          jl.is_reconciled AS isReconciled,
          jl.reconciliation_id AS reconciliationId,
          je.ledger_id AS ledgerId,
          br.status AS recStatus
        FROM journal_lines jl
        JOIN journal_entries je ON je.id = jl.entry_id
        LEFT JOIN bank_reconciliations br ON br.id = jl.reconciliation_id
        WHERE jl.id = ?
      `);
      const updateLine = db.prepare(
        'UPDATE journal_lines SET is_reconciled = ?, reconciliation_id = ? WHERE id = ?'
      );

      for (const rawId of lineIds) {
        const lId = Number(rawId);
        if (!Number.isInteger(lId) || lId <= 0) {
          throw new LedgerError(`Invalid journal line ID: ${rawId}`);
        }
        const line = checkLine.get(lId);
        if (!line || Number(line.ledgerId) !== Number(recRow.ledgerId) || Number(line.accountId) !== Number(recRow.accountId)) {
          throw new LedgerError(`Journal line #${lId} does not belong to this account.`, 400);
        }
        if (line.recStatus === 'completed' && Number(line.reconciliationId) !== Number(recRow.id)) {
          throw new LedgerError(`Journal line #${lId} is already locked in completed reconciliation #${line.reconciliationId}.`, 409);
        }

        if (wantCleared) {
          updateLine.run(1, Number(recRow.id), lId);
        } else if (Number(line.reconciliationId) === Number(recRow.id)) {
          updateLine.run(0, null, lId);
        }
      }
    });

    const workspace = getReconciliation(recRow.id, recRow.ledgerId);
    db.prepare(
      'UPDATE bank_reconciliations SET beginning_balance_cents = ?, cleared_balance_cents = ?, difference_cents = ? WHERE id = ?'
    ).run(
      workspace.summary.beginningBalanceCents,
      workspace.summary.clearedBalanceCents,
      workspace.summary.differenceCents,
      recRow.id
    );
    return workspace;
  }

  function postReconciliationAdjustment(
    reconciliationId,
    {
      entryDate = null,
      description = '',
      amount,
      amountCents,
      direction = 'decrease',
      offsetAccountId,
      memo = '',
    } = {},
    ledgerId = null,
    actor = null
  ) {
    if (actor && !actorHasPermission(actor, 'journal.create')) {
      throw new LedgerError('Permission "journal.create" is required to post reconciliation adjustments.', 403);
    }

    const recRow = selectRecRowById(reconciliationId, ledgerId);
    if (recRow.status !== 'in_progress') {
      throw new LedgerError('Reconciliation is not in progress.', 409);
    }

    const { account } = resolveReconcilableAccount(recRow.accountId, recRow.ledgerId);
    const debitNormal = account.normalSide === 'debit';

    const cents =
      amountCents !== undefined && amountCents !== null && amountCents !== ''
        ? Math.abs(Number(amountCents))
        : Math.abs(parseAmountToCents(amount));
    if (!Number.isSafeInteger(cents) || cents <= 0) {
      throw new LedgerError('Adjustment amount must be greater than $0.00.');
    }

    const offsetId = Number(offsetAccountId);
    if (!Number.isInteger(offsetId) || offsetId <= 0 || offsetId === account.id) {
      throw new LedgerError('Select a valid offset account different from the account being reconciled.');
    }

    const isIncrease = String(direction).toLowerCase() === 'increase';
    const bankLineIsDebit = debitNormal ? isIncrease : !isIncrease;

    const cleanDesc =
      typeof description === 'string' && description.trim()
        ? description.trim()
        : isIncrease
          ? 'Bank interest / deposit adjustment'
          : 'Bank service charge / fee';

    const useDate =
      entryDate && String(entryDate).trim()
        ? entryDate
        : normalizeUtcTimestamp(recRow.statementDate).slice(0, 10);

    const entry = ledger.createJournalEntry(
      {
        entryDate: useDate,
        description: cleanDesc,
        lines: bankLineIsDebit
          ? [
              { accountId: account.id, debitCents: cents, creditCents: 0, memo },
              { accountId: offsetId, debitCents: 0, creditCents: cents, memo },
            ]
          : [
              { accountId: offsetId, debitCents: cents, creditCents: 0, memo },
              { accountId: account.id, debitCents: 0, creditCents: cents, memo },
            ],
      },
      recRow.ledgerId,
      actor
    );

    const bankLine = entry.lines.find((l) => l.accountId === account.id);
    if (bankLine) {
      setReconciliationLines(recRow.id, { lineIds: [bankLine.id], cleared: true }, recRow.ledgerId, actor);
    }

    return {
      entry,
      workspace: getReconciliation(recRow.id, recRow.ledgerId),
    };
  }

  function importAndMatchStatement(
    reconciliationId,
    { content, dateFormat = 'DMY', invertSign = null, autoClear = true, source = 'auto' } = {},
    ledgerId = null,
    actor = null
  ) {
    if (actor && !actorHasPermission(actor, 'journal.create')) {
      throw new LedgerError('Permission "journal.create" is required to import bank statements.', 403);
    }
    if (Buffer.byteLength(String(content || ''), 'utf8') > 10 * 1024 * 1024) {
      throw new LedgerError('Statement files must be no larger than 10 MB.', 413);
    }
    const recRow = selectRecRowById(reconciliationId, ledgerId);
    if (recRow.status !== 'in_progress') {
      throw new LedgerError('Cannot import into a completed reconciliation.', 409);
    }

    const workspaceBefore = buildWorkspace(recRow);
    const isCreditCard = workspaceBefore.account.normalSide === 'credit';
    const effectiveInvert = invertSign !== null && invertSign !== undefined ? Boolean(invertSign) : isCreditCard;

    const parsed = parseBankStatement(content, {
      dateFormat,
      source,
      currency: ledger.resolveLedger(recRow.ledgerId).currency,
      invertSign: effectiveInvert,
    });

    const candidateLines = workspaceBefore.lines;
    const usedLineIds = new Set();
    const matched = [];
    const unmatched = [];
    const autoClearLineIds = [];

    for (const tx of parsed.transactions) {
      const txMs = Date.parse(`${tx.date}T00:00:00Z`);
      let bestLine = null;
      let bestDiffDays = Infinity;

      for (const line of candidateLines) {
        if (usedLineIds.has(line.lineId)) continue;
        if (line.signedAmountCents !== tx.amountCents) continue;

        const lineDayMs = Date.parse(`${line.entryDate.slice(0, 10)}T00:00:00Z`);
        const diffDays = Math.abs(txMs - lineDayMs) / 86400000;
        if (diffDays <= 5 && diffDays < bestDiffDays) {
          bestDiffDays = diffDays;
          bestLine = line;
        }
      }

      if (bestLine) {
        usedLineIds.add(bestLine.lineId);
        matched.push({
          statementTx: tx,
          matchedLineId: bestLine.lineId,
          matchedEntryId: bestLine.entryId,
          dateDiffDays: Math.round(bestDiffDays),
        });
        if (autoClear && !bestLine.isCleared) autoClearLineIds.push(bestLine.lineId);
      } else {
        unmatched.push(tx);
      }
    }

    let workspace = workspaceBefore;
    if (autoClear && autoClearLineIds.length > 0) {
      workspace = setReconciliationLines(
        recRow.id,
        { lineIds: autoClearLineIds, cleared: true },
        recRow.ledgerId,
        actor
      );
    }

    return {
      format: parsed.format,
      source: parsed.source || 'bank',
      skippedRows: parsed.skippedRows || [],
      totalImported: parsed.transactions.length,
      matchedCount: matched.length,
      unmatchedCount: unmatched.length,
      matched,
      unmatched,
      workspace,
    };
  }

  function completeReconciliation(reconciliationId, ledgerId = null, actor = null) {
    if (actor && !actorHasPermission(actor, 'journal.create')) {
      throw new LedgerError('Permission "journal.create" is required to finish a reconciliation.', 403);
    }

    const recRow = selectRecRowById(reconciliationId, ledgerId);
    if (recRow.status !== 'in_progress') {
      throw new LedgerError('This reconciliation is already completed.', 409);
    }

    const completedId = runInTransaction(db, () => {
      const live = buildWorkspace(recRow);
      if (live.summary.differenceCents !== 0) {
        throw new LedgerError(
          `Cannot complete reconciliation: difference is $${(Math.abs(live.summary.differenceCents) / 100).toFixed(2)}. Adjust cleared items or post missing bank fees/interest until the difference is $0.00.`,
          400
        );
      }

      db.prepare(`
        UPDATE bank_reconciliations
        SET
          beginning_balance_cents = ?,
          cleared_balance_cents = ?,
          difference_cents = 0,
          status = 'completed',
          reconciled_by_user_id = ?,
          reconciled_by_username = ?,
          completed_at = ?
        WHERE id = ?
      `).run(
        live.summary.beginningBalanceCents,
        live.summary.clearedBalanceCents,
        actor?.id ?? null,
        actor?.username || 'system',
        utcNowIso(),
        recRow.id
      );

      return recRow.id;
    });

    return getReconciliation(completedId, recRow.ledgerId);
  }

  function reopenReconciliation(reconciliationId, ledgerId = null, actor = null) {
    if (actor && !actorHasPermission(actor, 'journal.void')) {
      throw new LedgerError('Permission "journal.void" is required to reopen a completed reconciliation.', 403);
    }

    const recRow = selectRecRowById(reconciliationId, ledgerId);
    if (recRow.status !== 'completed') {
      throw new LedgerError('Only completed reconciliations can be reopened.', 400);
    }

    const activeLedger = ledger.resolveLedger(recRow.ledgerId);
    if (
      activeLedger.lockThroughDate &&
      Date.parse(normalizeUtcTimestamp(recRow.statementDate)) <= Date.parse(activeLedger.lockThroughDate)
    ) {
      throw new LedgerError(
        `Cannot reopen a reconciliation inside a locked period (locked through ${activeLedger.lockThroughDate.slice(0, 10)}).`,
        423
      );
    }

    runInTransaction(db, () => {
      const inProgress = db
        .prepare(
          "SELECT id FROM bank_reconciliations WHERE ledger_id = ? AND account_id = ? AND status = 'in_progress' LIMIT 1"
        )
        .get(recRow.ledgerId, recRow.accountId);
      if (inProgress) {
        throw new LedgerError(
          'Finish or cancel the active in-progress reconciliation on this account before reopening a prior one.',
          409
        );
      }

      const latestCompleted = db
        .prepare(`
          SELECT id
          FROM bank_reconciliations
          WHERE ledger_id = ? AND account_id = ? AND status = 'completed'
          ORDER BY statement_date DESC, id DESC
          LIMIT 1
        `)
        .get(recRow.ledgerId, recRow.accountId);

      if (!latestCompleted || Number(latestCompleted.id) !== Number(recRow.id)) {
        throw new LedgerError(
          'Only the most recent completed reconciliation for this account can be reopened.',
          409
        );
      }

      db.prepare(
        "UPDATE bank_reconciliations SET status = 'in_progress', completed_at = '' WHERE id = ?"
      ).run(recRow.id);
    });

    return getReconciliation(recRow.id, recRow.ledgerId);
  }

  function cancelReconciliation(reconciliationId, ledgerId = null, actor = null) {
    if (actor && !actorHasPermission(actor, 'journal.create')) {
      throw new LedgerError('Permission "journal.create" is required to cancel a reconciliation.', 403);
    }

    const recRow = selectRecRowById(reconciliationId, ledgerId);
    if (recRow.status !== 'in_progress') {
      throw new LedgerError('Only in-progress reconciliations can be cancelled.', 409);
    }

    runInTransaction(db, () => {
      db.prepare(
        'UPDATE journal_lines SET is_reconciled = 0, reconciliation_id = NULL WHERE reconciliation_id = ?'
      ).run(recRow.id);
      db.prepare('DELETE FROM bank_reconciliations WHERE id = ?').run(recRow.id);
    });

    return { cancelledId: Number(recRow.id), accountId: Number(recRow.accountId) };
  }

  return {
    listReconciliations,
    getReconciliation,
    startOrUpdateReconciliation,
    setReconciliationLines,
    postReconciliationAdjustment,
    importAndMatchStatement,
    completeReconciliation,
    reopenReconciliation,
    cancelReconciliation,
  };
}
