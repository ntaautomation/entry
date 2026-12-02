/**
 * International Indirect Tax, GST / VAT / Sales Tax & BAS UI Controller
 */

export function calculateClientTaxBreakdown(amountCents, rateBps, priceMode = 'inclusive') {
  const amt = Math.round(Number(amountCents) || 0);
  const bps = Math.max(0, Math.round(Number(rateBps) || 0));
  if (amt <= 0) return { netCents: 0, taxCents: 0, grossCents: 0 };
  if (bps === 0) return { netCents: amt, taxCents: 0, grossCents: amt };
  if (priceMode === 'exclusive') {
    const taxCents = Math.round((amt * bps) / 10000);
    return { netCents: amt, taxCents, grossCents: amt + taxCents };
  }
  const taxCents = Math.round((amt * bps) / (10000 + bps));
  return { netCents: amt - taxCents, taxCents, grossCents: amt };
}

export function initTaxUI({
  getState,
  api,
  ledgerUrl,
  hasPerm,
  showToast,
  escapeHtml,
  onStateUpdated,
}) {
  const els = {
    presetSelect: document.getElementById('tax-preset-select'),
    presetTaxId: document.getElementById('tax-preset-id'),
    presetApplyBtn: document.getElementById('tax-preset-apply-btn'),
    statusBadge: document.getElementById('tax-status-badge'),
    settingsForm: document.getElementById('tax-settings-form'),
    isRegistered: document.getElementById('tax-is-registered'),
    label: document.getElementById('tax-label'),
    taxId: document.getElementById('tax-id-number'),
    basis: document.getElementById('tax-reporting-basis'),
    frequency: document.getElementById('tax-reporting-frequency'),
    priceMode: document.getElementById('tax-default-price-mode'),
    collectedAccount: document.getElementById('tax-collected-account'),
    paidAccount: document.getElementById('tax-paid-account'),
    saveSettingsBtn: document.getElementById('tax-save-settings-btn'),
    codesTbody: document.getElementById('tax-codes-tbody'),
    addCodeForm: document.getElementById('tax-add-code-form'),
    newCode: document.getElementById('tax-new-code'),
    newName: document.getElementById('tax-new-name'),
    newRate: document.getElementById('tax-new-rate'),
    newApplies: document.getElementById('tax-new-applies'),
    newCategory: document.getElementById('tax-new-category'),
    newRecoverable: document.getElementById('tax-new-recoverable'),
    addCodeBtn: document.getElementById('tax-add-code-btn'),
  };

  function populateAccountSelect(selectEl, accounts, selectedId) {
    if (!selectEl) return;
    const opts = ['<option value="">— Not assigned —</option>'];
    const sorted = [...(accounts || [])]
      .filter((a) => a.isActive !== false && (a.type === 'Liability' || a.type === 'Asset'))
      .sort((a, b) => String(a.code).localeCompare(String(b.code)));
    for (const acc of sorted) {
      const sel = String(acc.id) === String(selectedId || '') ? ' selected' : '';
      opts.push(
        `<option value="${acc.id}"${sel}>${escapeHtml(acc.code)} · ${escapeHtml(acc.name)} (${escapeHtml(acc.type)})</option>`
      );
    }
    selectEl.innerHTML = opts.join('');
  }

  function render() {
    const st = getState();
    const taxConfig = st?.taxConfig;
    if (!taxConfig) return;

    const { settings, codes = [], presets = [] } = taxConfig;
    const canManage = hasPerm('accounts.manage');

    if (els.statusBadge) {
      if (settings.isTaxRegistered) {
        els.statusBadge.className = 'status-ok';
        els.statusBadge.textContent = `Registered · ${settings.jurisdiction} (${settings.taxLabel})`;
      } else {
        els.statusBadge.className = 'muted';
        els.statusBadge.textContent = 'Not Registered (Tax Disabled)';
      }
    }

    if (els.presetSelect && presets.length) {
      const prev = els.presetSelect.value || settings.jurisdiction || 'AU';
      els.presetSelect.innerHTML = presets
        .map(
          (p) =>
            `<option value="${escapeHtml(p.code)}"${p.code === prev ? ' selected' : ''}>${escapeHtml(p.name)} — ${escapeHtml(p.taxLabel)} (${escapeHtml(p.authority)})</option>`
        )
        .join('');
    }
    if (els.presetTaxId && !els.presetTaxId.value && settings.taxIdNumber) {
      els.presetTaxId.value = settings.taxIdNumber;
    }

    if (els.isRegistered) els.isRegistered.checked = Boolean(settings.isTaxRegistered);
    if (els.label) els.label.value = settings.taxLabel || 'GST';
    if (els.taxId) els.taxId.value = settings.taxIdNumber || '';
    if (els.basis) els.basis.value = settings.reportingBasis || 'accrual';
    if (els.frequency) els.frequency.value = settings.reportingFrequency || 'quarterly';
    if (els.priceMode) els.priceMode.value = settings.defaultPriceMode || 'inclusive';

    populateAccountSelect(els.collectedAccount, st.accounts, settings.collectedAccountId);
    populateAccountSelect(els.paidAccount, st.accounts, settings.paidAccountId);

    if (els.presetApplyBtn) els.presetApplyBtn.disabled = !canManage;
    if (els.saveSettingsBtn) els.saveSettingsBtn.disabled = !canManage;
    if (els.addCodeBtn) els.addCodeBtn.disabled = !canManage;

    if (els.codesTbody) {
      if (!codes.length) {
        els.codesTbody.innerHTML =
          '<tr><td colspan="7" class="empty-state">No tax codes configured yet. Apply a country preset above or add a custom tax code below.</td></tr>';
      } else {
        els.codesTbody.innerHTML = codes
          .map(
            (c) => `
            <tr class="${c.isActive ? '' : 'muted'}">
              <td><strong>${escapeHtml(c.code)}</strong></td>
              <td>${escapeHtml(c.name)}</td>
              <td class="num">${Number(c.ratePercent).toFixed(2)}%</td>
              <td>${escapeHtml(c.appliesTo)}</td>
              <td>${c.isRecoverable ? 'Yes' : 'No'}</td>
              <td><code>${escapeHtml(c.reportCategory)}</code></td>
              <td class="num">
                ${
                  canManage
                    ? `<button type="button" class="btn btn-ghost btn-sm" data-toggle-tax-code="${c.id}" data-next-active="${c.isActive ? '0' : '1'}">${c.isActive ? 'Disable' : 'Enable'}</button>`
                    : `<span>${c.isActive ? 'Active' : 'Inactive'}</span>`
                }
              </td>
            </tr>`
          )
          .join('');
      }
    }
  }

  els.presetApplyBtn?.addEventListener('click', async () => {
    const jurisdiction = els.presetSelect?.value || 'AU';
    const taxIdNumber = els.presetTaxId?.value.trim() || '';
    els.presetApplyBtn.disabled = true;
    try {
      const data = await api(ledgerUrl('/api/tax/preset'), {
        method: 'POST',
        body: JSON.stringify({ jurisdiction, enable: true, taxIdNumber }),
      });
      if (data.state) onStateUpdated(data.state);
      render();
      showToast(
        `Applied ${data.taxConfig.settings.jurisdiction} (${data.taxConfig.settings.taxLabel}) preset and provisioned tax accounts.`,
        'ok'
      );
    } catch (err) {
      showToast(err.message, 'err');
    } finally {
      els.presetApplyBtn.disabled = !hasPerm('accounts.manage');
    }
  });

  els.settingsForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const data = await api(ledgerUrl('/api/tax/settings'), {
        method: 'PATCH',
        body: JSON.stringify({
          isTaxRegistered: Boolean(els.isRegistered?.checked),
          taxLabel: els.label?.value.trim(),
          taxIdNumber: els.taxId?.value.trim(),
          reportingBasis: els.basis?.value,
          reportingFrequency: els.frequency?.value,
          defaultPriceMode: els.priceMode?.value,
          collectedAccountId: els.collectedAccount?.value ? Number(els.collectedAccount.value) : null,
          paidAccountId: els.paidAccount?.value ? Number(els.paidAccount.value) : null,
        }),
      });
      if (data.state) onStateUpdated(data.state);
      render();
      showToast('Tax settings saved.', 'ok');
    } catch (err) {
      showToast(err.message, 'err');
    }
  });

  els.addCodeForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const code = els.newCode?.value.trim().toUpperCase();
    const name = els.newName?.value.trim();
    const ratePercent = Number(els.newRate?.value);
    if (!code || !name || !Number.isFinite(ratePercent) || ratePercent < 0) {
      showToast('Enter a valid tax code, name, and percentage rate.', 'err');
      return;
    }
    try {
      const data = await api(ledgerUrl('/api/tax/codes'), {
        method: 'POST',
        body: JSON.stringify({
          code,
          name,
          ratePercent,
          appliesTo: els.newApplies?.value || 'both',
          reportCategory: els.newCategory?.value || 'standard',
          isRecoverable: Boolean(els.newRecoverable?.checked),
        }),
      });
      if (els.newCode) els.newCode.value = '';
      if (els.newName) els.newName.value = '';
      if (els.newRate) els.newRate.value = '';
      if (data.state) onStateUpdated(data.state);
      render();
      showToast(`Added tax code ${data.taxCode.code} (${data.taxCode.ratePercent}%).`, 'ok');
    } catch (err) {
      showToast(err.message, 'err');
    }
  });

  els.codesTbody?.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-toggle-tax-code]');
    if (!btn) return;
    const id = Number(btn.dataset.toggleTaxCode);
    const isActive = btn.dataset.nextActive === '1';
    try {
      const data = await api(ledgerUrl(`/api/tax/codes/${id}`), {
        method: 'PATCH',
        body: JSON.stringify({ isActive }),
      });
      if (data.state) onStateUpdated(data.state);
      render();
      showToast(`${data.taxCode.code} ${isActive ? 'enabled' : 'disabled'}.`, 'ok');
    } catch (err) {
      showToast(err.message, 'err');
    }
  });

  return {
    openDialog() {
      render();
    },
    render,
  };
}

/**
 * Renders the jurisdiction-aware Tax Return / ATO BAS / HMRC VAT Return report HTML.
 */
export function renderTaxReturnReport(data, { escapeHtml, formatCents, hasPerm, accounts, todayISO }) {
  const report = data?.report || data;
  if (!report) {
    return '<div class="empty-state">Unable to load tax return report.</div>';
  }
  const { settings, period, reportTitle, authority, boxes = [], byCode = [], summary = {} } = report;
  const collectedCents = summary.taxCollectedCents || 0;
  const paidCents = summary.taxPaidCents || 0;
  const net = summary.netTaxPayableCents || 0;

  if (!settings?.isTaxRegistered && !byCode.length && net === 0) {
    return `
      <div class="empty-state">
        <strong>Tax / GST is not enabled for this bookkeeping system.</strong><br/>
        Go to <strong>Operations → Tax &amp; GST</strong> to select a country preset (e.g. Australia GST / ATO BAS, UK VAT, NZ GST, US Sales Tax, or Custom).
      </div>
    `;
  }

  const netLabel = net > 0 ? 'Net Tax Payable' : net < 0 ? 'Net Refund Due' : 'Balanced ($0.00)';
  const netClass = net > 0 ? 'status-err' : net < 0 ? 'status-ok' : '';

  const boxRows = boxes
    .map(
      (b) => `
      <tr class="${b.isTotal ? 'report-total-row' : ''}">
        <td><strong>${escapeHtml(b.box)}</strong></td>
        <td>${escapeHtml(b.label)}</td>
        <td class="num money">${formatCents(b.amountCents)}</td>
      </tr>`
    )
    .join('');

  const codeRows = byCode.length
    ? byCode
        .map(
          (c) => `
          <tr>
            <td><strong>${escapeHtml(c.code)}</strong></td>
            <td>${escapeHtml(c.name)}</td>
            <td class="num">${Number(c.ratePercent).toFixed(2)}%</td>
            <td class="num">${c.lineCount ?? c.count ?? 0}</td>
            <td class="num money">${formatCents(c.netCents || 0)}</td>
            <td class="num money">${formatCents(c.taxCents || 0)}</td>
            <td class="num money">${formatCents(c.grossCents ?? ((c.netCents || 0) + (c.taxCents || 0)))}</td>
          </tr>`
        )
        .join('')
    : '<tr><td colspan="7" class="empty-state">No taxed transactions posted in this period.</td></tr>';

  const bankAccounts = (accounts || []).filter(
    (a) => a.isActive !== false && (a.type === 'Asset' || a.type === 'Liability')
  );
  const bankOptions = bankAccounts
    .map(
      (a) =>
        `<option value="${a.id}">${escapeHtml(a.code)} · ${escapeHtml(a.name)}</option>`
    )
    .join('');

  const canSettle = hasPerm('journal.create') && (collectedCents !== 0 || paidCents !== 0);

  return `
    <div class="report-doc">
      <div class="report-doc-head">
        <div>
          <h3>${escapeHtml(reportTitle || `${settings.taxLabel} Return`)}</h3>
          <p class="muted">
            ${escapeHtml(authority || settings.jurisdiction)} ·
            Period: <strong>${escapeHtml(period.startDate)}</strong> to <strong>${escapeHtml(period.endDate)}</strong>
            ${settings.taxIdNumber ? ` · Tax ID: <strong>${escapeHtml(settings.taxIdNumber)}</strong>` : ''}
            · Basis: <strong>${escapeHtml(settings.reportingBasis)}</strong>
          </p>
        </div>
      </div>

      <div class="summary-grid" style="margin-bottom: 16px;">
        <div class="summary-card">
          <div class="summary-label">${escapeHtml(settings.taxLabel)} Collected (Output)</div>
          <div class="summary-value money">${formatCents(collectedCents)}</div>
        </div>
        <div class="summary-card">
          <div class="summary-label">${escapeHtml(settings.taxLabel)} Paid / Credits (Input)</div>
          <div class="summary-value money">${formatCents(paidCents)}</div>
        </div>
        <div class="summary-card">
          <div class="summary-label">${escapeHtml(netLabel)}</div>
          <div class="summary-value money ${netClass}">${formatCents(Math.abs(net))}</div>
        </div>
      </div>

      <div class="table-wrap" style="margin-bottom: 18px;">
        <table>
          <thead>
            <tr>
              <th style="width: 90px;">Box</th>
              <th>Description</th>
              <th class="num" style="width: 160px;">Amount</th>
            </tr>
          </thead>
          <tbody>${boxRows}</tbody>
        </table>
      </div>

      <h4 style="margin: 14px 0 8px;">Breakdown by Tax Code</h4>
      <div class="table-wrap" style="margin-bottom: 18px;">
        <table>
          <thead>
            <tr>
              <th>Code</th>
              <th>Name</th>
              <th class="num">Rate</th>
              <th class="num">Lines</th>
              <th class="num">Net</th>
              <th class="num">Tax</th>
              <th class="num">Gross</th>
            </tr>
          </thead>
          <tbody>${codeRows}</tbody>
        </table>
      </div>

      ${
        canSettle
          ? `
        <div class="card no-print" style="background: var(--surface-subtle); border: 1px solid var(--border); padding: 14px; margin-top: 12px;">
          <h4 style="margin: 0 0 6px;">Post ${escapeHtml(settings.taxLabel)} Settlement Entry</h4>
          <p class="muted" style="margin: 0 0 12px; font-size: 13px;">
            Clears ${escapeHtml(settings.taxLabel)} Collected and ${escapeHtml(settings.taxLabel)} Paid for this period and posts the net ${net >= 0 ? 'payment' : 'refund'} (${formatCents(Math.abs(net))}) against your bank account.
          </p>
          <form id="tax-settle-form" class="form-row" data-start="${escapeHtml(period.startDate)}" data-end="${escapeHtml(period.endDate)}">
            <div class="field">
              <label for="tax-settle-date">Settlement Date</label>
              <input id="tax-settle-date" type="date" value="${escapeHtml(todayISO())}" required />
            </div>
            <div class="field field-grow">
              <label for="tax-settle-bank">Bank / Cash Account</label>
              <select id="tax-settle-bank" required>${bankOptions}</select>
            </div>
            <div class="field" style="align-self: flex-end;">
              <button type="submit" class="btn btn-primary" id="tax-settle-btn">
                Post ${escapeHtml(settings.taxLabel)} Settlement
              </button>
            </div>
          </form>
        </div>`
          : ''
      }
    </div>
  `;
}

export function bindTaxReturnActions(container, { api, ledgerUrl, showToast, onSettled }) {
  const form = container?.querySelector('#tax-settle-form');
  if (!form) return;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const startDate = form.dataset.start;
    const endDate = form.dataset.end;
    const settlementDate = form.querySelector('#tax-settle-date')?.value;
    const bankAccountId = Number(form.querySelector('#tax-settle-bank')?.value);
    const btn = form.querySelector('#tax-settle-btn');
    if (!bankAccountId) {
      showToast('Select a bank account for the settlement.', 'err');
      return;
    }
    if (btn) btn.disabled = true;
    try {
      const data = await api(ledgerUrl('/api/tax/settle'), {
        method: 'POST',
        body: JSON.stringify({ startDate, endDate, settlementDate, bankAccountId }),
      });
      showToast(`Posted settlement entry "${data.entry.description}".`, 'ok');
      if (onSettled) onSettled(data);
    } catch (err) {
      showToast(err.message, 'err');
    } finally {
      if (btn) btn.disabled = false;
    }
  });
}
