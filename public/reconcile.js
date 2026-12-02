import {
  formatDateInZone,
  utcIsoToLocalDateInput,
} from '/time.js';

/**
 * Bank & Credit Card Reconciliation Modal Controller (Phase 3)
 */
export function initReconciliationUI({
  getState,
  setState,
  renderAll,
  api,
  ledgerUrl,
  formatCents,
  escapeHtml,
  todayISO,
  userTimezone,
  hasPerm,
  showToast,
  buildGroupedAccountOptions,
}) {
  const els = {
    dialog: document.getElementById('reconcile-dialog'),
    title: document.getElementById('reconcile-dialog-title'),
    accountBadge: document.getElementById('rec-account-badge'),
    subtitle: document.getElementById('rec-dialog-subtitle'),
    closeBtn: document.getElementById('close-reconcile-dialog'),
    startPanel: document.getElementById('rec-start-panel'),
    startForm: document.getElementById('rec-start-form'),
    beginningDisplay: document.getElementById('rec-beginning-display'),
    statementDate: document.getElementById('rec-statement-date'),
    endingBalance: document.getElementById('rec-ending-balance'),
    notes: document.getElementById('rec-notes'),
    startSubmitBtn: document.getElementById('rec-start-submit-btn'),
    backToWorkspaceBtn: document.getElementById('rec-back-to-workspace-btn'),
    historyTbody: document.getElementById('rec-history-tbody'),
    workspacePanel: document.getElementById('rec-workspace-panel'),
    sumBeginning: document.getElementById('rec-sum-beginning'),
    sumCleared: document.getElementById('rec-sum-cleared'),
    sumEnding: document.getElementById('rec-sum-ending'),
    sumDiff: document.getElementById('rec-sum-diff'),
    diffCard: document.getElementById('rec-diff-card'),
    bankBookBar: document.getElementById('rec-bank-book-bar'),
    importFile: document.getElementById('rec-import-file'),
    importSource: document.getElementById('rec-import-source'),
    importDateFormat: document.getElementById('rec-import-date-format'),
    importAutoClear: document.getElementById('rec-import-auto-clear'),
    toggleAdjBtn: document.getElementById('rec-toggle-adj-btn'),
    clearToDateBtn: document.getElementById('rec-clear-to-date-btn'),
    editInfoBtn: document.getElementById('rec-edit-info-btn'),
    adjForm: document.getElementById('rec-adj-form'),
    adjDate: document.getElementById('rec-adj-date'),
    adjDir: document.getElementById('rec-adj-dir'),
    adjAmount: document.getElementById('rec-adj-amount'),
    adjOffset: document.getElementById('rec-adj-offset'),
    adjDesc: document.getElementById('rec-adj-desc'),
    adjSubmit: document.getElementById('rec-adj-submit'),
    unmatchedBox: document.getElementById('rec-unmatched-box'),
    importSummary: document.getElementById('rec-import-summary'),
    unmatchedList: document.getElementById('rec-unmatched-list'),
    dismissImport: document.getElementById('rec-dismiss-import'),
    colOut: document.getElementById('rec-col-out'),
    colIn: document.getElementById('rec-col-in'),
    linesTbody: document.getElementById('rec-lines-tbody'),
    finishBtn: document.getElementById('rec-finish-btn'),
    saveCloseBtn: document.getElementById('rec-save-close-btn'),
    cancelBtn: document.getElementById('rec-cancel-btn'),
  };

  let activeAccountId = null;
  let activeWorkspace = null;
  let historyList = [];
  let lastEndingCents = 0;
  let unmatchedRows = [];

  function centsToPlain(cents) {
    const sign = cents < 0 ? '-' : '';
    return `${sign}${(Math.abs(cents) / 100).toFixed(2)}`;
  }

  function showStartView(editingExisting = false) {
    els.startPanel.classList.remove('hidden');
    els.workspacePanel.classList.add('hidden');
    els.backToWorkspaceBtn.classList.toggle('hidden', !editingExisting);
    els.startSubmitBtn.textContent = editingExisting ? 'Update Statement Info' : 'Start Reconciliation';

    if (editingExisting && activeWorkspace) {
      const rec = activeWorkspace.reconciliation;
      els.beginningDisplay.value = formatCents(activeWorkspace.summary.beginningBalanceCents);
      els.statementDate.value = utcIsoToLocalDateInput(rec.statementDate, userTimezone()) || todayISO();
      els.endingBalance.value = centsToPlain(rec.statementEndingBalanceCents);
      els.notes.value = rec.notes || '';
    } else {
      els.beginningDisplay.value = formatCents(lastEndingCents);
      els.statementDate.value = todayISO();
      els.endingBalance.value = '';
      els.notes.value = '';
    }
    renderHistory();
  }

  function renderHistory() {
    if (!historyList.length) {
      els.historyTbody.innerHTML = `
        <tr><td colspan="5" class="empty-state" style="padding: 16px;">No completed reconciliations for this account yet.</td></tr>
      `;
      return;
    }

    const canReopen = hasPerm('journal.void') && !activeWorkspace;
    els.historyTbody.innerHTML = historyList
      .map((rec, idx) => {
        const reopenBtn =
          idx === 0 && canReopen
            ? `<button type="button" class="btn btn-ghost btn-sm" data-reopen-rec="${rec.id}">Reopen</button>`
            : '<span class="muted">—</span>';
        return `
          <tr>
            <td class="code">${escapeHtml(formatDateInZone(rec.statementDate, getState().user))}</td>
            <td class="num money">${formatCents(rec.beginningBalanceCents)}</td>
            <td class="num money"><strong>${formatCents(rec.statementEndingBalanceCents)}</strong></td>
            <td class="muted">${escapeHtml(rec.reconciledByUsername || 'system')}</td>
            <td class="num">${reopenBtn}</td>
          </tr>
        `;
      })
      .join('');
  }

  function renderWorkspace() {
    if (!activeWorkspace) return;
    const { reconciliation: rec, account, summary, lines } = activeWorkspace;
    const isCreditCard = account.normalSide === 'credit';

    els.startPanel.classList.add('hidden');
    els.workspacePanel.classList.remove('hidden');

    els.sumBeginning.textContent = formatCents(summary.beginningBalanceCents);
    els.sumCleared.textContent = formatCents(summary.clearedBalanceCents);
    els.sumEnding.textContent = formatCents(summary.statementEndingBalanceCents);
    els.sumDiff.textContent =
      summary.differenceCents === 0
        ? `${formatCents(0)} ✓`
        : formatCents(summary.differenceCents);

    els.diffCard.classList.toggle('rec-diff-ok', summary.differenceCents === 0);
    els.diffCard.classList.toggle('rec-diff-err', summary.differenceCents !== 0);
    els.finishBtn.disabled = !summary.isReadyToFinish;

    const stmtDateFormatted = formatDateInZone(rec.statementDate, getState().user);
    els.subtitle.textContent = `Statement Date: ${stmtDateFormatted} · ${summary.clearedCount} cleared item${summary.clearedCount === 1 ? '' : 's'}${rec.notes ? ` · ${rec.notes}` : ''}`;

    els.bankBookBar.innerHTML = `
      <span>GL Book Balance (${escapeHtml(stmtDateFormatted)}): <strong class="money">${formatCents(summary.bookBalanceAsOfStatementCents)}</strong></span>
      <span>${isCreditCard ? 'Unposted Charges' : 'Deposits in Transit'} (+): <strong class="money">${formatCents(summary.depositsInTransitCents)}</strong></span>
      <span>${isCreditCard ? 'Unposted Payments' : 'Outstanding Payments'} (&minus;): <strong class="money">${formatCents(summary.outstandingPaymentsCents)}</strong></span>
      <span>Adjusted Statement Balance: <strong class="money">${formatCents(summary.adjustedBankBalanceCents)}</strong></span>
    `;

    if (els.colOut) els.colOut.textContent = isCreditCard ? 'Payment / Credit' : 'Payment / Out';
    if (els.colIn) els.colIn.textContent = isCreditCard ? 'Charge / New' : 'Deposit / In';

    if (els.adjOffset) {
      const prev = els.adjOffset.value;
      els.adjOffset.innerHTML = buildGroupedAccountOptions(['expense', 'income'], prev);
    }
    if (els.adjDate && !els.adjDate.value) {
      els.adjDate.value = utcIsoToLocalDateInput(rec.statementDate, userTimezone()) || todayISO();
    }

    if (!lines.length) {
      els.linesTbody.innerHTML = `
        <tr><td colspan="6" class="empty-state">No uncleared transactions on this account. Use "+ Bank Fee / Interest" or finish if balances already match.</td></tr>
      `;
    } else {
      els.linesTbody.innerHTML = lines
        .map((line) => {
          const outCents = line.signedAmountCents < 0 ? -line.signedAmountCents : 0;
          const inCents = line.signedAmountCents > 0 ? line.signedAmountCents : 0;
          const afterNote = line.isAfterStatementDate
            ? ' <span class="badge badge-system" title="Dated after statement date">After stmt</span>'
            : '';
          return `
            <tr class="${line.isAfterStatementDate ? 'rec-after-date-row' : ''}">
              <td>
                <input
                  type="checkbox"
                  data-rec-line="${line.lineId}"
                  ${line.isCleared ? 'checked' : ''}
                  aria-label="Clear entry #${line.entryId}"
                />
              </td>
              <td class="code">${escapeHtml(formatDateInZone(line.entryDate, getState().user))}</td>
              <td class="code">#${line.entryId}</td>
              <td>
                <strong>${escapeHtml(line.description)}</strong>${afterNote}
                ${line.memo ? `<span class="muted"> — ${escapeHtml(line.memo)}</span>` : ''}
              </td>
              <td class="num money">${outCents ? formatCents(outCents) : ''}</td>
              <td class="num money">${inCents ? formatCents(inCents) : ''}</td>
            </tr>
          `;
        })
        .join('');
    }
  }

  function renderUnmatchedRows(summaryText) {
    if (!unmatchedRows.length && !summaryText) {
      els.unmatchedBox.classList.add('hidden');
      return;
    }
    els.unmatchedBox.classList.remove('hidden');
    if (summaryText) els.importSummary.innerHTML = summaryText;

    if (!unmatchedRows.length) {
      els.unmatchedList.innerHTML =
        '<div class="muted" style="font-size: 12.5px;">All imported statement transactions matched existing ledger entries!</div>';
      return;
    }

    const offsetOptions = buildGroupedAccountOptions(null, '');
    els.unmatchedList.innerHTML = unmatchedRows
      .map(
        (tx, idx) => `
        <div class="rec-unmatched-row" data-unmatched-idx="${idx}">
          <div>
            <span class="code">${escapeHtml(tx.date)}</span>
            <strong>${escapeHtml(tx.description)}</strong>
            <span class="money" style="margin-left: 6px;">${formatCents(tx.amountCents)}</span>
          </div>
          <div style="display: flex; align-items: center; gap: 6px;">
            <select aria-label="Offset account for ${escapeHtml(tx.description)}" class="line-account-select" data-unmatched-offset="${idx}" style="max-width: 190px;">
              ${offsetOptions}
            </select>
            <button type="button" class="btn btn-primary btn-sm" data-post-unmatched="${idx}">
              Post &amp; Clear
            </button>
          </div>
        </div>
      `
      )
      .join('');
  }

  function closeReconcileInline() {
    els.dialog?.classList.add('hidden');
    const accountsPanel = document.getElementById('panel-accounts');
    for (const card of accountsPanel?.querySelectorAll(':scope > .card') || []) {
      if (card.id !== 'opening-dialog' && card.id !== 'reconcile-dialog') {
        card.classList.remove('hidden');
      }
    }
  }

  async function openReconcileDialog(accountId) {
    activeAccountId = Number(accountId);
    unmatchedRows = [];
    els.unmatchedBox.classList.add('hidden');
    els.adjForm.classList.add('hidden');
    const accountsPanel = document.getElementById('panel-accounts');
    for (const card of accountsPanel?.querySelectorAll(':scope > .card') || []) {
      card.classList.toggle('hidden', card.id !== 'reconcile-dialog');
    }

    try {
      const data = await api(ledgerUrl(`/api/reconciliations?accountId=${activeAccountId}`));
      els.title.textContent = `Reconcile: ${data.account.code} ${data.account.name}`;
      els.accountBadge.textContent = data.account.subtypeLabel || data.account.type;
      els.accountBadge.className = `badge badge-${data.account.type}`;
      historyList = data.history || [];
      lastEndingCents = Number(data.lastEndingBalanceCents || 0);
      activeWorkspace = data.activeWorkspace || null;

      if (activeWorkspace) {
        renderWorkspace();
      } else {
        showStartView(false);
      }
    } catch (err) {
      closeReconcileInline();
      showToast(err.message, 'err');
    }
  }

  // Event listeners
  els.closeBtn?.addEventListener('click', closeReconcileInline);
  els.saveCloseBtn?.addEventListener('click', closeReconcileInline);

  els.startForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!activeAccountId) return;
    els.startSubmitBtn.disabled = true;
    try {
      activeWorkspace = await api(ledgerUrl('/api/reconciliations'), {
        method: 'POST',
        body: JSON.stringify({
          accountId: activeAccountId,
          statementDate: els.statementDate.value || todayISO(),
          statementEndingBalance: els.endingBalance.value,
          notes: els.notes.value.trim(),
        }),
      });
      renderWorkspace();
    } catch (err) {
      showToast(err.message, 'err');
    } finally {
      els.startSubmitBtn.disabled = false;
    }
  });

  els.backToWorkspaceBtn?.addEventListener('click', () => renderWorkspace());
  els.editInfoBtn?.addEventListener('click', () => showStartView(true));

  els.linesTbody?.addEventListener('change', async (e) => {
    const cb = e.target.closest('input[data-rec-line]');
    if (!cb || !activeWorkspace) return;
    const lineId = Number(cb.dataset.recLine);
    cb.disabled = true;
    try {
      activeWorkspace = await api(
        ledgerUrl(`/api/reconciliations/${activeWorkspace.reconciliation.id}/lines`),
        {
          method: 'PATCH',
          body: JSON.stringify({ lineIds: [lineId], cleared: cb.checked }),
        }
      );
      renderWorkspace();
    } catch (err) {
      cb.checked = !cb.checked;
      showToast(err.message, 'err');
    } finally {
      cb.disabled = false;
    }
  });

  els.clearToDateBtn?.addEventListener('click', async () => {
    if (!activeWorkspace) return;
    const toClear = activeWorkspace.lines
      .filter((l) => !l.isCleared && !l.isAfterStatementDate)
      .map((l) => l.lineId);
    if (!toClear.length) {
      showToast('All transactions up to the statement date are already cleared.', 'ok');
      return;
    }
    try {
      activeWorkspace = await api(
        ledgerUrl(`/api/reconciliations/${activeWorkspace.reconciliation.id}/lines`),
        {
          method: 'PATCH',
          body: JSON.stringify({ lineIds: toClear, cleared: true }),
        }
      );
      renderWorkspace();
    } catch (err) {
      showToast(err.message, 'err');
    }
  });

  els.toggleAdjBtn?.addEventListener('click', () => {
    els.adjForm.classList.toggle('hidden');
    if (!els.adjForm.classList.contains('hidden')) {
      els.adjAmount.focus();
    }
  });

  els.adjForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!activeWorkspace) return;
    els.adjSubmit.disabled = true;
    try {
      const data = await api(
        ledgerUrl(`/api/reconciliations/${activeWorkspace.reconciliation.id}/adjustments`),
        {
          method: 'POST',
          body: JSON.stringify({
            entryDate: els.adjDate.value,
            direction: els.adjDir.value,
            amount: els.adjAmount.value,
            offsetAccountId: Number(els.adjOffset.value),
            description: els.adjDesc.value.trim(),
          }),
        }
      );
      activeWorkspace = data.workspace;
      setState(data);
      renderAll();
      els.adjAmount.value = '';
      els.adjDesc.value = '';
      els.adjForm.classList.add('hidden');
      renderWorkspace();
      showToast('Posted adjustment and marked it cleared.', 'ok');
    } catch (err) {
      showToast(err.message, 'err');
    } finally {
      els.adjSubmit.disabled = false;
    }
  });

  els.importFile?.addEventListener('change', async () => {
    const file = els.importFile.files?.[0];
    els.importFile.value = '';
    if (!file || !activeWorkspace) return;
    if (file.size > 10 * 1024 * 1024) {
      showToast('Statement files must be no larger than 10 MB.', 'err');
      return;
    }
    els.importFile.disabled = true;
    try {
      const content = await file.text();
      const result = await api(
        ledgerUrl(`/api/reconciliations/${activeWorkspace.reconciliation.id}/import`),
        {
          method: 'POST',
          body: JSON.stringify({
            content,
            source: els.importSource.value,
            dateFormat: els.importDateFormat.value,
            autoClear: els.importAutoClear.checked,
          }),
        }
      );
      activeWorkspace = result.workspace;
      unmatchedRows = result.unmatched || [];
      renderWorkspace();
      const skipped = result.skippedRows || [];
      const skippedDetails = skipped.length
        ? `<details><summary>${skipped.length} skipped row${skipped.length === 1 ? '' : 's'} — review details</summary><ul>${skipped.map((row) => `<li>Row ${row.row}: ${escapeHtml(row.reason)}</li>`).join('')}</ul></details>`
        : '';
      renderUnmatchedRows(
        `<span class="ocr-pill">${escapeHtml(result.source === 'paypal' ? 'PayPal CSV' : result.format.toUpperCase())}</span> <span>Imported <strong>${result.totalImported}</strong> · Matched${els.importAutoClear.checked ? ' &amp; cleared' : ''} <strong>${result.matchedCount}</strong> · Unmatched <strong>${result.unmatchedCount}</strong></span>${skippedDetails}`
      );
      showToast(
        `Imported ${result.totalImported} statement row${result.totalImported === 1 ? '' : 's'} (${result.matchedCount} matched${skipped.length ? `, ${skipped.length} skipped` : ''}).`,
        'ok'
      );
    } catch (err) {
      showToast(err.message, 'err');
    } finally {
      els.importFile.disabled = false;
    }
  });

  els.dismissImport?.addEventListener('click', () => {
    unmatchedRows = [];
    els.unmatchedBox.classList.add('hidden');
  });

  els.unmatchedList?.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-post-unmatched]');
    if (!btn || !activeWorkspace) return;
    const idx = Number(btn.dataset.postUnmatched);
    const tx = unmatchedRows[idx];
    const sel = els.unmatchedList.querySelector(`select[data-unmatched-offset="${idx}"]`);
    const offsetAccountId = Number(sel?.value);
    if (!tx || !offsetAccountId) {
      showToast('Select an offset account before posting.', 'err');
      return;
    }
    btn.disabled = true;
    try {
      const data = await api(
        ledgerUrl(`/api/reconciliations/${activeWorkspace.reconciliation.id}/adjustments`),
        {
          method: 'POST',
          body: JSON.stringify({
            entryDate: tx.date,
            direction: tx.amountCents >= 0 ? 'increase' : 'decrease',
            amountCents: Math.abs(tx.amountCents),
            offsetAccountId,
            description: tx.description,
          }),
        }
      );
      activeWorkspace = data.workspace;
      setState(data);
      renderAll();
      unmatchedRows.splice(idx, 1);
      renderWorkspace();
      renderUnmatchedRows(null);
      showToast(`Posted "${tx.description}" and marked cleared.`, 'ok');
    } catch (err) {
      showToast(err.message, 'err');
      btn.disabled = false;
    }
  });

  els.finishBtn?.addEventListener('click', async () => {
    if (!activeWorkspace) return;
    els.finishBtn.disabled = true;
    try {
      const data = await api(
        ledgerUrl(`/api/reconciliations/${activeWorkspace.reconciliation.id}/complete`),
        { method: 'POST' }
      );
      setState(data);
      renderAll();
      closeReconcileInline();
      showToast(
        `Reconciled ${data.workspace.account.code} ${data.workspace.account.name} (${data.workspace.summary.clearedCount} items).`,
        'ok'
      );
    } catch (err) {
      showToast(err.message, 'err');
      els.finishBtn.disabled = false;
    }
  });

  els.cancelBtn?.addEventListener('click', async () => {
    if (!activeWorkspace) return;
    if (!window.confirm('Cancel this in-progress reconciliation and uncheck its draft items?')) {
      return;
    }
    try {
      await api(ledgerUrl(`/api/reconciliations/${activeWorkspace.reconciliation.id}`), {
        method: 'DELETE',
      });
      activeWorkspace = null;
      unmatchedRows = [];
      showStartView(false);
      showToast('In-progress reconciliation cancelled.', 'ok');
    } catch (err) {
      showToast(err.message, 'err');
    }
  });

  els.historyTbody?.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-reopen-rec]');
    if (!btn) return;
    const recId = Number(btn.dataset.reopenRec);
    if (!window.confirm('Reopen this completed reconciliation for editing?')) return;
    try {
      const data = await api(ledgerUrl(`/api/reconciliations/${recId}/reopen`), {
        method: 'POST',
      });
      activeWorkspace = data.workspace;
      historyList = historyList.filter((r) => r.id !== recId);
      setState(data);
      renderAll();
      renderWorkspace();
      showToast('Reconciliation reopened.', 'ok');
    } catch (err) {
      showToast(err.message, 'err');
    }
  });

  return {
    openReconcileDialog,
  };
}
