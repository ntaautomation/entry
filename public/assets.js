export function initAssetsUI({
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
    openBtn: document.getElementById('open-assets-btn'),
    dialog: document.getElementById('assets-dialog'),
    closeBtn: document.getElementById('close-assets-dialog'),
    tabBtns: document.querySelectorAll('[data-assets-tab]'),
    panelFixed: document.getElementById('panel-fixed-assets'),
    panelSchedules: document.getElementById('panel-amortization-schedules'),
    // Fixed Assets
    kpiCost: document.getElementById('fa-kpi-cost'),
    kpiAccum: document.getElementById('fa-kpi-accum'),
    kpiNbv: document.getElementById('fa-kpi-nbv'),
    kpiActive: document.getElementById('fa-kpi-active'),
    deprMonth: document.getElementById('fa-depr-month'),
    runDeprBtn: document.getElementById('fa-run-depr-btn'),
    faTbody: document.getElementById('fa-tbody'),
    // Disposal Panel
    disposePanel: document.getElementById('fa-dispose-panel'),
    disposeTitle: document.getElementById('fa-dispose-title'),
    disposeMeta: document.getElementById('fa-dispose-meta'),
    disposeCancelBtn: document.getElementById('fa-dispose-cancel-btn'),
    disposeForm: document.getElementById('fa-dispose-form'),
    disposeAssetId: document.getElementById('fa-dispose-asset-id'),
    disposeDate: document.getElementById('fa-dispose-date'),
    disposeProceeds: document.getElementById('fa-dispose-proceeds'),
    disposeProceedsAcc: document.getElementById('fa-dispose-proceeds-acc'),
    disposeGlAcc: document.getElementById('fa-dispose-gl-acc'),
    disposePreview: document.getElementById('fa-dispose-preview'),
    disposeSubmitBtn: document.getElementById('fa-dispose-submit-btn'),
    // Create Fixed Asset
    faCreateForm: document.getElementById('fa-create-form'),
    faCode: document.getElementById('fa-code'),
    faName: document.getElementById('fa-name'),
    faPurchaseDate: document.getElementById('fa-purchase-date'),
    faCost: document.getElementById('fa-cost'),
    faAssetAcc: document.getElementById('fa-asset-acc'),
    faIsLand: document.getElementById('fa-is-land'),
    faDeprFields: document.getElementById('fa-depr-fields'),
    faSalvage: document.getElementById('fa-salvage'),
    faLife: document.getElementById('fa-life'),
    faAccumAcc: document.getElementById('fa-accum-acc'),
    faExpAcc: document.getElementById('fa-exp-acc'),
    faCreateBtn: document.getElementById('fa-create-btn'),
    // Schedules
    schedMonth: document.getElementById('sched-month'),
    schedRunBtn: document.getElementById('sched-run-btn'),
    schedTbody: document.getElementById('sched-tbody'),
    schedCreateForm: document.getElementById('sched-create-form'),
    schedName: document.getElementById('sched-name'),
    schedType: document.getElementById('sched-type'),
    schedStartDate: document.getElementById('sched-start-date'),
    schedTotal: document.getElementById('sched-total'),
    schedMonths: document.getElementById('sched-months'),
    schedBsLabel: document.getElementById('sched-bs-label'),
    schedIsLabel: document.getElementById('sched-is-label'),
    schedBsAcc: document.getElementById('sched-bs-acc'),
    schedIsAcc: document.getElementById('sched-is-acc'),
    schedCreateBtn: document.getElementById('sched-create-btn'),
  };

  let assetsData = null;
  let schedulesData = null;
  let activeDisposingAsset = null;

  function activeNonSystemAccounts() {
    return (getAccounts() || []).filter((a) => !a.isSystem && a.isActive !== false);
  }

  function isCashAcc(a) {
    return a.cashFlowBucket === 'cash' || a.subtype === 'cash_bank';
  }

  function buildOptions(accounts, placeholder = 'Select account...') {
    if (!accounts.length) {
      return `<option value="">No matching accounts</option>`;
    }
    return [
      `<option value="">${escapeHtml(placeholder)}</option>`,
      ...accounts.map(
        (a) =>
          `<option value="${a.id}">${escapeHtml(a.code)} — ${escapeHtml(a.name)}</option>`
      ),
    ].join('');
  }

  function populateAccountPickers() {
    const accounts = activeNonSystemAccounts();
    const nonCashAssets = accounts.filter((a) => a.type === 'asset' && !isCashAcc(a));
    const cashAssets = accounts.filter((a) => a.type === 'asset');
    const expenses = accounts.filter((a) => a.type === 'expense');
    const incomeAndExpenses = accounts.filter((a) => a.type === 'income' || a.type === 'expense');

    if (els.faAssetAcc) {
      els.faAssetAcc.innerHTML = buildOptions(nonCashAssets, 'Select Asset Account...');
    }
    if (els.faAccumAcc) {
      const sorted = [...nonCashAssets].sort((a, b) => Number(Boolean(b.isContra)) - Number(Boolean(a.isContra)));
      els.faAccumAcc.innerHTML = buildOptions(sorted, 'Select Accum. Depr. Account...');
    }
    if (els.faExpAcc) {
      els.faExpAcc.innerHTML = buildOptions(expenses, 'Select Depr. Expense Account...');
    }
    if (els.disposeProceedsAcc) {
      const sortedCash = [...cashAssets].sort((a, b) => Number(isCashAcc(b)) - Number(isCashAcc(a)));
      els.disposeProceedsAcc.innerHTML = buildOptions(sortedCash, 'Select Cash/Bank Account...');
    }
    if (els.disposeGlAcc) {
      els.disposeGlAcc.innerHTML = buildOptions(incomeAndExpenses, 'Select Gain/Loss Account...');
    }

    populateScheduleAccountPickers();
  }

  function populateScheduleAccountPickers() {
    const accounts = activeNonSystemAccounts();
    const type = els.schedType?.value || 'prepaid_expense';
    if (type === 'prepaid_expense') {
      if (els.schedBsLabel) els.schedBsLabel.textContent = 'Prepaid Asset Account';
      if (els.schedIsLabel) els.schedIsLabel.textContent = 'Expense Account';
      const bsList = accounts.filter((a) => a.type === 'asset' && !isCashAcc(a));
      const isList = accounts.filter((a) => a.type === 'expense');
      if (els.schedBsAcc) els.schedBsAcc.innerHTML = buildOptions(bsList, 'Select Prepaid Asset...');
      if (els.schedIsAcc) els.schedIsAcc.innerHTML = buildOptions(isList, 'Select Expense Account...');
    } else {
      if (els.schedBsLabel) els.schedBsLabel.textContent = 'Deferred Revenue Account (Liability)';
      if (els.schedIsLabel) els.schedIsLabel.textContent = 'Revenue Account';
      const bsList = accounts.filter((a) => a.type === 'liability');
      const isList = accounts.filter((a) => a.type === 'income');
      if (els.schedBsAcc) els.schedBsAcc.innerHTML = buildOptions(bsList, 'Select Deferred Liability...');
      if (els.schedIsAcc) els.schedIsAcc.innerHTML = buildOptions(isList, 'Select Revenue Account...');
    }
  }

  function switchTab(tabName) {
    for (const btn of els.tabBtns) {
      btn.classList.toggle('active', btn.dataset.assetsTab === tabName);
    }
    els.panelFixed?.classList.toggle('hidden', tabName !== 'fixed-assets');
    els.panelSchedules?.classList.toggle('hidden', tabName !== 'schedules');
  }

  function renderFixedAssets() {
    if (!assetsData) return;
    const { summary, assets } = assetsData;
    if (els.kpiCost) els.kpiCost.textContent = formatCents(summary.totalCostCents);
    if (els.kpiAccum) els.kpiAccum.textContent = formatCents(summary.totalAccumulatedDepreciationCents);
    if (els.kpiNbv) els.kpiNbv.textContent = formatCents(summary.totalBookValueCents);
    if (els.kpiActive) els.kpiActive.textContent = String(summary.activeCount);

    const canCreate = hasPerm('journal.create');
    const canDelete = hasPerm('accounts.manage');
    if (els.runDeprBtn) els.runDeprBtn.disabled = !canCreate;
    if (els.faCreateForm) els.faCreateForm.classList.toggle('hidden', !canCreate);

    if (!assets.length) {
      els.faTbody.innerHTML = `
        <tr>
          <td colspan="8" class="empty-state">No fixed assets registered yet. Add equipment, vehicles, or land below.</td>
        </tr>
      `;
      return;
    }

    els.faTbody.innerHTML = assets
      .map((a) => {
        let statusBadge = `<span class="fp-status-badge fp-status-open">Active</span>`;
        if (a.isLand && a.status !== 'disposed') {
          statusBadge = `<span class="fp-status-badge fp-status-soft_closed">Land (No Depr.)</span>`;
        } else if (a.status === 'fully_depreciated') {
          statusBadge = `<span class="fp-status-badge fp-status-soft_closed">Fully Depr.</span>`;
        } else if (a.status === 'disposed') {
          statusBadge = `<span class="fp-status-badge fp-status-closed">Disposed</span>`;
        }

        const disposeBtn =
          canCreate && a.status !== 'disposed'
            ? `<button type="button" class="btn btn-sm btn-ghost" data-dispose-asset="${a.id}">Dispose</button>`
            : '';
        const delBtn =
          canDelete && a.runCount === 0 && a.status !== 'disposed'
            ? `<button type="button" class="btn btn-sm btn-ghost" data-delete-asset="${a.id}" title="Delete">&times;</button>`
            : '';

        const sub = `${a.assetCode ? `${a.assetCode} · ` : ''}${a.assetAccountCode} ${a.assetAccountName}${
          a.status === 'disposed' && a.disposalDate
            ? ` · Disposed ${a.disposalDate}`
            : ''
        }`;

        return `
          <tr>
            <td>
              <strong>${escapeHtml(a.name)}</strong>
              <span class="acc-subtype-sub">${escapeHtml(sub)}</span>
            </td>
            <td class="code">${escapeHtml(a.purchaseDate)}</td>
            <td class="num money">${formatCents(a.costCents)}</td>
            <td class="num money">${formatCents(a.accumulatedDepreciationCents)}</td>
            <td class="num money"><strong>${formatCents(a.bookValueCents)}</strong></td>
            <td class="num money">${a.isLand ? '<span class="muted">—</span>' : formatCents(a.monthlyDepreciationCents)}</td>
            <td>${statusBadge}</td>
            <td>
              <div style="display: flex; gap: 4px; align-items: center;">
                ${disposeBtn}
                ${delBtn}
              </div>
            </td>
          </tr>
        `;
      })
      .join('');
  }

  function updateDisposalPreview() {
    if (!activeDisposingAsset || !els.disposePreview) return;
    const proceedsNum = Number(els.disposeProceeds.value || 0);
    const proceedsCents = Number.isFinite(proceedsNum) ? Math.round(proceedsNum * 100) : 0;
    const nbv = activeDisposingAsset.bookValueCents;
    const gl = proceedsCents - nbv;
    if (gl > 0) {
      els.disposePreview.innerHTML = `Book Value: <strong>${formatCents(nbv)}</strong> → <strong style="color: var(--ok-text);">Gain on Disposal: ${formatCents(gl)}</strong>`;
    } else if (gl < 0) {
      els.disposePreview.innerHTML = `Book Value: <strong>${formatCents(nbv)}</strong> → <strong style="color: var(--err-text);">Loss on Disposal: ${formatCents(-gl)}</strong>`;
    } else {
      els.disposePreview.innerHTML = `Book Value: <strong>${formatCents(nbv)}</strong> → <strong>No Gain or Loss ($0.00)</strong>`;
    }
  }

  function openDisposalPanel(assetId) {
    const asset = assetsData?.assets.find((a) => a.id === Number(assetId));
    if (!asset) return;
    activeDisposingAsset = asset;
    els.disposeAssetId.value = String(asset.id);
    els.disposeTitle.textContent = `Record Disposal: ${asset.name}`;
    els.disposeMeta.textContent = `Cost: ${formatCents(asset.costCents)} · Accum. Depr.: ${formatCents(asset.accumulatedDepreciationCents)} · Book Value: ${formatCents(asset.bookValueCents)}`;
    els.disposeDate.value = todayISO();
    els.disposeProceeds.value = (asset.bookValueCents / 100).toFixed(2);
    updateDisposalPreview();
    els.disposePanel.classList.remove('hidden');
    els.disposePanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function renderSchedules() {
    if (!schedulesData) return;
    const { schedules } = schedulesData;
    const canCreate = hasPerm('journal.create');
    const canDelete = hasPerm('accounts.manage');
    if (els.schedRunBtn) els.schedRunBtn.disabled = !canCreate;
    if (els.schedCreateForm) els.schedCreateForm.classList.toggle('hidden', !canCreate);

    if (!schedules.length) {
      els.schedTbody.innerHTML = `
        <tr>
          <td colspan="8" class="empty-state">No prepaid or deferred schedules yet. Create one below.</td>
        </tr>
      `;
      return;
    }

    els.schedTbody.innerHTML = schedules
      .map((s) => {
        const typeLabel =
          s.scheduleType === 'prepaid_expense'
            ? '<span class="badge badge-asset">Prepaid Expense</span>'
            : '<span class="badge badge-liability">Deferred Revenue</span>';
        const statusClass = s.status === 'completed' ? 'fp-status-soft_closed' : 'fp-status-open';
        const delBtn =
          canDelete && s.monthsRecognized === 0
            ? `<button type="button" class="btn btn-sm btn-ghost" data-delete-sched="${s.id}" title="Delete">&times;</button>`
            : '';

        return `
          <tr>
            <td>
              <strong>${escapeHtml(s.name)}</strong>
              <span class="acc-subtype-sub">${escapeHtml(s.balanceSheetAccountCode)} ${escapeHtml(s.balanceSheetAccountName)} ↔ ${escapeHtml(s.incomeStatementAccountCode)} ${escapeHtml(s.incomeStatementAccountName)}</span>
            </td>
            <td>${typeLabel}</td>
            <td class="code">${escapeHtml(s.startDate)}</td>
            <td class="num money">${formatCents(s.totalAmountCents)}</td>
            <td class="num money">${formatCents(s.recognizedCents)}</td>
            <td class="num money"><strong>${formatCents(s.remainingCents)}</strong></td>
            <td>
              <span class="fp-status-badge ${statusClass}">${s.monthsRecognized}/${s.totalMonths} mo</span>
            </td>
            <td>${delBtn}</td>
          </tr>
        `;
      })
      .join('');
  }

  async function loadAll() {
    try {
      const [fa, sch] = await Promise.all([
        api(ledgerUrl('/api/fixed-assets')),
        api(ledgerUrl('/api/amortization-schedules')),
      ]);
      assetsData = fa;
      schedulesData = sch;
      renderFixedAssets();
      renderSchedules();
    } catch (err) {
      showToast(err.message, 'err');
    }
  }

  async function openDialog() {
    const today = todayISO();
    const ym = today.slice(0, 7);
    if (els.deprMonth && !els.deprMonth.value) els.deprMonth.value = ym;
    if (els.schedMonth && !els.schedMonth.value) els.schedMonth.value = ym;
    if (els.faPurchaseDate && !els.faPurchaseDate.value) els.faPurchaseDate.value = today;
    if (els.schedStartDate && !els.schedStartDate.value) els.schedStartDate.value = today;
    els.disposePanel?.classList.add('hidden');
    activeDisposingAsset = null;
    populateAccountPickers();
    switchTab('fixed-assets');
    await loadAll();
  }

  for (const btn of els.tabBtns) {
    btn.addEventListener('click', () => switchTab(btn.dataset.assetsTab));
  }

  els.faIsLand?.addEventListener('change', () => {
    els.faDeprFields?.classList.toggle('hidden', els.faIsLand.checked);
  });

  els.schedType?.addEventListener('change', populateScheduleAccountPickers);

  els.faCreateForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    els.faCreateBtn.disabled = true;
    try {
      const isLand = Boolean(els.faIsLand.checked);
      const data = await api(ledgerUrl('/api/fixed-assets'), {
        method: 'POST',
        body: JSON.stringify({
          assetCode: els.faCode.value.trim(),
          name: els.faName.value.trim(),
          purchaseDate: els.faPurchaseDate.value,
          cost: els.faCost.value,
          assetAccountId: Number(els.faAssetAcc.value),
          isLand,
          salvageValue: isLand ? 0 : els.faSalvage.value,
          usefulLifeMonths: isLand ? 0 : Number(els.faLife.value),
          accumDeprAccountId: isLand ? null : Number(els.faAccumAcc.value),
          deprExpenseAccountId: isLand ? null : Number(els.faExpAcc.value),
        }),
      });
      assetsData = { ledgerId: data.ledgerId, summary: data.summary, assets: data.assets };
      renderFixedAssets();
      els.faCode.value = '';
      els.faName.value = '';
      els.faCost.value = '';
      els.faSalvage.value = '0.00';
      els.faIsLand.checked = false;
      els.faDeprFields?.classList.remove('hidden');
      showToast(`Registered fixed asset "${data.asset.name}".`, 'ok');
    } catch (err) {
      showToast(err.message, 'err');
    } finally {
      els.faCreateBtn.disabled = false;
    }
  });

  els.runDeprBtn?.addEventListener('click', async () => {
    const periodMonth = els.deprMonth.value;
    els.runDeprBtn.disabled = true;
    try {
      const data = await api(ledgerUrl('/api/fixed-assets/depreciate'), {
        method: 'POST',
        body: JSON.stringify({ periodMonth }),
      });
      if (data.register) assetsData = data.register;
      if (data.state && onStateUpdated) onStateUpdated(data.state);
      renderFixedAssets();
      showToast(
        data.postedCount > 0
          ? `Posted depreciation for ${data.postedCount} asset(s) (${formatCents(data.totalAmountCents)}).`
          : `No eligible assets to depreciate for ${data.periodMonth}.`,
        'ok'
      );
    } catch (err) {
      showToast(err.message, 'err');
    } finally {
      els.runDeprBtn.disabled = false;
    }
  });

  els.faTbody?.addEventListener('click', async (e) => {
    const dispBtn = e.target.closest('[data-dispose-asset]');
    if (dispBtn) {
      openDisposalPanel(Number(dispBtn.dataset.disposeAsset));
      return;
    }
    const delBtn = e.target.closest('[data-delete-asset]');
    if (delBtn) {
      try {
        const data = await api(ledgerUrl(`/api/fixed-assets/${Number(delBtn.dataset.deleteAsset)}`), {
          method: 'DELETE',
        });
        assetsData = { ledgerId: data.ledgerId, summary: data.summary, assets: data.assets };
        renderFixedAssets();
        showToast('Fixed asset deleted.', 'ok');
      } catch (err) {
        showToast(err.message, 'err');
      }
    }
  });

  els.disposeProceeds?.addEventListener('input', updateDisposalPreview);
  els.disposeCancelBtn?.addEventListener('click', () => {
    els.disposePanel?.classList.add('hidden');
    activeDisposingAsset = null;
  });

  els.disposeForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!activeDisposingAsset) return;
    els.disposeSubmitBtn.disabled = true;
    try {
      const data = await api(ledgerUrl(`/api/fixed-assets/${activeDisposingAsset.id}/dispose`), {
        method: 'POST',
        body: JSON.stringify({
          disposalDate: els.disposeDate.value,
          proceeds: els.disposeProceeds.value,
          proceedsAccountId: els.disposeProceedsAcc.value ? Number(els.disposeProceedsAcc.value) : null,
          gainLossAccountId: els.disposeGlAcc.value ? Number(els.disposeGlAcc.value) : null,
        }),
      });
      if (data.register) assetsData = data.register;
      if (data.state && onStateUpdated) onStateUpdated(data.state);
      els.disposePanel?.classList.add('hidden');
      activeDisposingAsset = null;
      renderFixedAssets();
      showToast(`Disposed "${data.asset.name}" (Entry #${data.disposalEntry.id}).`, 'ok');
    } catch (err) {
      showToast(err.message, 'err');
    } finally {
      els.disposeSubmitBtn.disabled = false;
    }
  });

  els.schedCreateForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    els.schedCreateBtn.disabled = true;
    try {
      const data = await api(ledgerUrl('/api/amortization-schedules'), {
        method: 'POST',
        body: JSON.stringify({
          name: els.schedName.value.trim(),
          scheduleType: els.schedType.value,
          startDate: els.schedStartDate.value,
          totalAmount: els.schedTotal.value,
          totalMonths: Number(els.schedMonths.value),
          balanceSheetAccountId: Number(els.schedBsAcc.value),
          incomeStatementAccountId: Number(els.schedIsAcc.value),
        }),
      });
      schedulesData = { ledgerId: data.ledgerId, schedules: data.schedules };
      renderSchedules();
      els.schedName.value = '';
      els.schedTotal.value = '';
      showToast(`Created schedule "${data.schedule.name}".`, 'ok');
    } catch (err) {
      showToast(err.message, 'err');
    } finally {
      els.schedCreateBtn.disabled = false;
    }
  });

  els.schedRunBtn?.addEventListener('click', async () => {
    const periodMonth = els.schedMonth.value;
    els.schedRunBtn.disabled = true;
    try {
      const data = await api(ledgerUrl('/api/amortization-schedules/recognize'), {
        method: 'POST',
        body: JSON.stringify({ periodMonth }),
      });
      if (data.schedulesData) schedulesData = data.schedulesData;
      if (data.state && onStateUpdated) onStateUpdated(data.state);
      renderSchedules();
      showToast(
        data.postedCount > 0
          ? `Posted amortization for ${data.postedCount} schedule(s) (${formatCents(data.totalAmountCents)}).`
          : `No eligible schedules to amortize for ${data.periodMonth}.`,
        'ok'
      );
    } catch (err) {
      showToast(err.message, 'err');
    } finally {
      els.schedRunBtn.disabled = false;
    }
  });

  els.schedTbody?.addEventListener('click', async (e) => {
    const delBtn = e.target.closest('[data-delete-sched]');
    if (!delBtn) return;
    try {
      const data = await api(
        ledgerUrl(`/api/amortization-schedules/${Number(delBtn.dataset.deleteSched)}`),
        { method: 'DELETE' }
      );
      schedulesData = { ledgerId: data.ledgerId, schedules: data.schedules };
      renderSchedules();
      showToast('Amortization schedule deleted.', 'ok');
    } catch (err) {
      showToast(err.message, 'err');
    }
  });

  return { openDialog };
}
