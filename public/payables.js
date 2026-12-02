export function initPayablesUI({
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
    kpiPayable: document.getElementById('ap-kpi-payable'),
    kpiOpenBills: document.getElementById('ap-kpi-open-bills'),
    kpiOpenPos: document.getElementById('ap-kpi-open-pos'),
    kpiVendors: document.getElementById('ap-kpi-vendors'),
    subtabBtns: document.querySelectorAll('[data-ap-subtab]'),
    subpanels: {
      bills: document.getElementById('ap-subpanel-bills'),
      vendors: document.getElementById('ap-subpanel-vendors'),
      pos: document.getElementById('ap-subpanel-pos'),
      payments: document.getElementById('ap-subpanel-payments'),
      aging: document.getElementById('ap-subpanel-aging'),
    },
    // Bills & Pay Bills
    billsTbody: document.getElementById('ap-bills-tbody'),
    payForm: document.getElementById('ap-pay-bills-form'),
    payDate: document.getElementById('ap-pay-date'),
    payAccount: document.getElementById('ap-pay-account'),
    payMethod: document.getElementById('ap-pay-method'),
    payRef: document.getElementById('ap-pay-ref'),
    paySubmitBtn: document.getElementById('ap-pay-submit-btn'),
    billForm: document.getElementById('ap-create-bill-form'),
    billVendor: document.getElementById('ap-bill-vendor'),
    billNumber: document.getElementById('ap-bill-number'),
    billDate: document.getElementById('ap-bill-date'),
    billDue: document.getElementById('ap-bill-due'),
    billAccount: document.getElementById('ap-bill-account'),
    billAmount: document.getElementById('ap-bill-amount'),
    billDesc: document.getElementById('ap-bill-desc'),
    billSubmitBtn: document.getElementById('ap-bill-submit-btn'),
    // Vendors
    vendorsTbody: document.getElementById('ap-vendors-tbody'),
    vendorForm: document.getElementById('ap-create-vendor-form'),
    vendorName: document.getElementById('ap-vendor-name'),
    vendorTerms: document.getElementById('ap-vendor-terms'),
    vendorEmail: document.getElementById('ap-vendor-email'),
    vendorPhone: document.getElementById('ap-vendor-phone'),
    vendorTaxId: document.getElementById('ap-vendor-taxid'),
    vendorSubmitBtn: document.getElementById('ap-vendor-submit-btn'),
    // POs
    posTbody: document.getElementById('ap-pos-tbody'),
    poForm: document.getElementById('ap-create-po-form'),
    poVendor: document.getElementById('ap-po-vendor'),
    poDate: document.getElementById('ap-po-date'),
    poAccount: document.getElementById('ap-po-account'),
    poAmount: document.getElementById('ap-po-amount'),
    poDesc: document.getElementById('ap-po-desc'),
    poSubmitBtn: document.getElementById('ap-po-submit-btn'),
    // Payments
    paymentsTbody: document.getElementById('ap-payments-tbody'),
    // Aging
    agingAsOf: document.getElementById('ap-aging-asof'),
    agingRefreshBtn: document.getElementById('ap-aging-refresh-btn'),
    agingGlCheck: document.getElementById('ap-aging-gl-check'),
    agingTbody: document.getElementById('ap-aging-tbody'),
    agingTfoot: document.getElementById('ap-aging-tfoot'),
  };

  let vendors = [];
  let bills = [];
  let pos = [];
  let payments = [];
  let aging = null;

  function switchSubtab(name) {
    for (const btn of els.subtabBtns) {
      btn.classList.toggle('active', btn.dataset.apSubtab === name);
    }
    for (const [k, el] of Object.entries(els.subpanels)) {
      el?.classList.toggle('hidden', k !== name);
    }
    if (name === 'aging') {
      loadAging();
    }
  }

  function populateAccountAndVendorPickers() {
    const accounts = (getAccounts() || []).filter((a) => !a.isSystem && a.isActive !== false);
    const expAndAssets = accounts.filter((a) => a.type === 'expense' || a.type === 'asset');
    const payAccounts = accounts
      .filter((a) => a.type === 'asset' || a.type === 'liability')
      .sort(
        (a, b) =>
          Number(b.cashFlowBucket === 'cash' || b.subtype === 'cash_bank') -
          Number(a.cashFlowBucket === 'cash' || a.subtype === 'cash_bank')
      );

    const buildAcc = (list, ph) =>
      [
        `<option value="">${escapeHtml(ph)}</option>`,
        ...list.map(
          (a) => `<option value="${a.id}">${escapeHtml(a.code)} — ${escapeHtml(a.name)}</option>`
        ),
      ].join('');

    const buildVendors = () =>
      vendors.length
        ? [
            '<option value="">Select vendor...</option>',
            ...vendors.map(
              (v) =>
                `<option value="${v.id}">${escapeHtml(v.name)} (${escapeHtml(v.paymentTermsLabel)})</option>`
            ),
          ].join('')
        : '<option value="">Add a vendor first (Vendors tab)</option>';

    if (els.billAccount) els.billAccount.innerHTML = buildAcc(expAndAssets, 'Select Expense / Asset...');
    if (els.poAccount) els.poAccount.innerHTML = buildAcc(expAndAssets, 'Select Expense / Asset...');
    if (els.payAccount) els.payAccount.innerHTML = buildAcc(payAccounts, 'Select Cash / Bank...');
    if (els.billVendor) els.billVendor.innerHTML = buildVendors();
    if (els.poVendor) els.poVendor.innerHTML = buildVendors();
  }

  function renderKpis() {
    const openBills = bills.filter((b) => b.status === 'open' || b.status === 'partial');
    const totalPayable = openBills.reduce((s, b) => s + b.balanceDueCents, 0);
    const openPos = pos.filter((p) => p.status === 'open' || p.status === 'draft');

    if (els.kpiPayable) els.kpiPayable.textContent = formatCents(totalPayable);
    if (els.kpiOpenBills) els.kpiOpenBills.textContent = String(openBills.length);
    if (els.kpiOpenPos) els.kpiOpenPos.textContent = String(openPos.length);
    if (els.kpiVendors) els.kpiVendors.textContent = String(vendors.length);
  }

  function renderBills() {
    const canCreate = hasPerm('journal.create');
    const canVoid = hasPerm('journal.void');
    els.payForm?.classList.toggle('hidden', !canCreate);
    els.billForm?.classList.toggle('hidden', !canCreate);

    if (!bills.length) {
      els.billsTbody.innerHTML = `
        <tr>
          <td colspan="9" class="empty-state">No vendor bills recorded yet. Add a vendor and enter your first bill below.</td>
        </tr>
      `;
      return;
    }

    els.billsTbody.innerHTML = bills
      .map((b) => {
        const payable = b.status === 'open' || b.status === 'partial';
        const statusClass =
          b.status === 'paid'
            ? 'fp-status-open'
            : b.status === 'partial'
            ? 'fp-status-soft_closed'
            : b.status === 'void'
            ? 'fp-status-closed'
            : 'fp-status-soft_closed';
        const checkCell =
          payable && canCreate
            ? `<input type="checkbox" data-pay-bill-check="${b.id}" data-vendor-id="${b.vendorId}" aria-label="Select bill ${escapeHtml(b.billNumber || `#${b.id}`)}" />`
            : '';
        const payInputCell =
          payable && canCreate
            ? `<input type="number" step="0.01" min="0.01" max="${(b.balanceDueCents / 100).toFixed(2)}" value="${(b.balanceDueCents / 100).toFixed(2)}" data-pay-bill-amt="${b.id}" style="width: 100px; padding: 4px 6px;" />`
            : '<span class="muted">—</span>';
        const voidBtn =
          canVoid && b.status === 'open' && b.paidCents === 0
            ? `<button type="button" class="btn btn-sm btn-ghost" data-void-bill="${b.id}">Void</button>`
            : '';

        return `
          <tr>
            <td>${checkCell}</td>
            <td>
              <strong>${escapeHtml(b.vendorName)}</strong>
              <span class="acc-subtype-sub">${escapeHtml(b.billNumber ? `#${b.billNumber} · ` : '')}${escapeHtml(b.description)}</span>
            </td>
            <td class="code">${escapeHtml(b.billDate)}</td>
            <td class="code">${escapeHtml(b.dueDate)}</td>
            <td class="num money">${formatCents(b.totalCents)}</td>
            <td class="num money"><strong>${formatCents(b.balanceDueCents)}</strong></td>
            <td>${payInputCell}</td>
            <td><span class="fp-status-badge ${statusClass}">${escapeHtml(b.status)}</span></td>
            <td>${voidBtn}</td>
          </tr>
        `;
      })
      .join('');
  }

  function renderVendors() {
    const canCreate = hasPerm('journal.create');
    const canDelete = hasPerm('accounts.manage');
    els.vendorForm?.classList.toggle('hidden', !canCreate);

    if (!vendors.length) {
      els.vendorsTbody.innerHTML = `
        <tr>
          <td colspan="5" class="empty-state">No vendors added yet.</td>
        </tr>
      `;
      return;
    }

    els.vendorsTbody.innerHTML = vendors
      .map((v) => {
        const contactMeta = [v.email, v.phone].filter(Boolean).join(' · ') || '—';
        const delBtn = canDelete
          ? `<button type="button" class="btn btn-sm btn-ghost" data-delete-vendor="${v.id}">Archive / Delete</button>`
          : '';
        return `
          <tr>
            <td><strong>${escapeHtml(v.name)}</strong></td>
            <td><span class="badge badge-asset">${escapeHtml(v.paymentTermsLabel)}</span></td>
            <td>${escapeHtml(contactMeta)}</td>
            <td class="code">${escapeHtml(v.taxId || '—')}</td>
            <td>${delBtn}</td>
          </tr>
        `;
      })
      .join('');
  }

  function renderPos() {
    const canCreate = hasPerm('journal.create');
    els.poForm?.classList.toggle('hidden', !canCreate);

    if (!pos.length) {
      els.posTbody.innerHTML = `
        <tr>
          <td colspan="7" class="empty-state">No purchase orders created yet.</td>
        </tr>
      `;
      return;
    }

    els.posTbody.innerHTML = pos
      .map((p) => {
        const isOpen = p.status === 'open' || p.status === 'draft';
        const statusClass =
          p.status === 'billed'
            ? 'fp-status-open'
            : p.status === 'cancelled'
            ? 'fp-status-closed'
            : 'fp-status-soft_closed';
        const actions =
          isOpen && canCreate
            ? `<div style="display: flex; gap: 4px;">
                <button type="button" class="btn btn-sm btn-primary" data-convert-po="${p.id}">Convert to Bill</button>
                <button type="button" class="btn btn-sm btn-ghost" data-cancel-po="${p.id}">Cancel</button>
              </div>`
            : p.convertedBillId
            ? `<span class="code muted">Bill #${p.convertedBillId}</span>`
            : '';

        return `
          <tr>
            <td class="code"><strong>${escapeHtml(p.poNumber)}</strong></td>
            <td>${escapeHtml(p.vendorName)}</td>
            <td class="code">${escapeHtml(p.poDate)}</td>
            <td>${escapeHtml(p.description || '—')}</td>
            <td class="num money">${formatCents(p.totalCents)}</td>
            <td><span class="fp-status-badge ${statusClass}">${escapeHtml(p.status)}</span></td>
            <td>${actions}</td>
          </tr>
        `;
      })
      .join('');
  }

  function renderPayments() {
    if (!payments.length) {
      els.paymentsTbody.innerHTML = `
        <tr>
          <td colspan="7" class="empty-state">No bill payments recorded yet.</td>
        </tr>
      `;
      return;
    }

    els.paymentsTbody.innerHTML = payments
      .map((p) => {
        const billList = p.allocations
          .map((a) => `${a.billNumber} (${formatCents(a.amountCents)})`)
          .join(', ');
        return `
          <tr>
            <td class="code">${escapeHtml(p.paymentDate)}</td>
            <td><strong>${escapeHtml(p.vendorName)}</strong></td>
            <td>${escapeHtml(p.paymentMethod.replace('_', ' '))}${p.referenceNumber ? ` · <span class="code">${escapeHtml(p.referenceNumber)}</span>` : ''}</td>
            <td>${escapeHtml(p.paymentAccountCode)} ${escapeHtml(p.paymentAccountName)}</td>
            <td style="font-size: 12px;">${escapeHtml(billList)}</td>
            <td class="num money"><strong>${formatCents(p.totalCents)}</strong></td>
            <td class="code">${p.journalEntryId ? `#${p.journalEntryId}` : '—'}</td>
          </tr>
        `;
      })
      .join('');
  }

  function renderAging() {
    if (!aging) return;
    if (els.agingGlCheck) {
      const ok = aging.reconcilesToGl;
      els.agingGlCheck.innerHTML = ok
        ? `<span style="color: var(--ok-text); font-weight: 600;">&#10003; Reconciled to GL Accounts Payable (${formatCents(aging.glApBalanceCents)} as of ${escapeHtml(aging.asOf)})</span>`
        : `<span style="color: var(--err-text); font-weight: 600;">Aging (${formatCents(aging.totals.totalCents)}) differs from GL AP (${formatCents(aging.glApBalanceCents)}) by ${formatCents(aging.reconciliationDifferenceCents)}.</span>`;
    }

    if (!aging.vendors.length) {
      els.agingTbody.innerHTML = `
        <tr>
          <td colspan="7" class="empty-state">No unpaid vendor balances as of ${escapeHtml(aging.asOf)}.</td>
        </tr>
      `;
      els.agingTfoot.innerHTML = '';
      return;
    }

    els.agingTbody.innerHTML = aging.vendors
      .map(
        (v) => `
          <tr>
            <td><strong>${escapeHtml(v.vendorName)}</strong> <span class="muted">(${v.openBillsCount})</span></td>
            <td class="num money">${formatCents(v.currentCents)}</td>
            <td class="num money">${formatCents(v.days1to30Cents)}</td>
            <td class="num money">${formatCents(v.days31to60Cents)}</td>
            <td class="num money">${formatCents(v.days61to90Cents)}</td>
            <td class="num money">${formatCents(v.days90PlusCents)}</td>
            <td class="num money"><strong>${formatCents(v.totalCents)}</strong></td>
          </tr>
        `
      )
      .join('');

    const t = aging.totals;
    els.agingTfoot.innerHTML = `
      <tr class="total-row">
        <td>Total AP Aging</td>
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
      aging = await api(ledgerUrl(`/api/reports/ap-aging?asOf=${encodeURIComponent(asOf)}`));
      renderAging();
    } catch (err) {
      showToast(err.message, 'err');
    }
  }

  async function loadPayables() {
    const today = todayISO();
    if (els.billDate && !els.billDate.value) els.billDate.value = today;
    if (els.payDate && !els.payDate.value) els.payDate.value = today;
    if (els.poDate && !els.poDate.value) els.poDate.value = today;
    if (els.agingAsOf && !els.agingAsOf.value) els.agingAsOf.value = today;

    try {
      const [cRes, bRes, poRes, pRes] = await Promise.all([
        api(ledgerUrl('/api/contacts?type=vendor')),
        api(ledgerUrl('/api/bills')),
        api(ledgerUrl('/api/purchase-orders')),
        api(ledgerUrl('/api/bill-payments')),
      ]);
      vendors = cRes.contacts || [];
      bills = bRes.bills || [];
      pos = poRes.purchaseOrders || [];
      payments = pRes.payments || [];
      populateAccountAndVendorPickers();
      renderKpis();
      renderBills();
      renderVendors();
      renderPos();
      renderPayments();
    } catch (err) {
      showToast(err.message, 'err');
    }
  }

  for (const btn of els.subtabBtns) {
    btn.addEventListener('click', () => switchSubtab(btn.dataset.apSubtab));
  }

  els.agingRefreshBtn?.addEventListener('click', loadAging);

  els.vendorForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    els.vendorSubmitBtn.disabled = true;
    try {
      await api(ledgerUrl('/api/contacts'), {
        method: 'POST',
        body: JSON.stringify({
          contactType: 'vendor',
          name: els.vendorName.value.trim(),
          paymentTermsDays: Number(els.vendorTerms.value || 30),
          email: els.vendorEmail.value.trim(),
          phone: els.vendorPhone.value.trim(),
          taxId: els.vendorTaxId.value.trim(),
        }),
      });
      els.vendorName.value = '';
      els.vendorEmail.value = '';
      els.vendorPhone.value = '';
      els.vendorTaxId.value = '';
      await loadPayables();
      showToast('Vendor added.', 'ok');
    } catch (err) {
      showToast(err.message, 'err');
    } finally {
      els.vendorSubmitBtn.disabled = false;
    }
  });

  els.vendorsTbody?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-delete-vendor]');
    if (!btn) return;
    try {
      await api(ledgerUrl(`/api/contacts/${Number(btn.dataset.deleteVendor)}`), {
        method: 'DELETE',
      });
      await loadPayables();
      showToast('Vendor removed/archived.', 'ok');
    } catch (err) {
      showToast(err.message, 'err');
    }
  });

  els.billForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    els.billSubmitBtn.disabled = true;
    try {
      const data = await api(ledgerUrl('/api/bills'), {
        method: 'POST',
        body: JSON.stringify({
          vendorId: Number(els.billVendor.value),
          billNumber: els.billNumber.value.trim(),
          billDate: els.billDate.value,
          dueDate: els.billDue.value || null,
          description: els.billDesc.value.trim(),
          lines: [
            {
              accountId: Number(els.billAccount.value),
              amount: els.billAmount.value,
              description: els.billDesc.value.trim(),
            },
          ],
        }),
      });
      if (data.state && onStateUpdated) onStateUpdated(data.state);
      els.billNumber.value = '';
      els.billAmount.value = '';
      els.billDesc.value = '';
      els.billDue.value = '';
      await loadPayables();
      showToast(`Posted vendor bill (Entry #${data.journalEntry.id}).`, 'ok');
    } catch (err) {
      showToast(err.message, 'err');
    } finally {
      els.billSubmitBtn.disabled = false;
    }
  });

  els.billsTbody?.addEventListener('click', async (e) => {
    const voidBtn = e.target.closest('[data-void-bill]');
    if (!voidBtn) return;
    if (!window.confirm('Void this vendor bill and reverse its AP journal entry?')) return;
    try {
      const data = await api(ledgerUrl(`/api/bills/${Number(voidBtn.dataset.voidBill)}/void`), {
        method: 'POST',
        body: JSON.stringify({ reason: 'Voided from Payables' }),
      });
      if (data.state && onStateUpdated) onStateUpdated(data.state);
      await loadPayables();
      showToast('Vendor bill voided.', 'ok');
    } catch (err) {
      showToast(err.message, 'err');
    }
  });

  els.payForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const checked = [...els.billsTbody.querySelectorAll('[data-pay-bill-check]:checked')];
    if (!checked.length) {
      showToast('Check at least one open bill to pay.', 'err');
      return;
    }
    const allocations = checked.map((cb) => {
      const billId = Number(cb.dataset.payBillCheck);
      const amtInput = els.billsTbody.querySelector(`[data-pay-bill-amt="${billId}"]`);
      return { billId, amount: amtInput ? amtInput.value : '0' };
    });

    els.paySubmitBtn.disabled = true;
    try {
      const data = await api(ledgerUrl('/api/bill-payments'), {
        method: 'POST',
        body: JSON.stringify({
          paymentDate: els.payDate.value,
          paymentAccountId: Number(els.payAccount.value),
          paymentMethod: els.payMethod.value,
          referenceNumber: els.payRef.value.trim(),
          allocations,
        }),
      });
      if (data.state && onStateUpdated) onStateUpdated(data.state);
      els.payRef.value = '';
      await loadPayables();
      showToast(`Posted bill payment (Entry #${data.journalEntry.id}).`, 'ok');
    } catch (err) {
      showToast(err.message, 'err');
    } finally {
      els.paySubmitBtn.disabled = false;
    }
  });

  els.poForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    els.poSubmitBtn.disabled = true;
    try {
      await api(ledgerUrl('/api/purchase-orders'), {
        method: 'POST',
        body: JSON.stringify({
          vendorId: Number(els.poVendor.value),
          poDate: els.poDate.value,
          description: els.poDesc.value.trim(),
          lines: [
            {
              accountId: Number(els.poAccount.value),
              amount: els.poAmount.value,
              description: els.poDesc.value.trim(),
            },
          ],
        }),
      });
      els.poAmount.value = '';
      els.poDesc.value = '';
      await loadPayables();
      showToast('Purchase order created.', 'ok');
    } catch (err) {
      showToast(err.message, 'err');
    } finally {
      els.poSubmitBtn.disabled = false;
    }
  });

  els.posTbody?.addEventListener('click', async (e) => {
    const convBtn = e.target.closest('[data-convert-po]');
    if (convBtn) {
      try {
        const data = await api(
          ledgerUrl(`/api/purchase-orders/${Number(convBtn.dataset.convertPo)}/convert`),
          { method: 'POST', body: JSON.stringify({}) }
        );
        if (data.state && onStateUpdated) onStateUpdated(data.state);
        await loadPayables();
        showToast(`Converted PO to Bill #${data.bill.billNumber || data.bill.id}.`, 'ok');
      } catch (err) {
        showToast(err.message, 'err');
      }
      return;
    }
    const cancelBtn = e.target.closest('[data-cancel-po]');
    if (cancelBtn) {
      try {
        await api(
          ledgerUrl(`/api/purchase-orders/${Number(cancelBtn.dataset.cancelPo)}/cancel`),
          { method: 'POST', body: JSON.stringify({}) }
        );
        await loadPayables();
        showToast('Purchase order cancelled.', 'ok');
      } catch (err) {
        showToast(err.message, 'err');
      }
    }
  });

  return { loadPayables };
}
