export function initReceivablesUI({
  api,
  ledgerUrl,
  hasPerm,
  showToast,
  escapeHtml,
  formatCents,
  todayISO,
  getAccounts,
  onStateUpdated,
}) {
  const els = {
    kpiReceivable: document.getElementById('ar-kpi-receivable'),
    kpiOpenInvs: document.getElementById('ar-kpi-open-invs'),
    kpiCms: document.getElementById('ar-kpi-cms'),
    kpiCustomers: document.getElementById('ar-kpi-customers'),
    subtabBtns: document.querySelectorAll('[data-ar-subtab]'),
    subpanels: {
      invoices: document.getElementById('ar-subpanel-invoices'),
      customers: document.getElementById('ar-subpanel-customers'),
      credits: document.getElementById('ar-subpanel-credits'),
      aging: document.getElementById('ar-subpanel-aging'),
      statements: document.getElementById('ar-subpanel-statements'),
    },
    // Invoices & Receive Payment
    invoicesTbody: document.getElementById('ar-invoices-tbody'),
    payForm: document.getElementById('ar-receive-payment-form'),
    payDate: document.getElementById('ar-pay-date'),
    payAccount: document.getElementById('ar-pay-account'),
    payMethod: document.getElementById('ar-pay-method'),
    payRef: document.getElementById('ar-pay-ref'),
    paySubmitBtn: document.getElementById('ar-pay-submit-btn'),
    invForm: document.getElementById('ar-create-invoice-form'),
    invCustomer: document.getElementById('ar-inv-customer'),
    invNumber: document.getElementById('ar-inv-number'),
    invDate: document.getElementById('ar-inv-date'),
    invDue: document.getElementById('ar-inv-due'),
    invAccount: document.getElementById('ar-inv-account'),
    invAmount: document.getElementById('ar-inv-amount'),
    invDesc: document.getElementById('ar-inv-desc'),
    invSubmitBtn: document.getElementById('ar-inv-submit-btn'),
    // Customers
    customersTbody: document.getElementById('ar-customers-tbody'),
    custForm: document.getElementById('ar-create-customer-form'),
    custName: document.getElementById('ar-cust-name'),
    custTerms: document.getElementById('ar-cust-terms'),
    custEmail: document.getElementById('ar-cust-email'),
    custPhone: document.getElementById('ar-cust-phone'),
    custTaxId: document.getElementById('ar-cust-taxid'),
    custSubmitBtn: document.getElementById('ar-cust-submit-btn'),
    // Credit Memos
    cmsTbody: document.getElementById('ar-cms-tbody'),
    cmForm: document.getElementById('ar-create-cm-form'),
    cmCustomer: document.getElementById('ar-cm-customer'),
    cmInvoice: document.getElementById('ar-cm-invoice'),
    cmDate: document.getElementById('ar-cm-date'),
    cmAccount: document.getElementById('ar-cm-account'),
    cmAmount: document.getElementById('ar-cm-amount'),
    cmReason: document.getElementById('ar-cm-reason'),
    cmSubmitBtn: document.getElementById('ar-cm-submit-btn'),
    // AR Aging & Bad Debt
    agingAsOf: document.getElementById('ar-aging-asof'),
    agingRefreshBtn: document.getElementById('ar-aging-refresh-btn'),
    agingGlCheck: document.getElementById('ar-aging-gl-check'),
    agingTbody: document.getElementById('ar-aging-tbody'),
    agingTfoot: document.getElementById('ar-aging-tfoot'),
    bdSummary: document.getElementById('ar-bad-debt-summary'),
    bdForm: document.getElementById('ar-bad-debt-form'),
    bdExpAcc: document.getElementById('ar-bd-exp-acc'),
    bdAllowAcc: document.getElementById('ar-bd-allow-acc'),
    bdSubmitBtn: document.getElementById('ar-bd-submit-btn'),
    // Statement
    stmtCustomer: document.getElementById('ar-stmt-customer'),
    stmtStart: document.getElementById('ar-stmt-start'),
    stmtEnd: document.getElementById('ar-stmt-end'),
    stmtLoadBtn: document.getElementById('ar-stmt-load-btn'),
    stmtPrintBtn: document.getElementById('ar-stmt-print-btn'),
    stmtPreview: document.getElementById('ar-statement-preview'),
  };

  let customers = [];
  let invoices = [];
  let creditMemos = [];
  let aging = null;

  function switchSubtab(name) {
    for (const btn of els.subtabBtns) {
      btn.classList.toggle('active', btn.dataset.arSubtab === name);
    }
    for (const [k, el] of Object.entries(els.subpanels)) {
      el?.classList.toggle('hidden', k !== name);
    }
    if (name === 'aging') {
      loadAging();
    }
  }

  function populatePickers() {
    const accounts = (getAccounts() || []).filter((a) => !a.isSystem && a.isActive !== false);
    const incomeAccounts = accounts.filter((a) => a.type === 'income');
    const revenueOrDeferred = accounts.filter((a) => a.type === 'income' || a.type === 'liability');
    const expenseAccounts = accounts.filter((a) => a.type === 'expense');
    const cashAssets = accounts
      .filter((a) => a.type === 'asset')
      .sort(
        (a, b) =>
          Number(b.cashFlowBucket === 'cash' || b.subtype === 'cash_bank') -
          Number(a.cashFlowBucket === 'cash' || a.subtype === 'cash_bank')
      );
    const contraAssets = accounts
      .filter((a) => a.type === 'asset')
      .sort((a, b) => Number(Boolean(b.isContra)) - Number(Boolean(a.isContra)));

    const buildAcc = (list, ph) =>
      [
        `<option value="">${escapeHtml(ph)}</option>`,
        ...list.map(
          (a) => `<option value="${a.id}">${escapeHtml(a.code)} — ${escapeHtml(a.name)}</option>`
        ),
      ].join('');

    const buildCustomers = () =>
      customers.length
        ? [
            '<option value="">Select customer...</option>',
            ...customers.map(
              (c) =>
                `<option value="${c.id}">${escapeHtml(c.name)} (${escapeHtml(c.paymentTermsLabel)})</option>`
            ),
          ].join('')
        : '<option value="">Add a customer first (Customers tab)</option>';

    if (els.invAccount) els.invAccount.innerHTML = buildAcc(revenueOrDeferred, 'Select Revenue Account...');
    if (els.payAccount) els.payAccount.innerHTML = buildAcc(cashAssets, 'Select Cash / Bank...');
    if (els.cmAccount) els.cmAccount.innerHTML = buildAcc(incomeAccounts, 'Select Returns / Revenue Account...');
    if (els.bdExpAcc) els.bdExpAcc.innerHTML = buildAcc(expenseAccounts, 'Select Bad Debt Expense...');
    if (els.bdAllowAcc) els.bdAllowAcc.innerHTML = buildAcc(contraAssets, 'Select Allowance Account...');

    if (els.invCustomer) els.invCustomer.innerHTML = buildCustomers();
    if (els.cmCustomer) els.cmCustomer.innerHTML = buildCustomers();
    if (els.stmtCustomer) els.stmtCustomer.innerHTML = buildCustomers();
    populateCmInvoices();
  }

  function populateCmInvoices() {
    if (!els.cmInvoice) return;
    const custId = Number(els.cmCustomer?.value || 0);
    const openForCust = invoices.filter(
      (i) => i.customerId === custId && (i.status === 'open' || i.status === 'partial')
    );
    els.cmInvoice.innerHTML = [
      '<option value="">Unapplied Customer Credit</option>',
      ...openForCust.map(
        (i) =>
          `<option value="${i.id}">${escapeHtml(i.invoiceNumber || `#${i.id}`)} (Due: ${formatCents(i.balanceDueCents)})</option>`
      ),
    ].join('');
  }

  function renderKpis() {
    const openInvs = invoices.filter((i) => i.status === 'open' || i.status === 'partial');
    const totalRec = openInvs.reduce((s, i) => s + i.balanceDueCents, 0);
    if (els.kpiReceivable) els.kpiReceivable.textContent = formatCents(totalRec);
    if (els.kpiOpenInvs) els.kpiOpenInvs.textContent = String(openInvs.length);
    if (els.kpiCms) els.kpiCms.textContent = String(creditMemos.length);
    if (els.kpiCustomers) els.kpiCustomers.textContent = String(customers.length);
  }

  function renderInvoices() {
    const canCreate = hasPerm('journal.create');
    const canVoid = hasPerm('journal.void');
    els.payForm?.classList.toggle('hidden', !canCreate);
    els.invForm?.classList.toggle('hidden', !canCreate);

    if (!invoices.length) {
      els.invoicesTbody.innerHTML = `
        <tr>
          <td colspan="9" class="empty-state">No customer invoices issued yet. Add a customer and issue your first invoice below.</td>
        </tr>
      `;
      return;
    }

    els.invoicesTbody.innerHTML = invoices
      .map((i) => {
        const receivable = i.status === 'open' || i.status === 'partial';
        const statusClass =
          i.status === 'paid'
            ? 'fp-status-open'
            : i.status === 'partial'
            ? 'fp-status-soft_closed'
            : i.status === 'void'
            ? 'fp-status-closed'
            : 'fp-status-soft_closed';
        const checkCell =
          receivable && canCreate
            ? `<input type="checkbox" data-rec-inv-check="${i.id}" aria-label="Select invoice ${escapeHtml(i.invoiceNumber)}" />`
            : '';
        const amtInput =
          receivable && canCreate
            ? `<input type="number" step="0.01" min="0.01" max="${(i.balanceDueCents / 100).toFixed(2)}" value="${(i.balanceDueCents / 100).toFixed(2)}" data-rec-inv-amt="${i.id}" style="width: 100px; padding: 4px 6px;" />`
            : '<span class="muted">—</span>';
        const voidBtn =
          canVoid && i.status === 'open' && i.paidCents === 0 && i.creditedCents === 0
            ? `<button type="button" class="btn btn-sm btn-ghost" data-void-inv="${i.id}">Void</button>`
            : '';

        return `
          <tr>
            <td>${checkCell}</td>
            <td>
              <strong>${escapeHtml(i.customerName)}</strong>
              <span class="acc-subtype-sub">${escapeHtml(i.invoiceNumber)} · ${escapeHtml(i.description)}</span>
            </td>
            <td class="code">${escapeHtml(i.invoiceDate)}</td>
            <td class="code">${escapeHtml(i.dueDate)}</td>
            <td class="num money">${formatCents(i.totalCents)}</td>
            <td class="num money"><strong>${formatCents(i.balanceDueCents)}</strong></td>
            <td>${amtInput}</td>
            <td><span class="fp-status-badge ${statusClass}">${escapeHtml(i.status)}</span></td>
            <td>${voidBtn}</td>
          </tr>
        `;
      })
      .join('');
  }

  function renderCustomers() {
    const canCreate = hasPerm('journal.create');
    const canDelete = hasPerm('accounts.manage');
    els.custForm?.classList.toggle('hidden', !canCreate);

    if (!customers.length) {
      els.customersTbody.innerHTML = `
        <tr>
          <td colspan="5" class="empty-state">No customers added yet.</td>
        </tr>
      `;
      return;
    }

    els.customersTbody.innerHTML = customers
      .map((c) => {
        const meta = [c.email, c.phone].filter(Boolean).join(' · ') || '—';
        const delBtn = canDelete
          ? `<button type="button" class="btn btn-sm btn-ghost" data-delete-cust="${c.id}">Archive / Delete</button>`
          : '';
        return `
          <tr>
            <td><strong>${escapeHtml(c.name)}</strong></td>
            <td><span class="badge badge-asset">${escapeHtml(c.paymentTermsLabel)}</span></td>
            <td>${escapeHtml(meta)}</td>
            <td class="code">${escapeHtml(c.taxId || '—')}</td>
            <td>${delBtn}</td>
          </tr>
        `;
      })
      .join('');
  }

  function renderCreditMemos() {
    const canCreate = hasPerm('journal.create');
    els.cmForm?.classList.toggle('hidden', !canCreate);

    if (!creditMemos.length) {
      els.cmsTbody.innerHTML = `
        <tr>
          <td colspan="7" class="empty-state">No credit memos issued yet.</td>
        </tr>
      `;
      return;
    }

    els.cmsTbody.innerHTML = creditMemos
      .map(
        (cm) => `
          <tr>
            <td class="code"><strong>${escapeHtml(cm.memoNumber)}</strong></td>
            <td class="code">${escapeHtml(cm.memoDate)}</td>
            <td>${escapeHtml(cm.customerName)}</td>
            <td class="code">${escapeHtml(cm.invoiceNumber || 'Unapplied')}</td>
            <td>${escapeHtml(cm.reason || '—')}</td>
            <td class="num money"><strong>${formatCents(cm.amountCents)}</strong></td>
            <td class="code">${cm.journalEntryId ? `#${cm.journalEntryId}` : '—'}</td>
          </tr>
        `
      )
      .join('');
  }

  function renderAging() {
    if (!aging) return;
    if (els.agingGlCheck) {
      const ok = aging.reconcilesToGl;
      els.agingGlCheck.innerHTML = ok
        ? `<span style="color: var(--ok-text); font-weight: 600;">&#10003; Reconciled to GL Accounts Receivable (${formatCents(aging.glArBalanceCents)} as of ${escapeHtml(aging.asOf)})</span>`
        : `<span style="color: var(--err-text); font-weight: 600;">Aging (${formatCents(aging.totals.totalCents)}) differs from GL AR (${formatCents(aging.glArBalanceCents)}) by ${formatCents(aging.reconciliationDifferenceCents)}.</span>`;
    }

    if (els.bdSummary) {
      els.bdSummary.innerHTML = `Estimated Allowance (1% / 3% / 10% / 25% / 50%): <strong>${formatCents(aging.badDebtEstimate.totalEstimatedAllowanceCents)}</strong>`;
    }

    if (!aging.customers.length) {
      els.agingTbody.innerHTML = `
        <tr>
          <td colspan="7" class="empty-state">No unpaid customer balances as of ${escapeHtml(aging.asOf)}.</td>
        </tr>
      `;
      els.agingTfoot.innerHTML = '';
      return;
    }

    els.agingTbody.innerHTML = aging.customers
      .map(
        (c) => `
          <tr>
            <td><strong>${escapeHtml(c.customerName)}</strong> <span class="muted">(${c.openInvoicesCount})</span></td>
            <td class="num money">${formatCents(c.currentCents)}</td>
            <td class="num money">${formatCents(c.days1to30Cents)}</td>
            <td class="num money">${formatCents(c.days31to60Cents)}</td>
            <td class="num money">${formatCents(c.days61to90Cents)}</td>
            <td class="num money">${formatCents(c.days90PlusCents)}</td>
            <td class="num money"><strong>${formatCents(c.totalCents)}</strong></td>
          </tr>
        `
      )
      .join('');

    const t = aging.totals;
    els.agingTfoot.innerHTML = `
      <tr class="total-row">
        <td>Total AR Aging</td>
        <td class="num money">${formatCents(t.currentCents)}</td>
        <td class="num money">${formatCents(t.days1to30Cents)}</td>
        <td class="num money">${formatCents(t.days31to60Cents)}</td>
        <td class="num money">${formatCents(t.days61to90Cents)}</td>
        <td class="num money">${formatCents(t.days90PlusCents)}</td>
        <td class="num money">${formatCents(t.totalCents)}</td>
      </tr>
    `;
  }

  async function loadAging() {
    try {
      const asOf = els.agingAsOf?.value || todayISO();
      aging = await api(ledgerUrl(`/api/reports/ar-aging?asOf=${encodeURIComponent(asOf)}`));
      renderAging();
    } catch (err) {
      showToast(err.message, 'err');
    }
  }

  async function loadStatement() {
    const custId = Number(els.stmtCustomer?.value || 0);
    if (!custId) {
      showToast('Select a customer first.', 'err');
      return;
    }
    try {
      const start = els.stmtStart?.value || '';
      const end = els.stmtEnd?.value || todayISO();
      const stmt = await api(
        ledgerUrl(
          `/api/customers/${custId}/statement?startDate=${encodeURIComponent(start)}&endDate=${encodeURIComponent(end)}`
        )
      );

      const rows = stmt.lines.length
        ? stmt.lines
            .map(
              (l) => `
                <tr>
                  <td class="code">${escapeHtml(l.date)}</td>
                  <td class="code">${escapeHtml(l.reference)}</td>
                  <td>${escapeHtml(l.description)}</td>
                  <td class="num money">${l.chargeCents ? formatCents(l.chargeCents) : ''}</td>
                  <td class="num money">${l.creditCents ? formatCents(l.creditCents) : ''}</td>
                  <td class="num money"><strong>${formatCents(l.runningBalanceCents)}</strong></td>
                </tr>
              `
            )
            .join('')
        : '<tr><td colspan="6" class="empty-state">No activity during this period.</td></tr>';

      els.stmtPreview.innerHTML = `
        <div class="fiscal-period-detail-head" style="margin-bottom: 10px;">
          <div>
            <h4 style="margin: 0;">Statement for ${escapeHtml(stmt.customer.name)}</h4>
            <p class="muted" style="margin: 2px 0 0 0; font-size: 12px;">
              ${escapeHtml(stmt.ledgerName)} · Period: ${escapeHtml(stmt.startDate)} to ${escapeHtml(stmt.endDate)} · Terms: ${escapeHtml(stmt.customer.paymentTermsLabel)}
            </p>
          </div>
          <div style="text-align: right;">
            <span class="muted" style="font-size: 11px; display: block;">Closing Balance Due</span>
            <strong class="money" style="font-size: 18px;">${formatCents(stmt.closingBalanceCents)}</strong>
          </div>
        </div>
        <div class="table-wrap">
          <table class="ledger-table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Reference</th>
                <th>Description</th>
                <th class="num">Charges</th>
                <th class="num">Payments / Credits</th>
                <th class="num">Balance</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td class="code">${escapeHtml(stmt.startDate)}</td>
                <td></td>
                <td><em>Opening Balance</em></td>
                <td></td>
                <td></td>
                <td class="num money"><strong>${formatCents(stmt.openingBalanceCents)}</strong></td>
              </tr>
              ${rows}
            </tbody>
            <tfoot>
              <tr class="total-row">
                <td colspan="3">Period Totals &amp; Closing Balance</td>
                <td class="num money">${formatCents(stmt.totalChargesCents)}</td>
                <td class="num money">${formatCents(stmt.totalCreditsCents)}</td>
                <td class="num money">${formatCents(stmt.closingBalanceCents)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      `;
    } catch (err) {
      showToast(err.message, 'err');
    }
  }

  async function loadReceivables() {
    const today = todayISO();
    if (els.invDate && !els.invDate.value) els.invDate.value = today;
    if (els.payDate && !els.payDate.value) els.payDate.value = today;
    if (els.cmDate && !els.cmDate.value) els.cmDate.value = today;
    if (els.agingAsOf && !els.agingAsOf.value) els.agingAsOf.value = today;
    if (els.stmtStart && !els.stmtStart.value) els.stmtStart.value = `${today.slice(0, 4)}-01-01`;
    if (els.stmtEnd && !els.stmtEnd.value) els.stmtEnd.value = today;

    try {
      const [cRes, iRes, cmRes] = await Promise.all([
        api(ledgerUrl('/api/contacts?type=customer')),
        api(ledgerUrl('/api/invoices')),
        api(ledgerUrl('/api/credit-memos')),
      ]);
      customers = cRes.contacts || [];
      invoices = iRes.invoices || [];
      creditMemos = cmRes.creditMemos || [];
      populatePickers();
      renderKpis();
      renderInvoices();
      renderCustomers();
      renderCreditMemos();
    } catch (err) {
      showToast(err.message, 'err');
    }
  }

  for (const btn of els.subtabBtns) {
    btn.addEventListener('click', () => switchSubtab(btn.dataset.arSubtab));
  }

  els.cmCustomer?.addEventListener('change', populateCmInvoices);
  els.agingRefreshBtn?.addEventListener('click', loadAging);
  els.stmtLoadBtn?.addEventListener('click', loadStatement);
  els.stmtPrintBtn?.addEventListener('click', () => window.print());

  els.custForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    els.custSubmitBtn.disabled = true;
    try {
      await api(ledgerUrl('/api/contacts'), {
        method: 'POST',
        body: JSON.stringify({
          contactType: 'customer',
          name: els.custName.value.trim(),
          paymentTermsDays: Number(els.custTerms.value || 30),
          email: els.custEmail.value.trim(),
          phone: els.custPhone.value.trim(),
          taxId: els.custTaxId.value.trim(),
        }),
      });
      els.custName.value = '';
      els.custEmail.value = '';
      els.custPhone.value = '';
      els.custTaxId.value = '';
      await loadReceivables();
      showToast('Customer added.', 'ok');
    } catch (err) {
      showToast(err.message, 'err');
    } finally {
      els.custSubmitBtn.disabled = false;
    }
  });

  els.customersTbody?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-delete-cust]');
    if (!btn) return;
    try {
      await api(ledgerUrl(`/api/contacts/${Number(btn.dataset.deleteCust)}`), {
        method: 'DELETE',
      });
      await loadReceivables();
      showToast('Customer removed/archived.', 'ok');
    } catch (err) {
      showToast(err.message, 'err');
    }
  });

  els.invForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    els.invSubmitBtn.disabled = true;
    try {
      const data = await api(ledgerUrl('/api/invoices'), {
        method: 'POST',
        body: JSON.stringify({
          customerId: Number(els.invCustomer.value),
          invoiceNumber: els.invNumber.value.trim(),
          invoiceDate: els.invDate.value,
          dueDate: els.invDue.value || null,
          description: els.invDesc.value.trim(),
          lines: [
            {
              accountId: Number(els.invAccount.value),
              amount: els.invAmount.value,
              description: els.invDesc.value.trim(),
            },
          ],
        }),
      });
      if (data.state && onStateUpdated) onStateUpdated(data.state);
      els.invNumber.value = '';
      els.invAmount.value = '';
      els.invDesc.value = '';
      els.invDue.value = '';
      await loadReceivables();
      showToast(`Issued invoice ${data.invoice.invoiceNumber} (Entry #${data.journalEntry.id}).`, 'ok');
    } catch (err) {
      showToast(err.message, 'err');
    } finally {
      els.invSubmitBtn.disabled = false;
    }
  });

  els.invoicesTbody?.addEventListener('click', async (e) => {
    const voidBtn = e.target.closest('[data-void-inv]');
    if (!voidBtn) return;
    if (!window.confirm('Void this invoice and reverse its AR journal entry?')) return;
    try {
      const data = await api(ledgerUrl(`/api/invoices/${Number(voidBtn.dataset.voidInv)}/void`), {
        method: 'POST',
        body: JSON.stringify({ reason: 'Voided from Receivables' }),
      });
      if (data.state && onStateUpdated) onStateUpdated(data.state);
      await loadReceivables();
      showToast('Invoice voided.', 'ok');
    } catch (err) {
      showToast(err.message, 'err');
    }
  });

  els.payForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const checked = [...els.invoicesTbody.querySelectorAll('[data-rec-inv-check]:checked')];
    if (!checked.length) {
      showToast('Select at least one open invoice to receive payment.', 'err');
      return;
    }
    const allocations = checked.map((cb) => {
      const invoiceId = Number(cb.dataset.recInvCheck);
      const amtInput = els.invoicesTbody.querySelector(`[data-rec-inv-amt="${invoiceId}"]`);
      return { invoiceId, amount: amtInput ? amtInput.value : '0' };
    });

    els.paySubmitBtn.disabled = true;
    try {
      const data = await api(ledgerUrl('/api/invoice-payments'), {
        method: 'POST',
        body: JSON.stringify({
          paymentDate: els.payDate.value,
          depositAccountId: Number(els.payAccount.value),
          paymentMethod: els.payMethod.value,
          referenceNumber: els.payRef.value.trim(),
          allocations,
        }),
      });
      if (data.state && onStateUpdated) onStateUpdated(data.state);
      els.payRef.value = '';
      await loadReceivables();
      showToast(`Received customer payment (Entry #${data.journalEntry.id}).`, 'ok');
    } catch (err) {
      showToast(err.message, 'err');
    } finally {
      els.paySubmitBtn.disabled = false;
    }
  });

  els.cmForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    els.cmSubmitBtn.disabled = true;
    try {
      const data = await api(ledgerUrl('/api/credit-memos'), {
        method: 'POST',
        body: JSON.stringify({
          customerId: Number(els.cmCustomer.value),
          invoiceId: els.cmInvoice.value ? Number(els.cmInvoice.value) : null,
          memoDate: els.cmDate.value,
          returnsAccountId: Number(els.cmAccount.value),
          amount: els.cmAmount.value,
          reason: els.cmReason.value.trim(),
        }),
      });
      if (data.state && onStateUpdated) onStateUpdated(data.state);
      els.cmAmount.value = '';
      els.cmReason.value = '';
      await loadReceivables();
      showToast(`Issued Credit Memo ${data.creditMemo.memoNumber} (Entry #${data.journalEntry.id}).`, 'ok');
    } catch (err) {
      showToast(err.message, 'err');
    } finally {
      els.cmSubmitBtn.disabled = false;
    }
  });

  els.bdForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    els.bdSubmitBtn.disabled = true;
    try {
      const data = await api(ledgerUrl('/api/reports/ar-aging/bad-debt-adjustment'), {
        method: 'POST',
        body: JSON.stringify({
          entryDate: els.agingAsOf?.value || todayISO(),
          badDebtExpenseAccountId: Number(els.bdExpAcc.value),
          allowanceAccountId: Number(els.bdAllowAcc.value),
        }),
      });
      if (data.state && onStateUpdated) onStateUpdated(data.state);
      showToast(
        data.posted
          ? `Posted Bad Debt Allowance adjustment (${formatCents(data.deltaCents)}, Entry #${data.journalEntry.id}).`
          : 'Allowance for Doubtful Accounts already matches the estimated target.',
        'ok'
      );
    } catch (err) {
      showToast(err.message, 'err');
    } finally {
      els.bdSubmitBtn.disabled = false;
    }
  });

  return { loadReceivables };
}
