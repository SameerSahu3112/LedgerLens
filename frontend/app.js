// LedgerLens Frontend — Stitch design, wired to the real Python/Decimal APIs.
//
// Two genuinely distinct audit modes share one shell and Stitch design language:
//   * Vendor Invoice Audit -> /api/audit, /api/batches/{id}/*, /api/vendors
//       Agents: Extractor, Math & GST Auditor, Ledger Investigator,
//               Vendor Memory Agent, Policy & Risk Scorer
//   * Production Audit -> /api/ai/analyze-production, /api/production/*, /api/pnl/*
//       Agents: Document Categorizer, Batch Extractor, P&L Calculator,
//               Anomaly Detector, Reinvestment Proposer
//
// Agents only PROPOSE. Irreversible actions run only after the human confirms
// the modal and the backend verifies batch status is AWAITING_APPROVAL.

(function () {
  'use strict';

  const API_BASE = () => String(window.API_BASE_URL || '').replace(/\/+$/, '');

  const STEPS = [
    { key: 'upload', label: 'Upload', icon: 'upload_file', short: '1' },
    { key: 'audit', label: 'Audit', icon: 'manage_search', short: '2' },
    { key: 'approve', label: 'Approve', icon: 'fact_check', short: '3' },
    { key: 'report', label: 'Report', icon: 'summarize', short: '4' },
  ];

  const state = {
    mode: localStorage.getItem('ll_mode') === 'production' ? 'production' : 'vendor',
    view: 'upload',
    lastView: { vendor: 'upload', production: 'upload' },
    backend: 'checking',
    vendor: {
      staged: null,
      batch: null,
      batchId: null,
      brief: '',
      filter: 'all',
      expanded: new Set(),
      expandedInitFor: null,
      decisions: {},
      running: false,
      runError: null,
      anim: null,
    },
    production: {
      staged: null,
      metaForm: {
        batch_id: 'PB-AI-DEMO-001',
        product: 'Eco Notebooks',
        units_produced: 1000,
        units_defective: 50,
        batch_date: '2026-12-10',
      },
      run: null,
      batchId: null,
      decisions: {},
      running: false,
      runError: null,
      anim: null,
      memory: { runs: null, feedback: null, invest: null, pnl: null, loading: false, error: null },
    },
    vendors: { list: null, loading: false, error: null },
    timers: [],
    toastTimer: null,
  };

  // -------------------------------------------------------------------------
  // Small helpers
  // -------------------------------------------------------------------------

  function esc(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function attr(value) {
    return esc(value);
  }

  function inr(value, fixed) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '₹0';
    const abs = Math.abs(n);
    const options = fixed
      ? { minimumFractionDigits: 2, maximumFractionDigits: 2 }
      : { maximumFractionDigits: Number.isInteger(n) ? 0 : 2, minimumFractionDigits: Number.isInteger(n) ? 0 : 2 };
    return (n < 0 ? '-₹' : '₹') + abs.toLocaleString('en-IN', options);
  }

  function inrFixed(value) {
    return inr(value, true);
  }

  function num(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }

  function plural(count, one, many) {
    return count === 1 ? one : (many || one + 's');
  }

  function parseTime(value) {
    if (!value) return '';
    if (/^\d{2}:\d{2}:\d{2}$/.test(String(value))) return String(value);
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return String(value).slice(11, 19);
    return d.toLocaleTimeString('en-GB', { hour12: false });
  }

  function formatDateLong(value) {
    if (!value) return '';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return String(value);
    return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
  }

  function formatDateTime(value) {
    if (!value) return '—';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return String(value);
    return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
  }

  function elapsedLabel(ms) {
    const total = Math.max(0, Math.round(num(ms) / 1000));
    if (total < 60) return `${String(total).padStart(2, '0')}s`;
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${m}m ${String(s).padStart(2, '0')}s`;
  }

  function clearTimers() {
    state.timers.forEach((id) => {
      clearTimeout(id);
    });
    state.timers = [];
  }

  function scrollToTop() {
    try {
      window.scrollTo(0, 0);
    } catch (err) {
      // Non-browser environments may not implement scrollTo.
    }
  }

  function later(fn, ms) {
    const id = window.setTimeout(fn, ms);
    state.timers.push(id);
    return id;
  }

  async function api(path, options = {}) {
    const controller = new AbortController();
    const timeoutMs = options.timeout || 20000;
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    const init = {
      method: options.method || 'GET',
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      signal: controller.signal,
    };
    if (options.body !== undefined) {
      init.body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
    }
    try {
      const res = await fetch(`${API_BASE()}${path}`, init);
      const text = await res.text();
      let data = {};
      if (text) {
        try {
          data = JSON.parse(text);
        } catch (err) {
          data = { raw: text };
        }
      }
      if (!res.ok) {
        const message = (data && (data.error || data.message)) || `HTTP ${res.status}`;
        const error = new Error(message);
        error.status = res.status;
        error.data = data;
        throw error;
      }
      return data;
    } finally {
      window.clearTimeout(timer);
    }
  }

  async function apiText(path) {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 20000);
    try {
      const res = await fetch(`${API_BASE()}${path}`, { signal: controller.signal });
      const text = await res.text();
      if (!res.ok) throw new Error(text || `HTTP ${res.status}`);
      return text;
    } finally {
      window.clearTimeout(timer);
    }
  }

  function showToast(message, tone = 'success') {
    const container = document.getElementById('toast-container');
    const msg = document.getElementById('toast-message');
    const icon = document.getElementById('toast-icon');
    if (!container || !msg) return;
    msg.textContent = message;
    if (icon) {
      const map = {
        success: ['check_circle', 'text-clean'],
        error: ['error', 'text-error'],
        warning: ['warning', 'text-warning'],
        info: ['info', 'text-primary'],
      };
      const pair = map[tone] || map.success;
      icon.textContent = pair[0];
      icon.className = `material-symbols-outlined text-[20px] ${pair[1]}`;
    }
    container.hidden = false;
    window.clearTimeout(state.toastTimer);
    state.toastTimer = window.setTimeout(() => {
      container.hidden = true;
    }, 4200);
  }

  function hideToast() {
    const container = document.getElementById('toast-container');
    if (container) container.hidden = true;
    window.clearTimeout(state.toastTimer);
  }

  // -------------------------------------------------------------------------
  // CSV helpers (client-side staging preview only; audit math stays in Python)
  // -------------------------------------------------------------------------

  function parseCsvLine(line) {
    const out = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === ',' && !inQuotes) {
        out.push(cur);
        cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur);
    return out.map((s) => s.trim());
  }

  function stageInvoiceCsv(name, csvText, source) {
    if (!csvText || !csvText.trim()) {
      return { error: 'The CSV file is empty.' };
    }
    const lines = csvText.replace(/^\ufeff/, '').split(/\r?\n/).filter((l) => l.trim());
    if (lines.length < 2) return { error: 'CSV needs a header row and at least one invoice row.' };
    const headers = parseCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
    const required = ['invoice_id', 'vendor_name', 'qty', 'unit_price', 'gst_rate', 'claimed_total'];
    const aliases = {
      invoice: 'invoice_id', invoice_no: 'invoice_id', vendor: 'vendor_name', supplier: 'vendor_name',
      quantity: 'qty', price: 'unit_price', rate: 'unit_price', gst: 'gst_rate',
      total: 'claimed_total', amount: 'claimed_total', invoice_total: 'claimed_total',
    };
    const normalized = headers.map((h) => aliases[h] || h);
    const missing = required.filter((field) => !normalized.includes(field));
    if (missing.length) {
      return { error: `CSV is missing required column(s): ${missing.join(', ')}.` };
    }
    const rows = lines.slice(1).map(parseCsvLine);
    let total = 0;
    const vendors = new Set();
    rows.forEach((cells) => {
      const row = {};
      normalized.forEach((key, idx) => { row[key] = cells[idx] !== undefined ? cells[idx] : ''; });
      total += Number(row.claimed_total) || 0;
      if (row.vendor_name) vendors.add(row.vendor_name.toLowerCase());
    });
    return {
      name: name || 'invoices.csv',
      source,
      csvText,
      rowCount: rows.length,
      vendorCount: vendors.size,
      total,
      valid: true,
    };
  }

  // -------------------------------------------------------------------------
  // Header, stepper and navigation
  // -------------------------------------------------------------------------

  function currentBatchId() {
    if (state.mode === 'vendor') {
      return (state.vendor.batch && state.vendor.batch.batch_id) || state.vendor.batchId || 'LL-2026-084';
    }
    return (state.production.run && state.production.run.batch_id) || state.production.batchId || 'PB-AI-DEMO-001';
  }

  function canVisit(view) {
    if (view === 'upload' || view === 'memory') return true;
    if (state.mode === 'vendor') return Boolean(state.vendor.batch || state.vendor.running);
    return Boolean(state.production.run || state.production.running);
  }

  function navigate(view, options = {}) {
    if (view === 'memory') {
      // allowed in both modes
    } else if (!canVisit(view)) {
      showToast('Stage a batch and run the audit first.', 'warning');
      return;
    }
    if (!options.keepTimers) clearTimers();
    if (view !== 'audit') {
      state.vendor.anim = null;
      state.production.anim = null;
    }
    state.view = view;
    if (view !== 'memory') state.lastView[state.mode] = view;
    scrollToTop();
    render();
    if (view === 'memory') {
      if (state.mode === 'vendor') loadVendors();
      else loadProductionMemory();
    }
    if (view === 'report') {
      if (state.mode === 'vendor' && state.vendor.batch) refreshVendorBatch();
      if (state.mode === 'production' && state.production.run) refreshProductionRun();
    }
    if (view === 'approve' && state.mode === 'vendor' && state.vendor.batch) initVendorExpanded();
    if (view === 'approve' && state.mode === 'production' && state.production.run) ensureProductionDecisions();
    if (view === 'approve') initDecisionsForMode();
  }

  function setMode(mode) {
    if (mode === state.mode) return;
    clearTimers();
    const wasMemory = state.view === 'memory';
    state.mode = mode;
    localStorage.setItem('ll_mode', mode);
    if (wasMemory) {
      state.view = 'memory';
    } else {
      const target = state.lastView[mode] || 'upload';
      if (canVisit(target) && target !== 'memory') {
        state.view = target;
      } else {
        state.view = 'upload';
      }
    }
    scrollToTop();
    render();
    if (state.view === 'memory') {
      if (mode === 'vendor') loadVendors();
      else loadProductionMemory();
    }
    if (state.view === 'report') {
      if (mode === 'vendor' && state.vendor.batch) refreshVendorBatch();
      if (mode === 'production' && state.production.run) refreshProductionRun();
    }
  }

  function renderHeader() {
    const stepper = document.getElementById('stepper');
    if (stepper) {
      const currentIndex = STEPS.findIndex((s) => s.key === state.view);
      stepper.innerHTML = STEPS.map((step, idx) => {
        const stepIndex = idx;
        let cls = 'inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-full transition-colors duration-state-change cursor-pointer whitespace-nowrap ';
        let icon = step.icon;
        if (state.view === step.key) {
          cls += 'bg-primary text-on-primary';
        } else if (currentIndex > -1 && stepIndex < currentIndex) {
          cls += 'bg-clean-container text-on-clean-container hover:bg-clean-container/80';
          icon = 'check';
        } else {
          cls += 'bg-surface-container-low text-on-surface-variant hover:bg-surface-container';
        }
        const chevron = idx < STEPS.length - 1
          ? '<span class="material-symbols-outlined text-[16px] text-on-surface-variant" aria-hidden="true">chevron_right</span>'
          : '';
        return `<button type="button" data-nav="${step.key}" aria-current="${state.view === step.key ? 'step' : 'false'}" class="${cls}">
            <span class="material-symbols-outlined text-[16px]" aria-hidden="true">${icon}</span>
            <span class="font-label text-label-md">${step.label}</span>
          </button>${chevron}`;
      }).join('');
    }

    const modeSwitch = document.getElementById('mode-switch');
    if (modeSwitch) {
      const btn = (mode, label, icon) => {
        const active = state.mode === mode;
        return `<button type="button" data-mode="${mode}" aria-pressed="${active}" class="inline-flex items-center gap-1 px-3 py-1.5 rounded-full transition-colors duration-state-change cursor-pointer ${active ? 'bg-primary text-on-primary shadow-sm' : 'text-on-surface-variant hover:text-on-surface'}">
          <span class="material-symbols-outlined text-[15px]" aria-hidden="true">${icon}</span>
          <span class="font-label text-label-md">${label}</span>
        </button>`;
      };
      modeSwitch.innerHTML = btn('vendor', 'Vendor', 'receipt_long') + btn('production', 'Production', 'factory');
    }

    const memoryLabel = document.getElementById('memory-link-label');
    if (memoryLabel) memoryLabel.textContent = state.mode === 'vendor' ? 'Vendor Memory' : 'Batch Memory';
    const memoryLink = document.getElementById('memory-link');
    if (memoryLink) {
      const active = state.view === 'memory';
      memoryLink.className = `hidden md:inline-flex items-center gap-1.5 px-3 py-1.5 rounded transition-colors duration-state-change cursor-pointer ${active ? 'bg-primary-container text-on-primary-container' : 'text-on-surface-variant hover:bg-surface-container-low hover:text-on-surface'}`;
      memoryLink.setAttribute('aria-current', active ? 'page' : 'false');
    }
    const pill = document.getElementById('batch-id-pill');
    if (pill) pill.textContent = `Batch #${currentBatchId()}`;

    const dot = document.getElementById('backend-dot');
    const label = document.getElementById('backend-label');
    const backendPill = document.getElementById('backend-pill');
    if (dot && label && backendPill) {
      if (state.backend === 'ok') {
        dot.className = 'w-2 h-2 rounded-full bg-clean';
        label.textContent = 'Connected';
        backendPill.title = 'LedgerLens API connected';
      } else if (state.backend === 'offline') {
        dot.className = 'w-2 h-2 rounded-full bg-error';
        label.textContent = 'Offline';
        backendPill.title = 'LedgerLens API unreachable';
      } else {
        dot.className = 'w-2 h-2 rounded-full bg-outline';
        label.textContent = 'Checking…';
      }
    }
    const banner = document.getElementById('backend-banner');
    if (banner) banner.hidden = state.backend !== 'offline';
  }

  function render() {
    renderHeader();
    const root = document.getElementById('view-root');
    if (!root) return;
    let inner = '';
    if (state.mode === 'vendor') {
      if (state.view === 'upload') inner = vendorUploadView();
      else if (state.view === 'audit') inner = vendorAuditView();
      else if (state.view === 'approve') inner = vendorApprovalView();
      else if (state.view === 'report') inner = vendorReportView();
      else if (state.view === 'memory') inner = vendorMemoryView();
    } else {
      if (state.view === 'upload') inner = productionUploadView();
      else if (state.view === 'audit') inner = productionAuditView();
      else if (state.view === 'approve') inner = productionApprovalView();
      else if (state.view === 'report') inner = productionReportView();
      else if (state.view === 'memory') inner = productionMemoryView();
    }
    const animating = Boolean(
      (state.mode === 'vendor' && state.view === 'audit' && state.vendor.anim && !state.vendor.anim.complete) ||
      (state.mode === 'production' && state.view === 'audit' && state.production.anim && !state.production.anim.complete)
    );
    root.innerHTML = animating ? inner : `<div class="view-enter flex flex-col gap-6">${inner}</div>`;
    window.dispatchEvent(new CustomEvent('ledgerlens:view-change', {
      detail: { view: state.view, mode: state.mode },
    }));
  }

  function refreshBackendStatus() {
    state.backend = 'checking';
    renderHeader();
    api('/api/health', { timeout: 10000 })
      .then((data) => {
        state.backend = data && data.status === 'ok' ? 'ok' : 'offline';
        renderHeader();
      })
      .catch(() => {
        state.backend = 'offline';
        renderHeader();
      });
  }

  // -------------------------------------------------------------------------
  // Shared UI pieces
  // -------------------------------------------------------------------------

  function errorCard(title, message, retryAttr) {
    return `<div class="bg-error-container border border-error/30 rounded-lg px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-on-error-container">
      <div class="flex items-center gap-2.5">
        <span class="material-symbols-outlined text-[20px]" aria-hidden="true">error</span>
        <div>
          <p class="font-title text-title-sm">${esc(title)}</p>
          <p class="font-body text-body-sm">${esc(message)}</p>
        </div>
      </div>
      ${retryAttr ? `<button type="button" ${retryAttr} class="px-3 py-1.5 rounded bg-surface-card text-primary border border-outline-variant font-label text-label-md hover:bg-surface-container-low cursor-pointer">Retry</button>` : ''}
    </div>`;
  }

  function skeletonRow() {
    return `<div class="rounded-md border border-outline-variant bg-surface-container-low/50 p-3.5 flex items-center gap-3" aria-busy="true">
      <div class="h-3.5 w-16 rounded-sm bg-surface-container animate-pulse shrink-0"></div>
      <div class="h-3.5 w-3/4 rounded-sm bg-surface-container animate-pulse"></div>
    </div>`;
  }

  function logIconClass(level) {
    if (level === 'error') return 'text-error';
    if (level === 'warning') return 'text-warning';
    if (level === 'info') return 'text-primary';
    return 'text-clean';
  }

  function logRowClass(level) {
    if (level === 'warning') return 'bg-warning-container border border-warning/30 text-on-warning-container';
    return 'bg-surface-container-low';
  }

  // -------------------------------------------------------------------------
  // Vendor Invoice Audit — Upload
  // -------------------------------------------------------------------------

  const VENDOR_AGENT_PLACEHOLDERS = [
    { name: 'Extractor', icon: 'description', role: 'Parses vendor invoice CSV and validates schema fields' },
    { name: 'Math & GST Auditor', icon: 'calculate', role: 'Recomputes line totals and GST in a Python Decimal sandbox' },
    { name: 'Ledger Investigator', icon: 'account_balance', role: 'Cross-checks invoices against settled bank_ledger payouts' },
    { name: 'Vendor Memory Agent', icon: 'history', role: 'Surfaces repeat-offender vendors with prior audit flags' },
    { name: 'Policy & Risk Scorer', icon: 'policy', role: 'Routes bills over ₹10,000 for human review and scores risk' },
  ];

  function vendorUploadView() {
    const staged = state.vendor.staged;
    const err = state.vendor.uploadError;
    const preview = staged
      ? `<div id="staged-preview" class="mt-5 rounded-md border border-outline-variant bg-surface-container-low p-4 flex flex-col gap-3">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div class="flex items-center gap-2.5">
              <span class="material-symbols-outlined text-[20px] text-clean" aria-hidden="true">check_circle</span>
              <div>
                <p class="font-title text-title-md text-on-surface">${esc(staged.name)}</p>
                <p class="font-body text-body-sm text-on-surface-variant tabular-nums">${staged.rowCount} ${plural(staged.rowCount, 'invoice')} · Total ${inr(staged.total)} · ${staged.vendorCount} unique ${plural(staged.vendorCount, 'vendor')}</p>
              </div>
            </div>
            <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-clean-container text-on-clean-container font-label text-label-md">
              <span class="material-symbols-outlined text-[14px]" aria-hidden="true">verified</span>
              Schema valid
            </span>
          </div>
        </div>`
      : '';
    const errorBox = `<div id="upload-error" ${err ? '' : 'hidden'} role="alert" class="mt-4 flex items-center gap-2.5 px-4 py-3 rounded-md bg-error-container text-on-error-container">
        <span class="material-symbols-outlined text-[18px] shrink-0" aria-hidden="true">error</span>
        <span class="font-body text-body-sm">${esc(err || 'No invoice CSV staged yet. Drop a file or click "Load demo batch" to run the audit.')}</span>
      </div>`;

    return `
      <div class="mb-2">
        <div class="inline-flex items-center gap-2 mb-3 px-2.5 py-1 rounded-full bg-primary-container text-on-primary-container font-label text-label-md">
          <span class="material-symbols-outlined text-[15px]" aria-hidden="true">receipt_long</span>
          Vendor Invoice Audit AI layer · 5 agents · Python Decimal checks
        </div>
        <h1 class="font-headline text-display-lg-mobile lg:text-display-lg text-on-surface text-balance mb-2">Upload vendor invoice batch</h1>
        <p class="font-body text-body-lg text-on-surface-variant max-w-prose text-pretty">
          Stage your payout CSV before bank release. LedgerLens verifies math, GST, and bank ledger history without moving funds.
        </p>
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <section class="lg:col-span-8 flex flex-col gap-6">
          <div class="bg-surface-card rounded-lg border border-outline-variant p-8 shadow-[0_2px_10px_rgba(31,47,87,0.05)]">
            <label for="vendor-csv-input" id="vendor-dropzone" class="flex flex-col items-center justify-center text-center border-2 border-dashed border-outline-variant hover:border-primary bg-surface-container-low/60 rounded-lg px-6 py-14 cursor-pointer transition-colors duration-state-change">
              <input id="vendor-csv-input" type="file" accept=".csv,text/csv" class="sr-only">
              <span class="inline-flex items-center justify-center w-14 h-14 rounded-full bg-surface-card border border-outline-variant text-primary mb-4 shadow-sm">
                <span class="material-symbols-outlined text-[28px]" aria-hidden="true">upload_file</span>
              </span>
              <span id="dropzone-title" class="font-headline text-headline-md text-on-surface mb-1">Drop invoices.csv here</span>
              <span class="font-body text-body-md text-on-surface-variant mb-4">
                Or click to browse UTF-8 CSV exports from Zoho Books, Tally, or RazorpayX
              </span>
              <span class="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-surface-card border border-outline-variant font-label text-label-md text-on-surface-variant">
                <span class="material-symbols-outlined text-[15px]" aria-hidden="true">photo_camera</span>
                Bill photos coming soon
              </span>
            </label>

            ${errorBox}
            ${preview}

            <div class="mt-6 pt-6 border-t border-outline-variant flex flex-wrap items-center justify-between gap-4">
              <div class="flex items-center gap-2 text-on-surface-variant">
                <span class="material-symbols-outlined text-[18px]" aria-hidden="true">lock</span>
                <span class="font-body text-body-sm">Read-only pre-payment check. No bank transfers are initiated here.</span>
              </div>
              <div class="flex flex-wrap items-center gap-3">
                <button data-load-vendor-demo type="button" class="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded bg-surface-card text-primary border border-outline-variant hover:bg-surface-container-low focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary transition-colors duration-state-change cursor-pointer">
                  <span class="material-symbols-outlined text-[18px]" aria-hidden="true">dataset</span>
                  <span class="font-label text-label-lg">Load demo batch</span>
                </button>
                <button data-run-vendor-audit type="button" class="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded bg-crimson text-on-crimson hover:bg-crimson-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary transition-colors duration-state-change shadow-sm cursor-pointer">
                  <span class="material-symbols-outlined text-[18px]" aria-hidden="true">play_arrow</span>
                  <span class="font-label text-label-lg">Run audit</span>
                </button>
              </div>
            </div>
          </div>
        </section>

        <aside class="lg:col-span-4 flex flex-col gap-6">
          <article class="bg-surface-card rounded-lg border border-outline-variant p-6 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col gap-5">
            <header class="flex items-center justify-between gap-2">
              <h2 class="font-title text-title-lg text-on-surface">What LedgerLens checks</h2>
              <span class="material-symbols-outlined text-[20px] text-primary" aria-hidden="true">shield</span>
            </header>
            <ul class="flex flex-col gap-4">
              <li class="flex items-start gap-3">
                <span class="inline-flex items-center justify-center w-7 h-7 rounded-full bg-warning-container text-on-warning-container shrink-0 mt-0.5">
                  <span class="material-symbols-outlined text-[16px]" aria-hidden="true">calculate</span>
                </span>
                <div>
                  <p class="font-title text-title-sm text-on-surface">Math &amp; GST</p>
                  <p class="font-body text-body-sm text-on-surface-variant">Recomputes line totals, CGST/SGST slabs, and rounding in a Python sandbox.</p>
                </div>
              </li>
              <li class="flex items-start gap-3">
                <span class="inline-flex items-center justify-center w-7 h-7 rounded-full bg-error-container text-on-error-container shrink-0 mt-0.5">
                  <span class="material-symbols-outlined text-[16px]" aria-hidden="true">content_copy</span>
                </span>
                <div>
                  <p class="font-title text-title-sm text-on-surface">Duplicates in bank ledger</p>
                  <p class="font-body text-body-sm text-on-surface-variant">Cross-checks vendor + invoice number + amount against settled payouts.</p>
                </div>
              </li>
              <li class="flex items-start gap-3">
                <span class="inline-flex items-center justify-center w-7 h-7 rounded-full bg-primary-container text-on-primary-container shrink-0 mt-0.5">
                  <span class="material-symbols-outlined text-[16px]" aria-hidden="true">trending_up</span>
                </span>
                <div>
                  <p class="font-title text-title-sm text-on-surface">Price drift</p>
                  <p class="font-body text-body-sm text-on-surface-variant">Flags unit-rate increases above historical vendor contracts.</p>
                </div>
              </li>
              <li class="flex items-start gap-3">
                <span class="inline-flex items-center justify-center w-7 h-7 rounded-full bg-repeat-container text-on-repeat-container shrink-0 mt-0.5">
                  <span class="material-symbols-outlined text-[16px]" aria-hidden="true">history</span>
                </span>
                <div>
                  <p class="font-title text-title-sm text-on-surface">Vendor history</p>
                  <p class="font-body text-body-sm text-on-surface-variant">Surfaces repeat-offender vendors with prior audit flags.</p>
                </div>
              </li>
              <li class="flex items-start gap-3">
                <span class="inline-flex items-center justify-center w-7 h-7 rounded-full bg-policy-container text-on-policy-container shrink-0 mt-0.5">
                  <span class="material-symbols-outlined text-[16px]" aria-hidden="true">policy</span>
                </span>
                <div>
                  <p class="font-title text-title-sm text-on-surface">Expense policy</p>
                  <p class="font-body text-body-sm text-on-surface-variant">Routes bills over ₹10,000 or missing PO references for review.</p>
                </div>
              </li>
            </ul>
          </article>

          <article class="bg-surface-card rounded-lg border border-primary/20 p-6 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col gap-4">
            <header class="flex items-center justify-between gap-2">
              <h2 class="font-title text-title-lg text-on-surface">Vendor AI layer</h2>
              <span class="font-mono text-mono-sm text-on-surface-variant">5 agents</span>
            </header>
            <ol class="flex flex-col gap-2.5">
              ${VENDOR_AGENT_PLACEHOLDERS.map((agent, idx) => `
                <li class="flex items-center gap-2.5">
                  <span class="inline-flex items-center justify-center w-6 h-6 rounded-full bg-surface-container-low text-on-surface-variant font-mono text-mono-sm shrink-0">${idx + 1}</span>
                  <span class="material-symbols-outlined text-[16px] text-primary" aria-hidden="true">${agent.icon}</span>
                  <span class="font-body text-body-sm text-on-surface">${esc(agent.name)}</span>
                </li>`).join('')}
            </ol>
            <p class="font-body text-body-sm text-on-surface-variant border-t border-outline-variant pt-3">
              Pipeline: INGESTED → MATH_CHECKED → LEDGER_CHECKED → RISK_SCORED → AWAITING_APPROVAL. Agents only propose.
            </p>
          </article>
        </aside>
      </div>`;
  }

  async function loadVendorDemo() {
    try {
      const csvText = await apiText('/api/demo/invoices');
      const staged = stageInvoiceCsv('demo_invoices_dec2026.csv', csvText, 'demo');
      if (staged.error) {
        state.vendor.uploadError = staged.error;
        render();
        showToast(staged.error, 'error');
        return;
      }
      state.vendor.staged = staged;
      state.vendor.uploadError = null;
      state.vendor.batchId = 'LL-2026-084';
      render();
      showToast(`Demo batch #LL-2026-084 loaded (${staged.rowCount} invoices, ${inr(staged.total)})`, 'success');
    } catch (err) {
      state.vendor.uploadError = `Could not load the demo batch: ${err.message}`;
      render();
      showToast(state.vendor.uploadError, 'error');
    }
  }

  function handleVendorFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const staged = stageInvoiceCsv(file.name, String(reader.result || ''), 'csv');
      if (staged.error) {
        state.vendor.staged = null;
        state.vendor.uploadError = staged.error;
        render();
        showToast(staged.error, 'error');
        return;
      }
      state.vendor.staged = staged;
      state.vendor.uploadError = null;
      render();
      showToast(`Staged ${file.name} (${staged.rowCount} invoices) for audit`, 'success');
    };
    reader.onerror = () => {
      showToast('Could not read that CSV file.', 'error');
    };
    reader.readAsText(file);
  }

  async function runVendorAudit() {
    if (state.vendor.running) return;
    const staged = state.vendor.staged;
    if (!staged) {
      state.vendor.uploadError = 'No invoice CSV staged yet. Drop a file or click "Load demo batch" to run the audit.';
      render();
      showToast('Stage a CSV or load the demo batch first.', 'warning');
      return;
    }
    clearTimers();
    state.vendor.running = true;
    state.vendor.runError = null;
    state.vendor.batch = null;
    state.vendor.decisions = {};
    state.vendor.expanded = new Set();
    state.vendor.expandedInitFor = null;
    state.vendor.anim = { progress: 8, agentsDone: 0, logsShown: 0, complete: false };
    state.view = 'audit';
    scrollToTop();
    render();
    try {
      const payload = staged.source === 'demo'
        ? { source: 'demo' }
        : { source: 'csv', csv_text: staged.csvText, filename: staged.name };
      const data = await api('/api/audit', { method: 'POST', body: payload, timeout: 40000 });
      state.vendor.running = false;
      state.vendor.batch = data;
      state.vendor.batchId = data.batch_id;
      state.vendor.brief = data.brief || '';
      initVendorDecisions();
      startVendorAuditAnimation();
    } catch (err) {
      state.vendor.running = false;
      state.vendor.anim = null;
      state.vendor.runError = err.message || 'Audit failed.';
      render();
      showToast(`Audit failed: ${state.vendor.runError}`, 'error');
    }
  }

  function vendorAuditView() {
    const batch = state.vendor.batch;
    const anim = state.vendor.anim;
    if (state.vendor.running && !batch) {
      // Request in flight; show a deterministic in-progress shell.
      const st = state.vendor.staged || {};
      const agents = VENDOR_AGENT_PLACEHOLDERS.map((a, i) => ({
        ...a, status: i === 0 ? 'running' : 'pending', detail: i === 0 ? 'Parsing CSV rows…' : 'Queued',
      }));
      return vendorAuditShell({
        batchId: state.vendor.batchId || 'LL-2026-084',
        subtitle: `${st.rowCount || 0} invoices totaling ${inr(st.total || 0)} · Elapsed 00:00`,
        progress: 8,
        agents,
        logs: [],
        animating: true,
        complete: false,
        hasBatch: false,
        error: state.vendor.runError,
      });
    }
    if (state.vendor.runError && !batch) {
      return `<div class="flex flex-col gap-4">
        ${errorCard('Audit failed', state.vendor.runError, 'data-retry-vendor-audit')}
        <div><button type="button" data-nav="upload" class="inline-flex items-center gap-2 px-4 py-2 rounded bg-surface-card text-primary border border-outline-variant hover:bg-surface-container-low font-label text-label-lg cursor-pointer"><span class="material-symbols-outlined text-[18px]" aria-hidden="true">arrow_back</span>Back to upload</button></div>
      </div>`;
    }
    if (!batch && !anim) {
      return `<div class="bg-surface-card rounded-lg border border-outline-variant p-10 text-center flex flex-col items-center gap-3">
        <span class="material-symbols-outlined text-[36px] text-on-surface-variant" aria-hidden="true">manage_search</span>
        <h1 class="font-headline text-headline-md text-on-surface">No vendor audit in progress</h1>
        <p class="font-body text-body-md text-on-surface-variant">Stage a CSV batch and run the audit to see the agent pipeline here.</p>
        <button type="button" data-nav="upload" class="inline-flex items-center gap-2 px-5 py-2.5 rounded bg-crimson text-on-crimson hover:bg-crimson-hover font-label text-label-lg cursor-pointer"><span class="material-symbols-outlined text-[18px]" aria-hidden="true">upload_file</span>Go to upload</button>
      </div>`;
    }
    if (!batch) return '';

    const summary = batch.summary || {};
    const agentsData = batch.agents || [];
    const placeholders = VENDOR_AGENT_PLACEHOLDERS;
    const totalSteps = Math.max(agentsData.length || placeholders.length, 1);
    let agents;
    if (anim && !anim.complete) {
      agents = placeholders.map((base, idx) => {
        const fromServer = agentsData[idx] || {};
        let status = 'pending';
        if (idx < anim.agentsDone) status = 'done';
        else if (idx === anim.agentsDone) status = 'running';
        return {
          ...base,
          ...fromServer,
          icon: fromServer.icon || base.icon,
          status,
          detail: fromServer.detail || (status === 'running' ? 'Working in Python sandbox…' : status === 'done' ? 'Completed' : 'Queued after previous agent'),
        };
      });
    } else {
      agents = (agentsData.length ? agentsData : placeholders).map((a, idx) => ({
        ...(placeholders[idx] || {}), ...a, status: 'done',
        detail: a.detail || 'Completed',
      }));
    }
    const logs = batch.activity_log || [];
    const shownLogs = anim && !anim.complete ? logs.slice(0, anim.logsShown) : logs;
    const progress = anim && !anim.complete ? anim.progress : 100;
    const complete = !anim || anim.complete;
    const subtitle = `${summary.total_count || 0} invoices totaling ${inr(summary.total_amount || 0)} · Elapsed ${elapsedClock(batch.elapsed_ms)}`;
    return vendorAuditShell({
      batchId: batch.batch_id,
      subtitle,
      progress,
      agents,
      logs: shownLogs,
      animating: !complete,
      complete,
      hasBatch: true,
      error: null,
    });
  }

  function elapsedClock(ms) {
    const secs = Math.max(0, Math.round(num(ms) / 1000));
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function vendorAuditShell({ batchId, subtitle, progress, agents, logs, animating, complete, hasBatch, error }) {
    const doneOrActive = agents.filter((a) => a.status === 'done' || a.status === 'running').length;
    const total = agents.length;
    const agentItems = agents.map((agent) => {
      const status = agent.status === 'done' || agent.status === 'running' ? agent.status : 'pending';
      let liCls = 'flex items-start gap-3.5 p-4 rounded-md ';
      let iconCls = 'inline-flex items-center justify-center w-8 h-8 rounded-full shrink-0 ';
      let icon = 'schedule';
      let spin = '';
      let badgeCls = 'inline-flex items-center gap-1 px-2 py-0.5 rounded-full font-label text-label-md ';
      let badgeIcon = 'pause';
      let badgeText = 'Waiting';
      let detailCls = 'font-body text-body-sm text-on-surface-variant mt-0.5';
      if (status === 'done') {
        liCls += 'bg-surface-container-low border border-outline-variant';
        iconCls += 'bg-clean-container text-on-clean-container';
        icon = 'check_circle';
        badgeCls += 'bg-clean-container text-on-clean-container';
        badgeIcon = 'done';
        badgeText = 'Done';
      } else if (status === 'running') {
        liCls += 'bg-primary-container/60 border border-primary';
        iconCls += 'bg-primary text-on-primary';
        icon = 'progress_activity';
        spin = ' animate-spin';
        badgeCls += 'bg-primary text-on-primary';
        badgeIcon = 'play_circle';
        badgeText = 'Running';
        detailCls = 'font-mono text-mono-sm text-on-surface tabular-nums mt-1';
      } else {
        liCls += 'bg-surface-container-low/50 border border-outline-variant';
        iconCls += 'bg-surface-container text-on-surface-variant';
        badgeCls += 'bg-surface-container text-on-surface-variant';
      }
      return `<li class="${liCls}">
        <span class="${iconCls}"><span class="material-symbols-outlined text-[18px]${spin}" aria-hidden="true">${icon}</span></span>
        <div class="flex-1 min-w-0">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <p class="font-title text-title-md text-on-surface">${esc(agent.name)}</p>
            <span class="${badgeCls}">
              <span class="material-symbols-outlined text-[13px]" aria-hidden="true">${badgeIcon}</span>
              ${badgeText}
            </span>
          </div>
          <p class="${detailCls}">${esc(agent.detail || '')}</p>
        </div>
      </li>`;
    }).join('');

    const logItems = logs.length
      ? logs.map((log) => `<li class="flex items-start gap-3 p-3 rounded-md ${logRowClass(log.level)}">
          <span class="font-mono text-mono-sm ${log.level === 'warning' ? '' : 'text-on-surface-variant'} tabular-nums shrink-0 mt-0.5">${esc(parseTime(log.ts))}</span>
          <span class="material-symbols-outlined text-[18px] ${log.level === 'warning' ? '' : logIconClass(log.level)} shrink-0 mt-0.5" aria-hidden="true">${esc(log.icon || 'info')}</span>
          <p class="font-body text-body-md ${log.level === 'warning' ? 'font-medium' : 'text-on-surface'}">${esc(log.message || '')}</p>
        </li>`).join('')
      : `<li class="p-4 rounded-md bg-surface-container-low text-center font-body text-body-sm text-on-surface-variant">Waiting for the Extractor to read the staged CSV…</li>`;

    const btnDisabled = !hasBatch || animating;
    return `
      <section class="bg-surface-card rounded-lg border border-outline-variant p-6 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col gap-4">
        <div class="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 class="font-headline text-headline-lg text-on-surface">${complete ? 'Audit complete: Batch' : 'Auditing Batch'} #${esc(batchId)}</h1>
            <p class="font-body text-body-md text-on-surface-variant tabular-nums">${esc(subtitle)}</p>
          </div>
          <div class="inline-flex items-center gap-2 px-3.5 py-2 rounded-full bg-surface-container-low border border-outline-variant text-on-surface">
            <span class="material-symbols-outlined text-[18px] text-primary" aria-hidden="true">lock</span>
            <span class="font-label text-label-md">Agent never moves money without your approval</span>
          </div>
        </div>
        <div class="flex flex-col gap-2">
          <div class="flex items-center justify-between">
            <span class="font-label text-label-md text-on-surface">Overall progress</span>
            <span class="font-mono text-mono-md text-on-surface tabular-nums">${progress}%</span>
          </div>
          <div class="w-full h-2.5 rounded-full bg-surface-container overflow-hidden" role="progressbar" aria-valuenow="${progress}" aria-valuemin="0" aria-valuemax="100" aria-label="Vendor audit progress">
            <div class="h-full rounded-full progress-fill ${complete ? 'is-complete' : ''}" style="width: ${progress}%;"></div>
          </div>
        </div>
      </section>

      ${error ? errorCard('Audit error', error, 'data-retry-vendor-audit') : ''}

      <div class="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <section class="lg:col-span-5 bg-surface-card rounded-lg border border-outline-variant p-6 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col gap-5">
          <div class="flex items-center justify-between gap-2">
            <h2 class="font-headline text-headline-sm text-on-surface">Agent pipeline</h2>
            <span class="font-label text-label-md text-on-surface-variant tabular-nums">${doneOrActive} of ${total} stages active/done</span>
          </div>
          <ol class="flex flex-col gap-4">${agentItems}</ol>
          <div class="pt-2 flex flex-wrap items-center justify-between gap-3">
            <span class="font-body text-body-sm text-on-surface-variant">${complete ? 'Audit paused for human approval' : 'Auto-advances on completion'}</span>
            <button type="button" data-nav="approve" ${btnDisabled ? 'disabled' : ''} class="inline-flex items-center gap-1.5 px-4 py-2 rounded font-label text-label-lg transition-colors duration-state-change ${btnDisabled ? 'bg-surface-container text-on-surface-variant cursor-not-allowed' : 'bg-crimson text-on-crimson hover:bg-crimson-hover cursor-pointer'}">
              <span>Inspect approval queue</span>
              <span class="material-symbols-outlined text-[18px]" aria-hidden="true">arrow_forward</span>
            </button>
          </div>
        </section>

        <section class="lg:col-span-7 bg-surface-card rounded-lg border border-outline-variant p-6 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col gap-4">
          <div class="flex items-center justify-between gap-4 border-b border-outline-variant pb-4">
            <div class="flex items-center gap-2">
              <span class="material-symbols-outlined text-[20px] text-primary" aria-hidden="true">terminal</span>
              <h2 class="font-headline text-headline-sm text-on-surface">Live activity log</h2>
            </div>
            <span class="font-mono text-mono-sm text-on-surface-variant tabular-nums">Stream: #${esc(batchId)}</span>
          </div>
          <ul class="flex flex-col gap-3">${logItems}</ul>
          ${animating ? skeletonRow() : ''}
        </section>
      </div>`;
  }

  function startVendorAuditAnimation() {
    const batch = state.vendor.batch;
    if (!batch) return;
    const agents = batch.agents || [];
    const logs = batch.activity_log || [];
    const totalSteps = Math.max(agents.length, 1);
    state.vendor.anim = {
      progress: 12,
      agentsDone: 0,
      logsShown: logs.length ? 1 : 0,
      complete: false,
    };
    render();
    const tick = () => {
      if (state.mode !== 'vendor' || state.view !== 'audit' || !state.vendor.anim) return;
      const nextDone = state.vendor.anim.agentsDone + 1;
      state.vendor.anim.agentsDone = nextDone;
      state.vendor.anim.progress = Math.min(100, Math.round(12 + (nextDone / totalSteps) * 88));
      state.vendor.anim.logsShown = Math.min(logs.length, Math.max(state.vendor.anim.logsShown, Math.ceil((nextDone / totalSteps) * logs.length)));
      if (nextDone >= totalSteps) {
        state.vendor.anim.progress = 100;
        state.vendor.anim.logsShown = logs.length;
        state.vendor.anim.complete = true;
        render();
        showToast(`Audit complete: ${batch.summary.clean_count} clean, ${batch.summary.flagged_count} flagged. Human approval required.`, 'info');
        later(() => {
          if (state.mode === 'vendor' && state.view === 'audit' && state.vendor.anim && state.vendor.anim.complete) {
            state.vendor.anim = null;
            navigate('approve');
          }
        }, 1500);
        return;
      }
      render();
      later(tick, 480);
    };
    later(tick, 420);
  }

  // -------------------------------------------------------------------------
  // Vendor Invoice Audit — Approval queue
  // -------------------------------------------------------------------------

  const FLAG_META = {
    duplicate: { label: 'Duplicate', icon: 'content_copy', chip: 'bg-error-container text-on-error-container', text: 'text-error', accent: 'text-error', soft: 'bg-error-container/40' },
    math_error: { label: 'Math error', icon: 'calculate', chip: 'bg-warning-container text-on-warning-container', text: 'text-warning', accent: 'text-warning', soft: 'bg-warning-container/40' },
    unverified: { label: 'Ledger unverified', icon: 'sync_problem', chip: 'bg-warning-container text-on-warning-container', text: 'text-warning', accent: 'text-warning', soft: 'bg-warning-container/40' },
    policy: { label: 'Policy review', icon: 'policy', chip: 'bg-policy-container text-on-policy-container', text: 'text-policy', accent: 'text-policy', soft: 'bg-policy-container/40' },
    repeat_offender: { label: 'Repeat offender', icon: 'history', chip: 'bg-repeat-container text-on-repeat-container', text: 'text-repeat', accent: 'text-repeat', soft: 'bg-repeat-container/40' },
    clean: { label: 'Clean', icon: 'check_circle', chip: 'bg-clean-container text-on-clean-container', text: 'text-clean', accent: 'text-clean', soft: 'bg-clean-container/40' },
  };

  function flagMeta(type) {
    return FLAG_META[type] || {
      label: type || 'Flagged', icon: 'flag', chip: 'bg-surface-container text-on-surface-variant',
      text: 'text-on-surface-variant', accent: 'text-warning', soft: 'bg-surface-container-low',
    };
  }

  function primaryFlag(result) {
    const flags = result.flags || [];
    for (const type of ['duplicate', 'math_error', 'unverified', 'policy', 'repeat_offender']) {
      const found = flags.find((f) => f.type === type);
      if (found) return found;
    }
    return flags[0] || null;
  }

  function resultBucket(result) {
    if (result.status === 'READY_FOR_APPROVAL') return 'clean';
    if (result.status === 'LEDGER_UNVERIFIED') return 'unverified';
    return 'flagged';
  }

  function resultMeta(result) {
    if (resultBucket(result) === 'clean') return FLAG_META.clean;
    const flag = primaryFlag(result);
    return flag ? flagMeta(flag.type) : flagMeta('flagged');
  }

  function formatDayMonth(value) {
    if (!value) return '';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return String(value);
    return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  }

  function vendorActions() {
    const b = state.vendor.batch;
    if (!b) return [];
    if (Array.isArray(b.actions)) return b.actions;
    if (Array.isArray(b.proposed_actions)) return b.proposed_actions;
    return [];
  }

  function vendorLogs() {
    const b = state.vendor.batch;
    return b && Array.isArray(b.audit_log) ? b.audit_log : [];
  }

  function initVendorDecisions() {
    const actions = vendorActions();
    const keys = new Set(actions.map((a) => a.action_key));
    Object.keys(state.vendor.decisions).forEach((key) => {
      if (!keys.has(key)) delete state.vendor.decisions[key];
    });
    actions.forEach((action) => {
      if (!(action.action_key in state.vendor.decisions)) {
        state.vendor.decisions[action.action_key] = action.status === 'REJECTED' ? 'rejected' : 'approved';
      }
    });
  }

  function ensureProductionDecisions() {
    const actions = productionActions();
    const keys = new Set(actions.map((a) => a.action_key));
    Object.keys(state.production.decisions).forEach((key) => {
      if (!keys.has(key)) delete state.production.decisions[key];
    });
    actions.forEach((action) => {
      if (!(action.action_key in state.production.decisions)) {
        state.production.decisions[action.action_key] = action.status === 'REJECTED' ? 'rejected' : 'approved';
      }
    });
  }

  function initDecisionsForMode() {
    if (state.mode === 'vendor') initVendorDecisions();
    else ensureProductionDecisions();
  }

  function initVendorExpanded() {
    const batch = state.vendor.batch;
    if (!batch) return;
    if (state.vendor.expandedInitFor === batch.batch_id) return;
    const expanded = new Set();
    (batch.results || []).forEach((result) => {
      const flags = result.flags || [];
      if (flags.some((f) => f.type === 'duplicate' || f.type === 'math_error')) {
        expanded.add(result.invoice_id);
      }
    });
    state.vendor.expanded = expanded;
    state.vendor.expandedInitFor = batch.batch_id;
  }

  function groupSummary(group, actions, summary) {
    const count = actions.length;
    const total = actions.reduce((sum, a) => sum + num(a.amount), 0);
    const ids = actions.map((a) => a.invoice_id).filter(Boolean);
    const idList = ids.length <= 3 ? ids.join(', ') : `${ids.slice(0, 3).join(', ')} +${ids.length - 3} more`;
    if (group === 'release') {
      return {
        title: `Release ${count} ${plural(count, 'payment')} (${inr(total)})`,
        right: null, icon: 'payments', color: 'text-clean',
      };
    }
    if (group === 'freeze') {
      return {
        title: `Freeze ${count} ${plural(count, 'duplicate')}`,
        right: inr(total), icon: 'ac_unit', color: 'text-error',
      };
    }
    if (group === 'correct') {
      const over = summary ? num(summary.math_overcharge) : 0;
      return {
        title: `Send correction request to ${count} ${plural(count, 'vendor')}`,
        right: over > 0 ? `${inr(over)} overcharge` : null, icon: 'mail', color: 'text-warning',
      };
    }
    if (group === 'policy') {
      return {
        title: `Hold ${count} ${plural(count, 'bill')} for manual sign-off`,
        right: inr(total), icon: 'policy', color: 'text-policy',
      };
    }
    if (group === 'flag') {
      return {
        title: `Flag ${count} ${plural(count, 'vendor')} in memory`,
        right: null, icon: 'history', color: 'text-repeat',
      };
    }
    if (group === 'hold_unverified' || group === 'manual_review') {
      return {
        title: group === 'hold_unverified'
          ? `Hold ${count} unverified ${plural(count, 'bill')}`
          : `Manual review for ${count} ${plural(count, 'bill')}`,
        right: ids.length && group === 'hold_unverified' ? idList : inr(total),
        icon: group === 'hold_unverified' ? 'sync_problem' : 'fact_check',
        color: group === 'hold_unverified' ? 'text-warning' : 'text-primary',
      };
    }
    return {
      title: `${actions[0].label || 'Proposed action'}${count > 1 ? ` (${count})` : ''}`,
      right: inr(total), icon: actions[0].icon || 'pending_actions', color: 'text-primary',
    };
  }

  function groupActionKeys(group, actions) {
    return actions.filter((a) => (a.group || 'other') === group).map((a) => a.action_key);
  }

  function groupedVendorActions(actions) {
    const groups = {};
    actions.forEach((a) => {
      const group = a.group || 'other';
      if (!groups[group]) groups[group] = [];
      groups[group].push(a);
    });
    const order = ['release', 'freeze', 'correct', 'policy', 'flag', 'hold_unverified', 'manual_review'];
    const keys = Object.keys(groups).sort((a, b) => {
      const ia = order.indexOf(a);
      const ib = order.indexOf(b);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });
    return keys.map((group) => ({ group, actions: groups[group] }));
  }

  function vendorApprovalView() {
    const batch = state.vendor.batch;
    if (!batch) return '';
    initVendorDecisions();
    initVendorExpanded();
    const results = batch.results || [];
    const summary = batch.summary || {};
    const batchStatus = batch.status || 'AWAITING_APPROVAL';
    const decided = batchStatus !== 'AWAITING_APPROVAL';
    const filter = state.vendor.filter || 'all';
    const counts = {
      all: results.length,
      flagged: summary.flagged_count !== undefined ? summary.flagged_count : results.filter((r) => resultBucket(r) === 'flagged').length,
      clean: summary.clean_count !== undefined ? summary.clean_count : results.filter((r) => resultBucket(r) === 'clean').length,
      unverified: summary.unverified_count !== undefined ? summary.unverified_count : results.filter((r) => resultBucket(r) === 'unverified').length,
    };
    const visible = filter === 'all' ? results : results.filter((r) => resultBucket(r) === filter);
    const actions = vendorActions();
    const groups = groupedVendorActions(actions);
    const proposedLeft = actions.filter((a) => a.status === 'PROPOSED').length;

    const banner = decided
      ? `<div role="status" class="bg-surface-card rounded-lg border border-outline-variant px-5 py-3.5 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-wrap items-center justify-between gap-3">
          <div class="flex items-center gap-3">
            <span class="inline-flex items-center justify-center w-8 h-8 rounded-full bg-clean-container text-on-clean-container shrink-0">
              <span class="material-symbols-outlined text-[18px]" aria-hidden="true">verified_user</span>
            </span>
            <p class="font-title text-title-md text-on-surface">Batch decided: ${esc(batchStatus)}.</p>
          </div>
          <span class="font-body text-body-sm text-on-surface-variant">Human decisions are recorded in the audit log. Nothing further executes automatically.</span>
        </div>`
      : `<div role="status" class="bg-surface-card rounded-lg border border-outline-variant px-5 py-3.5 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-wrap items-center justify-between gap-3">
          <div class="flex items-center gap-3">
            <span class="inline-flex items-center justify-center w-8 h-8 rounded-full bg-policy-container text-on-policy-container shrink-0">
              <span class="material-symbols-outlined text-[18px]" aria-hidden="true">pause_circle</span>
            </span>
            <p class="font-title text-title-md text-on-surface">Agent paused: waiting for your approval.</p>
          </div>
          <span class="font-body text-body-sm text-on-surface-variant">Review flagged evidence on the left, then approve or reject proposed actions on the right.</span>
        </div>`;

    const summaryCards = `
      <section class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 items-stretch" aria-label="Audit summary">
        <article class="h-full bg-surface-card rounded-lg border border-outline-variant p-5 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex items-start justify-between gap-3">
          <div class="flex flex-col gap-1">
            <span class="font-label text-label-md text-on-surface-variant">Ready to pay</span>
            <p class="font-title text-title-lg text-on-surface tabular-nums">${num(summary.clean_count)} Clean · ${inr(summary.clean_total)}</p>
          </div>
          <span class="inline-flex items-center justify-center w-9 h-9 rounded-full bg-clean-container text-on-clean-container shrink-0">
            <span class="material-symbols-outlined text-[20px]" aria-hidden="true">check_circle</span>
          </span>
        </article>
        <article class="h-full bg-surface-card rounded-lg border border-outline-variant p-5 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex items-start justify-between gap-3">
          <div class="flex flex-col gap-1">
            <span class="font-label text-label-md text-on-surface-variant">Already settled</span>
            <p class="font-title text-title-lg text-on-surface tabular-nums">${num(summary.duplicate_count)} Duplicate · ${inr(summary.duplicate_total)}</p>
          </div>
          <span class="inline-flex items-center justify-center w-9 h-9 rounded-full bg-error-container text-on-error-container shrink-0">
            <span class="material-symbols-outlined text-[20px]" aria-hidden="true">content_copy</span>
          </span>
        </article>
        <article class="h-full bg-surface-card rounded-lg border border-outline-variant p-5 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex items-start justify-between gap-3">
          <div class="flex flex-col gap-1">
            <span class="font-label text-label-md text-on-surface-variant">Sandbox mismatch</span>
            <p class="font-title text-title-lg text-on-surface tabular-nums">${num(summary.math_error_count)} Math error · ${inr(summary.math_overcharge)} overcharge</p>
          </div>
          <span class="inline-flex items-center justify-center w-9 h-9 rounded-full bg-warning-container text-on-warning-container shrink-0">
            <span class="material-symbols-outlined text-[20px]" aria-hidden="true">calculate</span>
          </span>
        </article>
        <article class="h-full bg-surface-card rounded-lg border border-outline-variant p-5 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex items-start justify-between gap-3">
          <div class="flex flex-col gap-1">
            <span class="font-label text-label-md text-on-surface-variant">Threshold check</span>
            <p class="font-title text-title-lg text-on-surface tabular-nums">${num(summary.policy_review_count)} Policy review · over ₹10,000</p>
          </div>
          <span class="inline-flex items-center justify-center w-9 h-9 rounded-full bg-policy-container text-on-policy-container shrink-0">
            <span class="material-symbols-outlined text-[20px]" aria-hidden="true">policy</span>
          </span>
        </article>
      </section>`;

    const chip = (key, label, icon, iconCls) => {
      const active = filter === key;
      const cls = active
        ? 'inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-primary text-on-primary font-label text-label-md cursor-pointer'
        : 'inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-surface-card text-on-surface border border-outline-variant hover:bg-surface-container-low font-label text-label-md cursor-pointer';
      return `<button data-filter="${key}" aria-pressed="${active}" type="button" class="${cls}">
        <span class="material-symbols-outlined text-[15px] ${active ? '' : iconCls}" aria-hidden="true">${icon}</span>
        ${label} (${counts[key]})
      </button>`;
    };
    const filterBar = `<div class="flex flex-wrap items-center justify-between gap-3">
      <div class="flex flex-wrap items-center gap-2" role="group" aria-label="Filter invoices by status">
        ${chip('all', 'All', 'filter_list', 'text-on-surface-variant')}
        ${chip('flagged', 'Flagged', 'flag', 'text-error')}
        ${chip('clean', 'Clean', 'check_circle', 'text-clean')}
        ${chip('unverified', 'Unverified', 'sync_problem', 'text-warning')}
      </div>
      <span class="font-body text-body-sm text-on-surface-variant">Click any row to inspect evidence</span>
    </div>`;

    const rowsHtml = visible.map((result) => {
      const idx = results.indexOf(result);
      const bucket = resultBucket(result);
      const meta = resultMeta(result);
      const flag = primaryFlag(result);
      const expanded = state.vendor.expanded.has(result.invoice_id);
      const evId = `ev-row-${idx}`;
      const repeat = result.vendor_memory && result.vendor_memory.repeat_offender;
      const flagDetail = result.math && num(result.math.overcharge) > 0
        ? `${inr(result.math.overcharge)} overcharge`
        : (bucket === 'clean' ? 'All checks passed' : bucket === 'unverified' ? 'Ledger lookup unavailable' : bucket === 'flagged' && flag && flag.type === 'duplicate' ? `Paid on ${formatDayMonth(result.ledger && result.ledger.paid_date)}` : (flag && (flag.detail || flag.evidence)) || 'Requires review');
      const reason = resultBucket(result) === 'clean'
        ? 'All checks passed'
        : resultBucket(result) === 'unverified'
          ? 'Ledger lookup unavailable'
          : resultBucket(result) === 'flagged' && flag && flag.type === 'duplicate'
            ? `Paid on ${formatDayMonth(result.ledger && result.ledger.paid_date)}`
            : resultBucket(result) === 'flagged' && flag && flag.type === 'math_error' && result.math && num(result.math.overcharge) > 0
              ? `${inr(result.math.overcharge)} overcharge`
              : (flag && (flag.detail || flag.label)) || 'Requires review';
      const actionLabel = (result.proposed_action && result.proposed_action.label) || (bucket === 'clean' ? 'Release payment' : meta.label);
      const actionCls = bucket === 'clean' ? 'text-clean' : (bucket === 'unverified' ? 'text-warning' : meta.text);
      const flags = result.flags || [];
      let evidenceLines;
      if (flags.length) {
        evidenceLines = flags.map((f) => {
          const fm = flagMeta(f.type);
          return `<div class="flex items-start gap-2">
            <span class="material-symbols-outlined text-[16px] ${fm.accent} mt-0.5 shrink-0" aria-hidden="true">${fm.icon}</span>
            <span class="font-mono text-mono-sm text-on-surface-variant">${esc(f.evidence || f.detail || f.label)}</span>
          </div>`;
        }).join('');
      } else {
        evidenceLines = `<div class="flex items-start gap-2">
          <span class="material-symbols-outlined text-[16px] text-clean mt-0.5 shrink-0" aria-hidden="true">verified</span>
          <span class="font-mono text-mono-sm text-on-surface-variant">${esc(result.evidence || result.reasons || 'All checks passed')}</span>
        </div>`;
      }
      return `<tr data-invoice-row data-expand-id="${attr(result.invoice_id)}" data-target="${evId}" data-status="${bucket}" class="invoice-row hover:bg-surface-container-low/60 cursor-pointer transition-colors duration-state-change">
          <td class="px-4 py-3.5 font-mono text-mono-md text-on-surface whitespace-nowrap">
            <span class="inline-flex items-center gap-1.5">
              <span class="material-symbols-outlined text-[16px] text-on-surface-variant expand-icon" aria-hidden="true">${expanded ? 'expand_more' : 'chevron_right'}</span>
              ${esc(result.invoice_id)}
            </span>
          </td>
          <td class="px-4 py-3.5">
            <div class="flex flex-wrap items-center gap-2">
              <span class="font-body text-body-md text-on-surface">${esc(result.vendor || result.vendor_name)}</span>
              ${repeat ? `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-repeat-container text-on-repeat-container whitespace-nowrap">
                <span class="material-symbols-outlined text-[13px]" aria-hidden="true">history</span>
                <span class="font-label text-label-md">Repeat offender</span>
              </span>` : ''}
            </div>
          </td>
          <td class="px-4 py-3.5 text-right font-body text-body-md tabular-nums text-on-surface whitespace-nowrap">${inr(result.claimed_total)}</td>
          <td class="px-4 py-3.5 whitespace-nowrap">
            <span class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full ${meta.chip}">
              <span class="material-symbols-outlined text-[14px]" aria-hidden="true">${meta.icon}</span>
              <span class="font-label text-label-md">${esc(meta.label)}</span>
            </span>
          </td>
          <td class="px-4 py-3.5 font-body text-body-sm text-on-surface-variant">${esc(reason)}</td>
          <td class="px-4 py-3.5 font-label text-label-md ${actionCls} whitespace-nowrap">${esc(actionLabel)}</td>
        </tr>
        <tr id="${evId}" ${expanded ? '' : 'hidden'} data-status="${bucket}" class="evidence-row bg-surface-container-low">
          <td colspan="6" class="px-5 py-3.5">
            <div class="flex items-start justify-between gap-4">
              <div class="flex items-start gap-2.5 min-w-0">
                <span class="material-symbols-outlined text-[18px] ${meta.accent} mt-0.5 shrink-0" aria-hidden="true">${bucket === 'clean' ? 'fact_check' : meta.icon}</span>
                <div class="flex flex-col gap-1 min-w-0">
                  <span class="font-label text-label-md text-on-surface">EVIDENCE</span>
                  ${evidenceLines}
                </div>
              </div>
              <button type="button" data-ask-why="${attr(result.invoice_id)}" class="shrink-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-surface-card border border-outline-variant text-primary hover:bg-surface-container-low font-label text-label-md cursor-pointer">
                <span class="material-symbols-outlined text-[14px]" aria-hidden="true">forum</span>
                Ask why
              </button>
            </div>
          </td>
        </tr>`;
    }).join('');

    const emptyFilter = `<div class="p-10 text-center flex flex-col items-center gap-2">
      <span class="material-symbols-outlined text-[32px] text-on-surface-variant" aria-hidden="true">inbox</span>
      <p class="font-title text-title-md text-on-surface">${filter === 'unverified' ? 'No unverified invoices remaining' : 'No invoices match this filter'}</p>
      <p class="font-body text-body-sm text-on-surface-variant">${filter === 'unverified' ? `All ledger queries have resolved or been isolated. Switch filter to inspect all ${results.length} bills.` : `Switch the filter to inspect all ${results.length} bills.`}</p>
    </div>`;

    const tableCard = `<div class="bg-surface-card rounded-lg border border-outline-variant shadow-[0_2px_10px_rgba(31,47,87,0.05)] overflow-x-auto">
      <table class="w-full text-left border-collapse">
        <thead class="bg-surface-container-low border-b border-outline-variant">
          <tr>
            <th scope="col" class="px-4 py-3 text-on-surface-variant font-label text-label-md">Invoice #</th>
            <th scope="col" class="px-4 py-3 text-on-surface-variant font-label text-label-md">Vendor</th>
            <th scope="col" class="px-4 py-3 text-right text-on-surface-variant font-label text-label-md">Amount</th>
            <th scope="col" class="px-4 py-3 text-on-surface-variant font-label text-label-md">Status</th>
            <th scope="col" class="px-4 py-3 text-on-surface-variant font-label text-label-md">Reason</th>
            <th scope="col" class="px-4 py-3 text-on-surface-variant font-label text-label-md">Proposed action</th>
          </tr>
        </thead>
        <tbody id="invoice-tbody" class="divide-y divide-outline-variant">${rowsHtml}</tbody>
      </table>
      ${visible.length === 0 ? emptyFilter : ''}
    </div>`;

    const actionCards = groups.length ? groups.map(({ group, actions: groupActions }) => {
      const meta = groupSummary(group, groupActions, summary);
      const proposedInGroup = groupActions.filter((a) => a.status === 'PROPOSED');
      const isDecided = decided || proposedInGroup.length === 0;
      const groupDecisions = proposedInGroup.map((a) => state.vendor.decisions[a.action_key] || 'approved');
      const allApproved = groupDecisions.length > 0 && groupDecisions.every((d) => d === 'approved');
      const allRejected = groupDecisions.length > 0 && groupDecisions.every((d) => d === 'rejected');
      let footer = '';
      if (isDecided) {
        const statuses = groupActions.map((a) => a.status);
        let chipCls = 'bg-clean-container text-on-clean-container';
        let chipIcon = 'check_circle';
        let chipLabel = 'Executed';
        if (statuses.includes('REJECTED') && !statuses.includes('EXECUTED')) {
          chipCls = 'bg-error-container text-on-error-container';
          chipIcon = 'close';
          chipLabel = 'Rejected';
        } else if (statuses.includes('BLOCKED')) {
          chipCls = 'bg-warning-container text-on-warning-container';
          chipIcon = 'block';
          chipLabel = 'Blocked by guard';
        } else if (statuses.includes('PROPOSED')) {
          chipCls = 'bg-surface-container text-on-surface-variant';
          chipIcon = 'pending_actions';
          chipLabel = 'Pending';
        } else if (statuses.includes('REJECTED')) {
          chipLabel = 'Partially rejected';
        }
        footer = `<footer class="flex items-center justify-between gap-2">
          <span class="font-body text-body-sm text-on-surface-variant">${groupActions.length} ${plural(groupActions.length, 'action')}</span>
          <span class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full ${chipCls} font-label text-label-md">
            <span class="material-symbols-outlined text-[13px]" aria-hidden="true">${chipIcon}</span>${chipLabel}
          </span>
        </footer>`;
      } else {
        const approveCls = allApproved
          ? 'bg-clean-container text-on-clean-container'
          : 'bg-surface-card text-on-surface-variant border border-outline-variant hover:bg-surface-container-low';
        const rejectCls = allRejected
          ? 'bg-error-container text-on-error-container'
          : 'bg-surface-card text-on-surface-variant border border-outline-variant hover:bg-surface-container-low';
        footer = `<footer class="flex items-center gap-2">
          <button type="button" data-vendor-group-toggle data-group="${attr(group)}" data-decision="approved" aria-pressed="${allApproved}" class="flex-1 inline-flex items-center justify-center gap-1 px-3 py-1.5 rounded font-label text-label-md cursor-pointer ${approveCls}">
            <span class="material-symbols-outlined text-[15px]" aria-hidden="true">check</span>
            <span>Approve</span>
          </button>
          <button type="button" data-vendor-group-toggle data-group="${attr(group)}" data-decision="rejected" aria-pressed="${allRejected}" class="flex-1 inline-flex items-center justify-center gap-1 px-3 py-1.5 rounded font-label text-label-md cursor-pointer ${rejectCls}">
            <span class="material-symbols-outlined text-[15px]" aria-hidden="true">close</span>
            <span>Reject</span>
          </button>
        </footer>`;
      }
      return `<article class="rounded-md border border-outline-variant bg-surface-container-low/40 p-3.5 flex flex-col gap-2.5">
        <header class="flex items-start justify-between gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <span class="material-symbols-outlined text-[18px] ${meta.color} shrink-0" aria-hidden="true">${meta.icon}</span>
            <h3 class="font-title text-title-sm text-on-surface">${esc(meta.title)}</h3>
          </div>
          ${meta.right ? `<span class="font-mono text-mono-sm text-on-surface-variant tabular-nums whitespace-nowrap">${esc(meta.right)}</span>` : ''}
        </header>
        ${footer}
      </article>`;
    }).join('') : `<p class="font-body text-body-sm text-on-surface-variant">No proposed actions recorded for this batch.</p>`;

    const panelFooter = decided
      ? `<button type="button" data-nav="report" class="mt-2 w-full inline-flex items-center justify-center gap-2 px-5 py-3 rounded bg-crimson text-on-crimson hover:bg-crimson-hover font-label text-label-lg transition-colors duration-state-change shadow-sm cursor-pointer">
          <span class="material-symbols-outlined text-[18px]" aria-hidden="true">summarize</span>
          View CFO report
        </button>`
      : `<button type="button" data-vendor-open-confirm class="mt-2 w-full inline-flex items-center justify-center gap-2 px-5 py-3 rounded bg-crimson text-on-crimson hover:bg-crimson-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary transition-colors duration-state-change shadow-sm cursor-pointer">
          <span class="material-symbols-outlined text-[18px]" aria-hidden="true">verified_user</span>
          <span class="font-label text-label-lg">Approve selected actions</span>
        </button>`;

    return `${banner}
      ${summaryCards}
      <div class="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <section class="lg:col-span-8 flex flex-col gap-4">
          ${filterBar}
          ${tableCard}
        </section>
        <aside class="lg:col-span-4 lg:sticky lg:top-24 lg:max-h-[calc(100vh-7rem)] lg:overflow-y-auto bg-surface-card rounded-lg border border-outline-variant p-6 shadow-[0_12px_32px_rgba(31,47,87,0.08)] flex flex-col gap-4">
          <div class="flex items-center justify-between border-b border-outline-variant pb-3.5">
            <h2 class="font-headline text-headline-sm text-on-surface">Proposed actions</h2>
            <span class="font-label text-label-md text-on-surface-variant tabular-nums">${groups.length} grouped</span>
          </div>
          <div class="flex flex-col gap-3">${actionCards}</div>
          ${!decided ? `<p class="font-body text-body-sm text-on-surface-variant flex items-center gap-1.5"><span class="material-symbols-outlined text-[16px] text-primary" aria-hidden="true">lock</span>${proposedLeft} proposed action${proposedLeft === 1 ? '' : 's'} require${proposedLeft === 1 ? 's' : ''} human approval.</p>` : ''}
          ${panelFooter}
        </aside>
      </div>
      <dialog id="vendor-confirm-dialog" role="alertdialog" aria-labelledby="vendor-confirm-title" class="bg-surface-card rounded-lg border border-outline-variant p-6 w-[calc(100%-2rem)] max-w-lg shadow-[0_12px_32px_rgba(31,47,87,0.14)]">
        <header class="flex items-start justify-between gap-4 mb-4">
          <div class="flex items-center gap-3">
            <span class="inline-flex items-center justify-center w-10 h-10 rounded-full bg-crimson-container text-on-crimson-container shrink-0">
              <span class="material-symbols-outlined text-[20px]" aria-hidden="true">verified_user</span>
            </span>
            <h2 id="vendor-confirm-title" class="font-headline text-headline-sm text-on-surface">Confirm irreversible batch actions</h2>
          </div>
          <button data-close-vendor-dialog type="button" aria-label="Close dialog" class="inline-flex items-center justify-center w-8 h-8 rounded text-on-surface-variant hover:bg-surface-container-low cursor-pointer">
            <span class="material-symbols-outlined text-[18px]" aria-hidden="true">close</span>
          </button>
        </header>
        <div id="vendor-confirm-body" class="mb-6 flex flex-col gap-3"></div>
        <footer class="flex flex-wrap items-center justify-end gap-3">
          <button data-close-vendor-dialog type="button" class="px-4 py-2 rounded bg-surface-card text-primary border border-outline-variant hover:bg-surface-container-low cursor-pointer">
            <span class="font-label text-label-lg">Cancel</span>
          </button>
          <button data-vendor-confirm type="button" class="px-5 py-2 rounded bg-crimson text-on-crimson hover:bg-crimson-hover cursor-pointer inline-flex items-center gap-1.5">
            <span class="material-symbols-outlined text-[18px]" aria-hidden="true">lock_open</span>
            <span class="font-label text-label-lg">Confirm &amp; execute</span>
          </button>
        </footer>
      </dialog>`;
  }

  function vendorConfirmLines() {
    const batch = state.vendor.batch || {};
    const actions = vendorActions().filter((a) => a.status === 'PROPOSED');
    const approved = actions.filter((a) => state.vendor.decisions[a.action_key] !== 'rejected');
    const rejected = actions.filter((a) => state.vendor.decisions[a.action_key] === 'rejected');
    const groups = groupedVendorActions(approved);
    const lines = groups.map(({ group, actions: groupActions }) => {
      const total = groupActions.reduce((sum, a) => sum + num(a.amount), 0);
      const count = groupActions.length;
      const ids = groupActions.map((a) => a.invoice_id);
      const vendors = Array.from(new Set(groupActions.map((a) => a.vendor).filter(Boolean)));
      const meta = groupSummary(group, groupActions, batch.summary);
      let text;
      if (group === 'release') text = `Release ${count} verified ${plural(count, 'payment')} totaling ${inr(total)}`;
      else if (group === 'freeze') text = `Freeze ${count} duplicate ${plural(count, 'invoice')} (${ids.join(', ')} · ${inr(total)})`;
      else if (group === 'correct') text = `Send GST correction request to ${vendors.join(', ') || `${count} ${plural(count, 'vendor')}`}`;
      else if (group === 'policy') text = `Hold ${count} ${plural(count, 'bill')} for manual sign-off (${ids.join(', ')} · ${inr(total)})`;
      else if (group === 'flag') text = `Flag ${vendors.join(', ') || `${count} ${plural(count, 'vendor')}`} in vendor memory (risk reviewed)`;
      else if (group === 'hold_unverified') text = `Hold ${ids.join(', ')} as LEDGER_UNVERIFIED — no payment proposed`;
      else text = `${meta.title}${total ? ` (${inr(total)})` : ''}`;
      return `<li class="flex items-center gap-2.5 text-on-surface">
        <span class="material-symbols-outlined text-[17px] ${meta.color} shrink-0" aria-hidden="true">${meta.icon}</span>
        <span class="font-body text-body-sm tabular-nums">${esc(text)}</span>
      </li>`;
    }).join('');
    const rejectedGroups = groupedVendorActions(rejected);
    const rejectedHtml = rejectedGroups.length
      ? `<div class="flex items-start gap-2 rounded-md bg-warning-container border border-warning/30 px-3.5 py-2.5 text-on-warning-container">
          <span class="material-symbols-outlined text-[17px] shrink-0 mt-0.5" aria-hidden="true">block</span>
          <p class="font-body text-body-sm">Rejected (will not execute): ${esc(rejectedGroups.map(({ group, actions: ga }) => groupSummary(group, ga, batch.summary).title).join(' · '))}</p>
        </div>`
      : '';
    return { lines, rejectedHtml, approvedCount: groups.length, rejectedCount: rejectedGroups.length };
  }

  function openVendorConfirmDialog() {
    const dialog = document.getElementById('vendor-confirm-dialog');
    const body = document.getElementById('vendor-confirm-body');
    if (!dialog || !body) return;
    const { lines, rejectedHtml, approvedCount, rejectedCount } = vendorConfirmLines();
    const intro = approvedCount
      ? 'This action is irreversible. Executing will immediately dispatch bank payout instructions and update your permanent vendor audit memory:'
      : 'No action groups are selected for approval. Confirming will reject every proposed action and close the batch without executing any payout, freeze, email or memory update:';
    body.innerHTML = `<p class="font-body text-body-md text-on-surface-variant">${esc(intro)}</p>
      ${lines ? `<ul class="bg-surface-container-low rounded-md p-4 flex flex-col gap-2.5 border border-outline-variant">${lines}</ul>` : ''}
      ${rejectedHtml}`;
    dialog.onclick = (event) => {
      if (event.target === dialog) dialog.close();
    };
    if (typeof dialog.showModal === 'function') {
      if (dialog.open) dialog.close();
      dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }
  }

  async function executeVendorApproval() {
    if (state.vendor.approving) return;
    const dialog = document.getElementById('vendor-confirm-dialog');
    const btn = dialog ? dialog.querySelector('[data-vendor-confirm]') : null;
    const actions = vendorActions().filter((a) => a.status === 'PROPOSED');
    const approvedKeys = [];
    const rejectedKeys = [];
    actions.forEach((a) => {
      if ((state.vendor.decisions[a.action_key] || 'approved') === 'rejected') rejectedKeys.push(a.action_key);
      else approvedKeys.push(a.action_key);
    });
    if (!actions.length) {
      showToast('No proposed actions remain to decide.', 'warning');
      return;
    }
    state.vendor.approving = true;
    if (btn) {
      btn.disabled = true;
      btn.classList.add('opacity-70', 'cursor-not-allowed');
      btn.innerHTML = `<span class="material-symbols-outlined text-[18px] animate-spin" aria-hidden="true">progress_activity</span><span class="font-label text-label-lg">Executing…</span>`;
    }
    try {
      const batchId = state.vendor.batchId || (state.vendor.batch && state.vendor.batch.batch_id);
      const res = await api(`/api/batches/${encodeURIComponent(batchId)}/approve`, {
        method: 'POST',
        body: { approved_keys: approvedKeys, rejected_keys: rejectedKeys },
      });
      if (dialog && dialog.open) dialog.close();
      state.vendor.approving = false;
      showToast(
        `Human decision recorded: ${(res.executed_keys || []).length} executed, ${(res.rejected_keys || []).length} rejected.`,
        'success'
      );
      await refreshVendorBatch(true);
      navigate('report');
    } catch (err) {
      state.vendor.approving = false;
      if (btn) {
        btn.disabled = false;
        btn.classList.remove('opacity-70', 'cursor-not-allowed');
        btn.innerHTML = `<span class="material-symbols-outlined text-[18px]" aria-hidden="true">lock_open</span><span class="font-label text-label-lg">Confirm &amp; execute</span>`;
      }
      showToast(`Approval failed: ${err.message}`, 'error');
      if (err.status === 400) {
        await refreshVendorBatch(true);
        render();
      }
    }
  }

  async function refreshVendorBatch(silent) {
    const id = state.vendor.batchId || (state.vendor.batch && state.vendor.batch.batch_id);
    if (!id) return;
    try {
      const previous = state.vendor.batch || {};
      const data = await api(`/api/batches/${encodeURIComponent(id)}`);
      if (state.vendor.brief) data.brief = state.vendor.brief;
      else if (previous.brief) data.brief = previous.brief;
      if ((!data.summary || data.summary.clean_count === undefined) && previous.summary) {
        data.summary = previous.summary;
      }
      if (!data.elapsed_ms && previous.elapsed_ms) data.elapsed_ms = previous.elapsed_ms;
      state.vendor.batch = data;
      state.vendor.batchId = data.batch_id || id;
      initVendorDecisions();
      if (!silent && (state.view === 'approve' || state.view === 'report') && state.mode === 'vendor') {
        render();
      }
    } catch (err) {
      // Keep the local snapshot if refresh fails (e.g. offline).
    }
  }

  function updateVendorGroupDecision(group, decision) {
    const actions = vendorActions();
    groupActionKeys(group, actions).forEach((key) => {
      state.vendor.decisions[key] = decision;
    });
    render();
  }

  // -------------------------------------------------------------------------
  // Vendor Invoice Audit — CFO report
  // -------------------------------------------------------------------------

  function joinList(items) {
    if (!items.length) return '';
    if (items.length === 1) return items[0];
    if (items.length === 2) return `${items[0]} and ${items[1]}`;
    return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
  }

  function vendorActionStatus(batch, group, invoiceId) {
    const actions = (batch.actions || batch.proposed_actions || []);
    return actions.filter((a) => (a.group || '') === group && (!invoiceId || a.invoice_id === invoiceId));
  }

  function vendorReportView() {
    const batch = state.vendor.batch;
    if (!batch) {
      return `<div class="bg-surface-card rounded-lg border border-outline-variant p-10 text-center flex flex-col items-center gap-3">
        <span class="material-symbols-outlined text-[36px] text-on-surface-variant" aria-hidden="true">summarize</span>
        <h1 class="font-headline text-headline-md text-on-surface">No report yet</h1>
        <p class="font-body text-body-md text-on-surface-variant">Run a vendor invoice audit to generate the CFO report.</p>
        <button type="button" data-nav="upload" class="inline-flex items-center gap-2 px-5 py-2.5 rounded bg-crimson text-on-crimson hover:bg-crimson-hover font-label text-label-lg cursor-pointer"><span class="material-symbols-outlined text-[18px]" aria-hidden="true">upload_file</span>Upload a batch</button>
      </div>`;
    }
    const s = batch.summary || {};
    const results = batch.results || [];
    const status = batch.status || 'AWAITING_APPROVAL';
    const decided = status === 'REPORTED';
    const actions = vendorActions();
    const releaseActions = actions.filter((a) => a.group === 'release');
    const freezeActions = actions.filter((a) => a.group === 'freeze');
    const correctActions = actions.filter((a) => a.group === 'correct');
    const releaseExecuted = releaseActions.filter((a) => a.status === 'EXECUTED');
    const freezeExecuted = freezeActions.filter((a) => a.status === 'EXECUTED');
    const correctExecuted = correctActions.filter((a) => a.status === 'EXECUTED');
    const releasedCount = releaseExecuted.length;
    const releasedTotal = releaseExecuted.reduce((sum, a) => sum + num(a.amount), 0);
    const frozenCount = freezeExecuted.length;
    const frozenTotal = freezeExecuted.reduce((sum, a) => sum + num(a.amount), 0);
    const plannedCleanCount = num(s.clean_count);
    const plannedCleanTotal = num(s.clean_total);
    const displayedReleasedCount = decided ? releasedCount : plannedCleanCount;
    const displayedReleasedTotal = decided ? releasedTotal : plannedCleanTotal;
    const displayedFrozenCount = decided ? frozenCount : num(s.frozen_count);
    const displayedFrozenTotal = decided ? frozenTotal : num(s.frozen_total);
    const saved = decided
      ? (frozenCount ? num(s.duplicate_total) : 0) + (correctExecuted.length ? num(s.math_overcharge) : 0)
      : num(s.money_saved);
    const allCleanReleased = releaseActions.length > 0 && releaseActions.every((a) => a.status === 'EXECUTED');

    const headerTitle = decided ? `Audit complete in ${elapsedLabel(Math.max(num(batch.elapsed_ms), 1000))}` : 'Report ready for human sign-off';
    const signedDate = formatDateLong(batch.updated_at || batch.created_at || new Date().toISOString());
    const iconWrap = decided
      ? `<span class="inline-flex items-center justify-center w-11 h-11 rounded-full bg-clean-container text-on-clean-container shrink-0"><span class="material-symbols-outlined text-[24px]" aria-hidden="true">verified</span></span>`
      : `<span class="inline-flex items-center justify-center w-11 h-11 rounded-full bg-policy-container text-on-policy-container shrink-0"><span class="material-symbols-outlined text-[24px]" aria-hidden="true">pending_actions</span></span>`;

    const draftBanner = decided ? '' : `<div role="status" class="bg-policy-container/50 rounded-lg border border-policy/25 px-5 py-3.5 flex flex-wrap items-center justify-between gap-3">
      <div class="flex items-center gap-2.5 text-on-policy-container">
        <span class="material-symbols-outlined text-[18px]" aria-hidden="true">lock</span>
        <p class="font-title text-title-sm">Draft report — no payouts, freezes, emails or memory updates have run yet.</p>
      </div>
      <button type="button" data-nav="approve" class="inline-flex items-center gap-1.5 px-4 py-2 rounded bg-crimson text-on-crimson hover:bg-crimson-hover font-label text-label-md cursor-pointer"><span class="material-symbols-outlined text-[16px]" aria-hidden="true">fact_check</span>Review approval queue</button>
    </div>`;

    const cleanClause = decided
      ? (allCleanReleased
        ? `${plannedCleanCount} clean bills totaling ${inr(plannedCleanTotal)} were approved for payment`
        : `${plannedCleanCount} clean bills totaling ${inr(plannedCleanTotal)} were reviewed and human decisions were recorded`)
      : `${plannedCleanCount} clean bills totaling ${inr(plannedCleanTotal)} are queued for human approval`;
    const catchParts = [];
    if (num(s.duplicate_count) > 0) catchParts.push(`${num(s.duplicate_count)} already-settled duplicate ${plural(num(s.duplicate_count), 'bill')} (${inr(s.duplicate_total)})`);
    if (num(s.math_error_count) > 0) catchParts.push(`${num(s.math_error_count)} ${inr(s.math_overcharge)} GST calculation overcharge`);
    const holdParts = [];
    if (num(s.policy_review_count) > 0) holdParts.push(`holding ${num(s.policy_review_count)} ${inr(s.policy_review_total)} ${plural(num(s.policy_review_count), 'expense')} for policy sign-off`);
    if (num(s.unverified_count) > 0) holdParts.push(`${num(s.unverified_count)} ${plural(num(s.unverified_count), 'invoice')} marked LEDGER_UNVERIFIED with no payment proposed`);
    let summaryText = `Out of ${num(s.total_count)} vendor invoices submitted in Batch #${batch.batch_id} (total ${inr(s.total_amount)}), ${cleanClause}.`;
    if (catchParts.length) {
      summaryText += ` LedgerLens flagged ${inr(s.money_saved)} in erroneous payout exposure by catching ${joinList(catchParts)}`;
      summaryText += holdParts.length ? `, while ${joinList(holdParts)}.` : '.';
    } else if (holdParts.length) {
      summaryText += ` LedgerLens is ${joinList(holdParts)}.`;
    } else {
      summaryText += ' No duplicate, calculation, policy or ledger verification issues were caught.';
    }
    if (num(s.unverified_count) > 0 && catchParts.length && !holdParts.some((p) => p.includes('LEDGER_UNVERIFIED'))) {
      summaryText += ` ${num(s.unverified_count)} ${plural(num(s.unverified_count), 'invoice')} marked LEDGER_UNVERIFIED with no payment proposed.`;
    }

    const metricCards = `<section class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 items-stretch" aria-label="Batch financial summary">
      <article class="h-full bg-surface-card rounded-lg border border-outline-variant p-6 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col justify-between gap-3">
        <div class="flex items-center justify-between">
          <span class="font-label text-label-md text-on-surface-variant">Money saved</span>
          <span class="inline-flex items-center justify-center w-8 h-8 rounded-full bg-clean-container text-on-clean-container"><span class="material-symbols-outlined text-[18px]" aria-hidden="true">savings</span></span>
        </div>
        <p class="font-headline text-display-lg-mobile text-clean tabular-nums">${inr(saved)}</p>
        <span class="font-body text-body-sm text-on-surface-variant">${saved > 0 ? 'Duplicate + GST overcharge prevented' : 'No savings executed in this batch'}</span>
      </article>
      <article class="h-full bg-surface-card rounded-lg border border-outline-variant p-6 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col justify-between gap-3">
        <div class="flex items-center justify-between">
          <span class="font-label text-label-md text-on-surface-variant">${decided ? 'Payments released' : 'Ready to pay'}</span>
          <span class="inline-flex items-center justify-center w-8 h-8 rounded-full bg-primary-container text-on-primary-container"><span class="material-symbols-outlined text-[18px]" aria-hidden="true">payments</span></span>
        </div>
        <p class="font-headline text-display-lg-mobile text-on-surface tabular-nums">${displayedReleasedCount} · ${inr(displayedReleasedTotal)}</p>
        <span class="font-body text-body-sm text-on-surface-variant">${decided ? (releasedCount ? 'Recorded in bank_ledger after approval' : 'No payouts released by reviewer') : 'Queued for NEFT/IMPS settlement'}</span>
      </article>
      <article class="h-full bg-surface-card rounded-lg border border-outline-variant p-6 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col justify-between gap-3">
        <div class="flex items-center justify-between">
          <span class="font-label text-label-md text-on-surface-variant">Held</span>
          <span class="inline-flex items-center justify-center w-8 h-8 rounded-full bg-warning-container text-on-warning-container"><span class="material-symbols-outlined text-[18px]" aria-hidden="true">pause_circle</span></span>
        </div>
        <p class="font-headline text-display-lg-mobile text-on-surface tabular-nums">${num(s.held_count)} · ${inr(s.held_total)}</p>
        <span class="font-body text-body-sm text-on-surface-variant">Awaiting GST credit note &amp; PO review</span>
      </article>
      <article class="h-full bg-surface-card rounded-lg border border-outline-variant p-6 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col justify-between gap-3">
        <div class="flex items-center justify-between">
          <span class="font-label text-label-md text-on-surface-variant">Frozen</span>
          <span class="inline-flex items-center justify-center w-8 h-8 rounded-full bg-error-container text-on-error-container"><span class="material-symbols-outlined text-[18px]" aria-hidden="true">ac_unit</span></span>
        </div>
        <p class="font-headline text-display-lg-mobile ${displayedFrozenCount ? 'text-error' : 'text-on-surface'} tabular-nums">${displayedFrozenCount} · ${inr(displayedFrozenTotal)}</p>
        <span class="font-body text-body-sm text-on-surface-variant">Blocked duplicate payout</span>
      </article>
    </section>`;

    const flaggedResults = results
      .filter((r) => resultBucket(r) !== 'clean')
      .sort((a, b) => {
        const rank = { duplicate: 0, math_error: 1, unverified: 2, policy: 3, repeat_offender: 4 };
        const fa = primaryFlag(a);
        const fb = primaryFlag(b);
        return (rank[fa && fa.type] ?? 9) - (rank[fb && fb.type] ?? 9);
      });
    const issuesHtml = flaggedResults.length ? flaggedResults.slice(0, 6).map((r) => {
      const meta = resultMeta(r);
      const flag = primaryFlag(r);
      const type = flag ? flag.type : 'policy';
      const title = `${r.invoice_id} · ${r.vendor || r.vendor_name}`;
      let body;
      let right;
      if (type === 'duplicate') {
        const paidDate = r.ledger && r.ledger.paid_date ? ` on ${formatDateLong(r.ledger.paid_date)}` : '';
        const frozen = vendorActionStatus(batch, 'freeze', r.invoice_id).some((a) => a.status === 'EXECUTED');
        body = `Duplicate of settled bank ledger entry${paidDate}. ${frozen ? 'Payment frozen.' : decided ? 'Not frozen by reviewer.' : 'Queued for freeze approval.'}`;
        right = `${inr(r.ledger && r.ledger.amount_paid !== undefined ? r.ledger.amount_paid : r.claimed_total)} saved`;
      } else if (type === 'math_error') {
        const corrected = vendorActionStatus(batch, 'correct', r.invoice_id).some((a) => a.status === 'EXECUTED');
        body = `Python sandbox computed ${inr(r.expected_total)} vs. stated ${inr(r.claimed_total)}. ${corrected ? 'Correction request dispatched.' : decided ? 'Correction not dispatched by reviewer.' : 'Correction queued for approval.'}`;
        right = `${inr(r.math && r.math.overcharge !== undefined ? r.math.overcharge : 0)} saved`;
      } else if (type === 'unverified') {
        body = 'Ledger lookup failed after retry. Marked LEDGER_UNVERIFIED; no payment is proposed.';
        right = 'No payment proposed';
      } else {
        body = `Amount ${inr(r.claimed_total)} exceeds SME auto-release threshold (₹10,000) without PO#. Held for manual sign-off.`;
        right = `${inr(r.claimed_total)} held`;
      }
      return `<li class="flex flex-wrap items-start justify-between gap-4 p-4 rounded-md ${meta.soft} border border-outline-variant">
        <div class="flex items-start gap-3 min-w-0">
          <span class="material-symbols-outlined text-[20px] ${meta.accent} mt-0.5 shrink-0" aria-hidden="true">${meta.icon}</span>
          <div>
            <p class="font-title text-title-md text-on-surface">${esc(title)}</p>
            <p class="font-body text-body-sm text-on-surface-variant mt-0.5">${esc(body)}</p>
          </div>
        </div>
        <span class="font-title text-title-md ${meta.text} tabular-nums shrink-0">${esc(right)}</span>
      </li>`;
    }).join('') : `<li class="p-4 rounded-md bg-clean-container/60 border border-outline-variant flex items-center gap-3">
        <span class="material-symbols-outlined text-[20px] text-clean" aria-hidden="true">verified</span>
        <p class="font-body text-body-md text-on-surface">No issues caught — every invoice passed math, ledger, vendor memory and policy checks.</p>
      </li>`;

    const topVendor = flaggedResults
      .map((r) => ({
        vendor: r.vendor || r.vendor_name,
        past: r.vendor_memory && r.vendor_memory.past_flags !== undefined ? num(r.vendor_memory.past_flags) : 0,
      }))
      .sort((a, b) => b.past - a.past)[0];
    let memoryCard;
    if (topVendor && topVendor.past > 0) {
      const risk = topVendor.past >= 2 ? 'High' : 'Medium';
      const riskChip = risk === 'High'
        ? 'bg-error-container text-on-error-container'
        : 'bg-warning-container text-on-warning-container';
      memoryCard = `<article class="bg-surface-card rounded-lg border border-repeat/30 p-5 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col gap-3">
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-2">
            <span class="inline-flex items-center justify-center w-8 h-8 rounded-full bg-repeat-container text-on-repeat-container"><span class="material-symbols-outlined text-[18px]" aria-hidden="true">history</span></span>
            <h2 class="font-title text-title-md text-on-surface">Memory updated</h2>
          </div>
          <span class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full ${riskChip} font-label text-label-md">
            <span class="material-symbols-outlined text-[13px]" aria-hidden="true">${risk === 'High' ? 'warning' : 'info'}</span>
            ${risk} risk
          </span>
        </div>
        <p class="font-body text-body-md text-on-surface">Vendor ${esc(topVendor.vendor)} now has ${topVendor.past} ${plural(topVendor.past, 'flag')}, risk raised to ${risk}.</p>
        <button type="button" data-nav="memory" class="inline-flex items-center gap-1 font-label text-label-md text-primary hover:underline cursor-pointer w-fit">
          <span>Inspect vendor memory</span>
          <span class="material-symbols-outlined text-[16px]" aria-hidden="true">arrow_forward</span>
        </button>
      </article>`;
    } else {
      memoryCard = `<article class="bg-surface-card rounded-lg border border-outline-variant p-5 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col gap-3">
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-2">
            <span class="inline-flex items-center justify-center w-8 h-8 rounded-full bg-repeat-container text-on-repeat-container"><span class="material-symbols-outlined text-[18px]" aria-hidden="true">history</span></span>
            <h2 class="font-title text-title-md text-on-surface">Memory updated</h2>
          </div>
          <span class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-clean-container text-on-clean-container font-label text-label-md">
            <span class="material-symbols-outlined text-[13px]" aria-hidden="true">check_circle</span>
            Low risk
          </span>
        </div>
        <p class="font-body text-body-md text-on-surface">No repeat-offender flags matched the vendors in this batch.</p>
        <button type="button" data-nav="memory" class="inline-flex items-center gap-1 font-label text-label-md text-primary hover:underline cursor-pointer w-fit">
          <span>Inspect vendor memory</span>
          <span class="material-symbols-outlined text-[16px]" aria-hidden="true">arrow_forward</span>
        </button>
      </article>`;
    }

    const logs = vendorLogs();
    const fallbackLogs = (batch.activity_log || []).map((l) => ({ created_at: l.ts, message: l.message }));
    const trail = (logs.length ? logs : fallbackLogs).slice(-6);
    const trailHtml = trail.length ? trail.map((entry) => `<li class="flex items-start gap-2.5">
        <span class="font-mono text-mono-sm text-on-surface-variant tabular-nums shrink-0 mt-0.5">${esc(parseTime(entry.created_at || entry.ts))}</span>
        <p class="font-body text-body-sm text-on-surface">${esc(entry.message || '')}</p>
      </li>`).join('') : `<li class="font-body text-body-sm text-on-surface-variant">Audit trail will populate as agents run.</li>`;

    return `${draftBanner}
      <div class="flex flex-wrap items-center justify-between gap-4">
        <div class="flex items-center gap-3">
          ${iconWrap}
          <div>
            <h1 class="font-headline text-display-lg-mobile lg:text-display-lg text-on-surface tabular-nums">${esc(headerTitle)}</h1>
            <p class="font-body text-body-md text-on-surface-variant">Batch #${esc(batch.batch_id)} · ${decided ? 'Signed off' : 'Draft prepared'} on ${esc(signedDate)}</p>
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-3">
          <button type="button" data-download-vendor-csv class="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded bg-surface-card text-primary border border-outline-variant hover:bg-surface-container-low transition-colors duration-state-change cursor-pointer">
            <span class="material-symbols-outlined text-[18px]" aria-hidden="true">download</span>
            <span class="font-label text-label-lg">Download audit log (CSV)</span>
          </button>
          <button type="button" data-new-batch="vendor" class="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded bg-crimson text-on-crimson hover:bg-crimson-hover transition-colors duration-state-change shadow-sm cursor-pointer">
            <span class="material-symbols-outlined text-[18px]" aria-hidden="true">add_circle</span>
            <span class="font-label text-label-lg">Run next batch</span>
          </button>
        </div>
      </div>

      ${metricCards}

      <div class="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <section class="lg:col-span-8 flex flex-col gap-6">
          <article class="bg-surface-card rounded-lg border border-outline-variant p-6 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col gap-3">
            <h2 class="font-headline text-headline-sm text-on-surface">Executive summary</h2>
            <p class="font-body text-body-lg text-on-surface-variant text-pretty max-w-prose">${esc(summaryText)}</p>
            ${batch.brief ? `<p class="font-mono text-mono-sm text-on-surface-variant border-t border-outline-variant pt-3">${esc(batch.brief)}</p>` : ''}
          </article>

          <article class="bg-surface-card rounded-lg border border-outline-variant p-6 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col gap-4">
            <h2 class="font-headline text-headline-sm text-on-surface">Top issues caught</h2>
            <ul class="flex flex-col gap-3">${issuesHtml}</ul>
          </article>
        </section>

        <aside class="lg:col-span-4 flex flex-col gap-6">
          ${memoryCard}
          <article class="bg-surface-card rounded-lg border border-outline-variant p-5 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col gap-4">
            <h2 class="font-title text-title-md text-on-surface">Audit trail</h2>
            <ul class="flex flex-col gap-3">${trailHtml}</ul>
          </article>
        </aside>
      </div>`;
  }

  function csvEscape(value) {
    const text = String(value === null || value === undefined ? '' : value);
    if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
    return text;
  }

  function downloadVendorCsv() {
    const batch = state.vendor.batch;
    if (!batch) return;
    const results = batch.results || [];
    const actions = vendorActions();
    const actionByInvoice = {};
    actions.forEach((a) => {
      if (a.group === 'release' || a.group === 'freeze' || a.group === 'correct' || a.group === 'policy' || a.group === 'hold_unverified') {
        actionByInvoice[a.invoice_id] = a;
      }
    });
    const headers = ['invoice_id', 'vendor_name', 'invoice_date', 'due_date', 'claimed_total', 'expected_total', 'status', 'flags', 'evidence', 'proposed_action', 'action_status'];
    const lines = [headers.join(',')];
    results.forEach((r) => {
      const act = actionByInvoice[r.invoice_id];
      const flags = (r.flags || []).map((f) => f.type || f.label).join('|');
      lines.push([
        r.invoice_id, r.vendor || r.vendor_name, r.invoice_date || '', r.due_date || '',
        r.claimed_total, r.expected_total, r.status, flags, r.evidence || r.reasons || '',
        (act && act.label) || (r.proposed_action && r.proposed_action.label) || '',
        act ? act.status : (r.status === 'READY_FOR_APPROVAL' ? 'PROPOSED' : ''),
      ].map(csvEscape).join(','));
    });
    const blob = new Blob([lines.join('\n') + '\n'], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `audit_log_${batch.batch_id}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast(`Prepared audit_log_${batch.batch_id}.csv (${results.length} entries)`, 'success');
  }

  // -------------------------------------------------------------------------
  // Vendor Memory
  // -------------------------------------------------------------------------

  async function loadVendors() {
    if (!state.vendors.list) state.vendors.loading = true;
    state.vendors.error = null;
    if (state.mode === 'vendor' && state.view === 'memory') render();
    try {
      const data = await api('/api/vendors');
      state.vendors.list = Array.isArray(data.vendors) ? data.vendors : [];
    } catch (err) {
      state.vendors.error = err.message || 'Could not load vendor memory.';
    } finally {
      state.vendors.loading = false;
      if (state.mode === 'vendor' && state.view === 'memory') render();
    }
  }

  async function clearVendorFlag(vendorName) {
    try {
      await api('/api/vendors/clear', { method: 'POST', body: { vendor_name: vendorName } });
      showToast(`Cleared audit flag for ${vendorName}`, 'success');
      await loadVendors();
    } catch (err) {
      showToast(`Could not clear flag: ${err.message}`, 'error');
    }
  }

  function riskChip(level) {
    if (level === 'High') {
      return `<span class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-error-container text-on-error-container font-label text-label-md">
        <span class="material-symbols-outlined text-[14px]" aria-hidden="true">warning</span>High
      </span>`;
    }
    if (level === 'Medium') {
      return `<span class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-warning-container text-on-warning-container font-label text-label-md">
        <span class="material-symbols-outlined text-[14px]" aria-hidden="true">info</span>Medium
      </span>`;
    }
    return `<span class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-clean-container text-on-clean-container font-label text-label-md">
      <span class="material-symbols-outlined text-[14px]" aria-hidden="true">check_circle</span>Low
    </span>`;
  }

  function vendorMemoryView() {
    const backTarget = state.vendor.batch ? 'approve' : 'upload';
    let content;
    if (state.vendors.loading && !state.vendors.list) {
      content = `<section class="bg-surface-card rounded-lg border border-outline-variant p-6 flex flex-col gap-3">
        ${skeletonRow()}${skeletonRow()}${skeletonRow()}
      </section>`;
    } else if (state.vendors.error && !state.vendors.list) {
      content = errorCard('Vendor memory unavailable', state.vendors.error, 'data-retry-vendors');
    } else {
      const vendors = (state.vendors.list || []).slice().sort((a, b) => num(b.past_flags) - num(a.past_flags) || String(a.vendor_name).localeCompare(String(b.vendor_name)));
      const rows = vendors.length ? vendors.map((v) => {
        const past = num(v.past_flags);
        const risk = v.risk_level || (past >= 2 ? 'High' : past === 1 ? 'Medium' : 'Low');
        const repeat = past >= 2;
        const lastIssue = v.last_issue || 'No issues recorded';
        return `<tr>
          <td class="px-5 py-4">
            <div class="flex flex-wrap items-center gap-2">
              <span class="font-title text-title-md text-on-surface">${esc(v.vendor_name)}</span>
              ${repeat ? `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-repeat-container text-on-repeat-container font-label text-label-md">
                <span class="material-symbols-outlined text-[13px]" aria-hidden="true">history</span>
                Repeat offender
              </span>` : ''}
            </div>
          </td>
          <td class="px-5 py-4 font-mono text-mono-md text-on-surface tabular-nums">${past} ${plural(past, 'flag')}</td>
          <td class="px-5 py-4 font-body text-body-md text-on-surface-variant">${esc(lastIssue)}</td>
          <td class="px-5 py-4">${riskChip(risk)}</td>
          <td class="px-5 py-4 text-right">
            ${past > 0
              ? `<button type="button" data-clear-vendor="${attr(v.vendor_name)}" class="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded bg-surface-card text-primary border border-outline-variant hover:bg-surface-container-low font-label text-label-md cursor-pointer">
                  <span class="material-symbols-outlined text-[16px]" aria-hidden="true">check</span>
                  Clear flag
                </button>`
              : `<span class="font-body text-body-sm text-on-surface-variant">Clean</span>`}
          </td>
        </tr>`;
      }).join('') : `<tr><td colspan="5" class="px-5 py-10 text-center font-body text-body-sm text-on-surface-variant">No vendors in memory yet. Run an audit and approve a flag action to populate history.</td></tr>`;
      content = `<section class="bg-surface-card rounded-lg border border-outline-variant shadow-[0_2px_10px_rgba(31,47,87,0.05)] overflow-x-auto">
        <table class="w-full text-left border-collapse">
          <thead class="bg-surface-container-low border-b border-outline-variant">
            <tr>
              <th scope="col" class="px-5 py-3.5 font-label text-label-md text-on-surface-variant">Vendor</th>
              <th scope="col" class="px-5 py-3.5 font-label text-label-md text-on-surface-variant">Flag count</th>
              <th scope="col" class="px-5 py-3.5 font-label text-label-md text-on-surface-variant">Last issue</th>
              <th scope="col" class="px-5 py-3.5 font-label text-label-md text-on-surface-variant">Risk level</th>
              <th scope="col" class="px-5 py-3.5 text-right font-label text-label-md text-on-surface-variant">Action</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-outline-variant">${rows}</tbody>
        </table>
      </section>`;
    }
    return `<div class="flex flex-wrap items-center justify-between gap-4">
        <div>
          <div class="inline-flex items-center gap-2 mb-3 px-2.5 py-1 rounded-full bg-primary-container text-on-primary-container font-label text-label-md">
            <span class="material-symbols-outlined text-[15px]" aria-hidden="true">history</span>
            Vendor memory · persisted across payout batches
          </div>
          <h1 class="font-headline text-display-lg-mobile lg:text-display-lg text-on-surface">Vendor Memory</h1>
          <p class="font-body text-body-md text-on-surface-variant">Persistent audit history across payout batches. Clear flags once a vendor resolves an issue.</p>
        </div>
        <button type="button" data-nav="${backTarget}" class="inline-flex items-center gap-2 px-4 py-2 rounded bg-surface-card text-primary border border-outline-variant hover:bg-surface-container-low font-label text-label-lg transition-colors duration-state-change cursor-pointer">
          <span class="material-symbols-outlined text-[18px]" aria-hidden="true">arrow_back</span>
          Back to Approval Queue
        </button>
      </div>
      ${content}`;
  }

  // -------------------------------------------------------------------------
  // Production Audit — Upload (distinct AI layer)
  // -------------------------------------------------------------------------

  const PROD_AGENT_PLACEHOLDERS = [
    { name: 'Document Categorizer', icon: 'category', role: 'Classifies each bill into material / labour / utility / overhead / sales', stage: 'REPORTED' },
    { name: 'Batch Extractor', icon: 'inventory_2', role: 'Extracts product, units produced, batch ID, and date', stage: 'COSTED' },
    { name: 'P&L Calculator', icon: 'calculate', role: 'Computes costs, revenue, profit and margin in Python (never LLM)', stage: 'PROFIT_COMPUTED' },
    { name: 'Anomaly Detector', icon: 'warning', role: 'Flags round-number estimates, consumption, OT anomalies, losses, low margin', stage: 'INSIGHTS_PROPOSED' },
    { name: 'Reinvestment Proposer', icon: 'trending_up', role: 'Ranks investment options by anomaly theme — PROPOSED only, human decides', stage: 'INSIGHTS_PROPOSED' },
  ];

  const PROD_PIPELINE_STAGES = [
    { stage: 'REPORTED', label: 'Document intake', agent: 'Document Categorizer' },
    { stage: 'COSTED', label: 'Batch extraction & costing', agent: 'Batch Extractor' },
    { stage: 'SOLD', label: 'Revenue aggregation', agent: 'P&L Calculator' },
    { stage: 'PROFIT_COMPUTED', label: 'Profit computed in Python', agent: 'P&L Calculator' },
    { stage: 'INSIGHTS_PROPOSED', label: 'Anomalies & reinvestment insights', agent: 'Anomaly Detector' },
  ];

  function productionUploadView() {
    const staged = state.production.staged;
    const m = state.production.metaForm || {};
    const err = state.production.uploadError;
    const preview = staged
      ? `<div class="mt-5 rounded-md border border-outline-variant bg-surface-container-low p-4 flex flex-col gap-3">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div class="flex items-center gap-2.5">
              <span class="material-symbols-outlined text-[20px] text-clean" aria-hidden="true">check_circle</span>
              <div>
                <p class="font-title text-title-md text-on-surface">${esc(staged.name)}</p>
                <p class="font-body text-body-sm text-on-surface-variant tabular-nums">${staged.documents.length} documents · ${num(m.units_produced)} units produced (${num(m.units_defective)} defective) · ${esc(m.product || 'Production batch')}</p>
              </div>
            </div>
            <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-clean-container text-on-clean-container font-label text-label-md">
              <span class="material-symbols-outlined text-[14px]" aria-hidden="true">verified</span>
              Schema valid
            </span>
          </div>
        </div>`
      : '';
    const errorBox = `<div id="prod-upload-error" ${err ? '' : 'hidden'} role="alert" class="mt-4 flex items-center gap-2.5 px-4 py-3 rounded-md bg-error-container text-on-error-container">
        <span class="material-symbols-outlined text-[18px] shrink-0" aria-hidden="true">error</span>
        <span class="font-body text-body-sm">${esc(err || 'No production documents staged yet. Drop a JSON/CSV file or click "Load demo batch".')}</span>
      </div>`;

    return `
      <div class="mb-2">
        <div class="inline-flex items-center gap-2 mb-3 px-2.5 py-1 rounded-full bg-repeat-container text-on-repeat-container font-label text-label-md">
          <span class="material-symbols-outlined text-[15px]" aria-hidden="true">factory</span>
          Production Audit AI layer · 5 different agents · Python Decimal P&amp;L
        </div>
        <h1 class="font-headline text-display-lg-mobile lg:text-display-lg text-on-surface text-balance mb-2">Upload production batch</h1>
        <p class="font-body text-body-lg text-on-surface-variant max-w-prose text-pretty">
          Stage production bills, sales and feedback before closing the batch. The Production AI layer classifies documents, extracts batch details, and computes P&amp;L in Python without posting entries.
        </p>
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <section class="lg:col-span-8 flex flex-col gap-6">
          <div class="bg-surface-card rounded-lg border border-outline-variant p-8 shadow-[0_2px_10px_rgba(31,47,87,0.05)]">
            <div class="mb-6">
              <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 mb-3">
                <h2 class="font-title text-title-lg text-on-surface">Batch details</h2>
                <span class="font-label text-label-md text-on-surface-variant">Python only — never LLM math</span>
              </div>
              <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                <label class="flex flex-col gap-1.5">
                  <span class="font-label text-label-md text-on-surface-variant">Batch ID</span>
                  <input id="prod-meta-batch_id" data-prod-meta="batch_id" type="text" value="${attr(m.batch_id || 'PB-AI-DEMO-001')}" class="rounded-md border border-outline-variant px-3 py-2 font-mono text-mono-sm text-on-surface">
                </label>
                <label class="flex flex-col gap-1.5">
                  <span class="font-label text-label-md text-on-surface-variant">Product</span>
                  <input id="prod-meta-product" data-prod-meta="product" type="text" value="${attr(m.product || '')}" class="rounded-md border border-outline-variant px-3 py-2 font-body text-body-md text-on-surface">
                </label>
                <label class="flex flex-col gap-1.5">
                  <span class="font-label text-label-md text-on-surface-variant">Batch date</span>
                  <input id="prod-meta-batch_date" data-prod-meta="batch_date" type="date" value="${attr(m.batch_date || '')}" class="rounded-md border border-outline-variant px-3 py-2 font-body text-body-md text-on-surface">
                </label>
                <label class="flex flex-col gap-1.5">
                  <span class="font-label text-label-md text-on-surface-variant">Units produced</span>
                  <input id="prod-meta-units_produced" data-prod-meta="units_produced" type="number" min="0" step="1" value="${attr(m.units_produced !== undefined ? m.units_produced : 1000)}" class="rounded-md border border-outline-variant px-3 py-2 font-mono text-mono-sm text-on-surface tabular-nums">
                </label>
                <label class="flex flex-col gap-1.5">
                  <span class="font-label text-label-md text-on-surface-variant">Units defective</span>
                  <input id="prod-meta-units_defective" data-prod-meta="units_defective" type="number" min="0" step="1" value="${attr(m.units_defective !== undefined ? m.units_defective : 50)}" class="rounded-md border border-outline-variant px-3 py-2 font-mono text-mono-sm text-on-surface tabular-nums">
                </label>
              </div>
            </div>

            <label for="prod-docs-input" id="prod-dropzone" class="flex flex-col items-center justify-center text-center border-2 border-dashed border-outline-variant hover:border-primary bg-surface-container-low/60 rounded-lg px-6 py-12 cursor-pointer transition-colors duration-state-change">
              <input id="prod-docs-input" type="file" accept=".json,.csv,.txt,application/json,text/csv,text/plain" class="sr-only">
              <span class="inline-flex items-center justify-center w-14 h-14 rounded-full bg-surface-card border border-outline-variant text-primary mb-4 shadow-sm">
                <span class="material-symbols-outlined text-[28px]" aria-hidden="true">upload_file</span>
              </span>
              <span class="font-headline text-headline-md text-on-surface mb-1">Drop production_batch.json here</span>
              <span class="font-body text-body-md text-on-surface-variant mb-4 max-w-lg">
                Or click to browse a JSON document list or CSV export with text, amount, units, rate, fixed_charge, regular_hours, overtime_hours, units_sold and price columns
              </span>
              <span class="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-surface-card border border-outline-variant font-label text-label-md text-on-surface-variant">
                <span class="material-symbols-outlined text-[15px]" aria-hidden="true">calculate</span>
                Money math recomputed in Python Decimal
              </span>
            </label>

            ${errorBox}
            ${preview}

            <div class="mt-6 pt-6 border-t border-outline-variant flex flex-wrap items-center justify-between gap-4">
              <div class="flex items-center gap-2 text-on-surface-variant">
                <span class="material-symbols-outlined text-[18px]" aria-hidden="true">lock</span>
                <span class="font-body text-body-sm">Read-only pre-close check. Agents never post entries or spend without your approval.</span>
              </div>
              <div class="flex flex-wrap items-center gap-3">
                <button data-load-prod-demo type="button" class="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded bg-surface-card text-primary border border-outline-variant hover:bg-surface-container-low transition-colors duration-state-change cursor-pointer">
                  <span class="material-symbols-outlined text-[18px]" aria-hidden="true">dataset</span>
                  <span class="font-label text-label-lg">Load demo batch</span>
                </button>
                <button data-run-prod-audit type="button" class="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded bg-crimson text-on-crimson hover:bg-crimson-hover transition-colors duration-state-change shadow-sm cursor-pointer">
                  <span class="material-symbols-outlined text-[18px]" aria-hidden="true">play_arrow</span>
                  <span class="font-label text-label-lg">Run production audit</span>
                </button>
              </div>
            </div>
          </div>
        </section>

        <aside class="lg:col-span-4 flex flex-col gap-6">
          <article class="bg-surface-card rounded-lg border border-outline-variant p-6 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col gap-5">
            <header class="flex items-center justify-between gap-2">
              <h2 class="font-title text-title-lg text-on-surface">What the Production AI layer checks</h2>
              <span class="material-symbols-outlined text-[20px] text-primary" aria-hidden="true">factory</span>
            </header>
            <ul class="flex flex-col gap-4">
              <li class="flex items-start gap-3">
                <span class="inline-flex items-center justify-center w-7 h-7 rounded-full bg-primary-container text-on-primary-container shrink-0 mt-0.5">
                  <span class="material-symbols-outlined text-[16px]" aria-hidden="true">category</span>
                </span>
                <div>
                  <p class="font-title text-title-sm text-on-surface">Document Categorizer</p>
                  <p class="font-body text-body-sm text-on-surface-variant">Classifies every bill as material, labour, utility, overhead or sales.</p>
                </div>
              </li>
              <li class="flex items-start gap-3">
                <span class="inline-flex items-center justify-center w-7 h-7 rounded-full bg-repeat-container text-on-repeat-container shrink-0 mt-0.5">
                  <span class="material-symbols-outlined text-[16px]" aria-hidden="true">inventory_2</span>
                </span>
                <div>
                  <p class="font-title text-title-sm text-on-surface">Batch Extractor</p>
                  <p class="font-body text-body-sm text-on-surface-variant">Extracts product, units produced, defects, batch ID and date.</p>
                </div>
              </li>
              <li class="flex items-start gap-3">
                <span class="inline-flex items-center justify-center w-7 h-7 rounded-full bg-warning-container text-on-warning-container shrink-0 mt-0.5">
                  <span class="material-symbols-outlined text-[16px]" aria-hidden="true">calculate</span>
                </span>
                <div>
                  <p class="font-title text-title-sm text-on-surface">P&amp;L Calculator</p>
                  <p class="font-body text-body-sm text-on-surface-variant">Recomputes cost, revenue, profit and margin in Python Decimal — never the LLM.</p>
                </div>
              </li>
              <li class="flex items-start gap-3">
                <span class="inline-flex items-center justify-center w-7 h-7 rounded-full bg-error-container text-on-error-container shrink-0 mt-0.5">
                  <span class="material-symbols-outlined text-[16px]" aria-hidden="true">warning</span>
                </span>
                <div>
                  <p class="font-title text-title-sm text-on-surface">Anomaly Detector</p>
                  <p class="font-body text-body-sm text-on-surface-variant">Flags round-number estimates, high consumption, overtime anomalies, losses and low margin.</p>
                </div>
              </li>
              <li class="flex items-start gap-3">
                <span class="inline-flex items-center justify-center w-7 h-7 rounded-full bg-clean-container text-on-clean-container shrink-0 mt-0.5">
                  <span class="material-symbols-outlined text-[16px]" aria-hidden="true">trending_up</span>
                </span>
                <div>
                  <p class="font-title text-title-sm text-on-surface">Reinvestment Proposer</p>
                  <p class="font-body text-body-sm text-on-surface-variant">Ranks reinvestment options from anomaly themes — PROPOSED only, human decides.</p>
                </div>
              </li>
            </ul>
          </article>

          <article class="bg-surface-card rounded-lg border border-primary/20 p-6 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col gap-4">
            <header class="flex items-center justify-between gap-2">
              <h2 class="font-title text-title-lg text-on-surface">Distinct production lifecycle</h2>
              <span class="font-mono text-mono-sm text-on-surface-variant">5 stages</span>
            </header>
            <ol class="flex flex-col gap-2.5">
              ${PROD_PIPELINE_STAGES.map((stage, idx) => `
                <li class="flex items-start gap-2.5">
                  <span class="inline-flex items-center justify-center w-6 h-6 rounded-full bg-surface-container-low text-on-surface-variant font-mono text-mono-sm shrink-0">${idx + 1}</span>
                  <div class="min-w-0">
                    <p class="font-mono text-mono-sm text-primary">${stage.stage}</p>
                    <p class="font-body text-body-sm text-on-surface-variant">${esc(stage.label)} · ${esc(stage.agent)}</p>
                  </div>
                </li>`).join('')}
            </ol>
            <p class="font-body text-body-sm text-on-surface-variant border-t border-outline-variant pt-3">
              Different agents and lifecycle from Vendor Invoice Audit. Agents only propose; decisions need human approval while status is AWAITING_APPROVAL.
            </p>
          </article>
        </aside>
      </div>`;
  }

  async function loadProductionDemo() {
    try {
      const data = await api('/api/demo/production');
      const documents = Array.isArray(data.documents) ? data.documents : [];
      if (!documents.length) {
        state.production.uploadError = 'Demo production batch returned no documents.';
        render();
        showToast(state.production.uploadError, 'error');
        return;
      }
      const meta = data.meta || {};
      state.production.staged = { name: 'production_batch_dec2026.json', documents, source: 'demo' };
      state.production.metaForm = {
        batch_id: meta.batch_id || 'PB-AI-DEMO-001',
        product: meta.product || 'Eco Notebooks',
        units_produced: meta.units_produced !== undefined ? meta.units_produced : 1000,
        units_defective: meta.units_defective !== undefined ? meta.units_defective : 50,
        batch_date: meta.batch_date || '2026-12-10',
      };
      state.production.uploadError = null;
      state.production.batchId = state.production.metaForm.batch_id;
      render();
      showToast(`Demo production batch loaded (${documents.length} documents, ${state.production.metaForm.product})`, 'success');
    } catch (err) {
      state.production.uploadError = `Could not load the production demo: ${err.message}`;
      render();
      showToast(state.production.uploadError, 'error');
    }
  }

  const PROD_NUMERIC_FIELDS = ['amount', 'units', 'rate', 'fixed_charge', 'regular_hours', 'overtime_hours', 'units_sold', 'price', 'tax', 'gst', 'shared'];

  function parseProductionTextFile(name, text) {
    const trimmed = String(text || '').replace(/^\ufeff/, '').trim();
    if (!trimmed) return { error: 'The file is empty.' };
    let documents = [];
    let meta = null;
    if (name.toLowerCase().endsWith('.json') || trimmed.startsWith('[') || trimmed.startsWith('{')) {
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        return { error: 'Invalid JSON file.' };
      }
      if (Array.isArray(parsed)) {
        documents = parsed;
      } else if (parsed && typeof parsed === 'object') {
        documents = Array.isArray(parsed.documents) ? parsed.documents : [];
        meta = parsed.meta || (parsed.batch_id || parsed.product ? parsed : null);
      }
    } else {
      const lines = trimmed.split(/\r?\n/).filter((l) => l.trim());
      if (lines.length >= 2) {
        const headers = parseCsvLine(lines[0]).map((h) => h.trim());
        const lower = headers.map((h) => h.toLowerCase());
        const textIdx = lower.findIndex((h) => ['text', 'description', 'document', 'narration', 'remark', 'note', 'bill'].includes(h));
        if (textIdx !== -1) {
          documents = lines.slice(1).map((line) => {
            const cells = parseCsvLine(line);
            const doc = {};
            headers.forEach((h, i) => {
              const key = h.trim();
              const raw = cells[i] !== undefined ? cells[i] : '';
              if (key.toLowerCase() === 'text' || key.toLowerCase() === 'description' || key.toLowerCase() === 'document' || key.toLowerCase() === 'narration' || key.toLowerCase() === 'remark' || key.toLowerCase() === 'note' || key.toLowerCase() === 'bill') {
                doc.text = raw;
              } else if (PROD_NUMERIC_FIELDS.includes(key)) {
                const cleaned = String(raw).replace(/[₹,%\s]/g, '');
                if (cleaned !== '' && Number.isFinite(Number(cleaned))) doc[key] = Number(cleaned);
              } else if (raw !== '') {
                doc[key] = raw;
              }
            });
            if (!doc.text) {
              doc.text = cells.filter((c) => c).join(' ');
            }
            return doc;
          }).filter((d) => d.text);
        }
      }
      if (!documents.length) {
        documents = lines.map((line) => ({ text: line.trim() })).filter((d) => d.text);
      }
    }
    documents = documents.map((doc) => {
      if (typeof doc === 'string') return { text: doc };
      if (!doc || typeof doc !== 'object') return null;
      const copy = { ...doc };
      copy.text = String(copy.text || '').trim();
      PROD_NUMERIC_FIELDS.forEach((field) => {
        if (copy[field] !== undefined && copy[field] !== null && copy[field] !== '') {
          const cleaned = String(copy[field]).replace(/[₹,%\s]/g, '');
          if (cleaned !== '' && Number.isFinite(Number(cleaned))) copy[field] = Number(cleaned);
        }
      });
      return copy.text ? copy : null;
    }).filter(Boolean);
    if (!documents.length) return { error: 'No production documents with text were found in that file.' };
    return { documents, meta };
  }

  function handleProductionFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const parsed = parseProductionTextFile(file.name, String(reader.result || ''));
      if (parsed.error) {
        state.production.uploadError = parsed.error;
        render();
        showToast(parsed.error, 'error');
        return;
      }
      if (parsed.meta) {
        const meta = parsed.meta;
        const current = state.production.metaForm;
        state.production.metaForm = {
          batch_id: meta.batch_id || current.batch_id,
          product: meta.product || current.product,
          units_produced: meta.units_produced !== undefined ? meta.units_produced : current.units_produced,
          units_defective: meta.units_defective !== undefined ? meta.units_defective : current.units_defective,
          batch_date: meta.batch_date || current.batch_date,
        };
      }
      state.production.staged = { name: file.name, documents: parsed.documents, source: 'file' };
      state.production.uploadError = null;
      render();
      showToast(`Staged ${file.name} (${parsed.documents.length} documents) for production audit`, 'success');
    };
    reader.onerror = () => {
      showToast('Could not read that production file.', 'error');
    };
    reader.readAsText(file);
  }

  function collectProductionMeta() {
    const getVal = (field) => {
      const el = document.querySelector(`[data-prod-meta="${field}"]`);
      return el ? el.value.trim() : '';
    };
    const meta = {};
    const batchId = getVal('batch_id');
    const product = getVal('product');
    const batchDate = getVal('batch_date');
    const unitsProduced = getVal('units_produced');
    const unitsDefective = getVal('units_defective');
    if (batchId) meta.batch_id = batchId;
    if (product) meta.product = product;
    if (batchDate) meta.batch_date = batchDate;
    if (unitsProduced !== '') meta.units_produced = Math.max(0, parseInt(unitsProduced, 10) || 0);
    if (unitsDefective !== '') meta.units_defective = Math.max(0, parseInt(unitsDefective, 10) || 0);
    state.production.metaForm = {
      batch_id: meta.batch_id || state.production.metaForm.batch_id,
      product: meta.product || state.production.metaForm.product,
      units_produced: meta.units_produced !== undefined ? meta.units_produced : state.production.metaForm.units_produced,
      units_defective: meta.units_defective !== undefined ? meta.units_defective : state.production.metaForm.units_defective,
      batch_date: meta.batch_date || state.production.metaForm.batch_date,
    };
    return meta;
  }

  async function runProductionAudit() {
    if (state.production.running) return;
    const staged = state.production.staged;
    if (!staged) {
      state.production.uploadError = 'No production documents staged yet. Drop a JSON/CSV file or click "Load demo batch".';
      render();
      showToast('Stage production documents or load the demo batch first.', 'warning');
      return;
    }
    const meta = collectProductionMeta();
    clearTimers();
    state.production.running = true;
    state.production.runError = null;
    state.production.run = null;
    state.production.decisions = {};
    state.production.anim = { progress: 8, agentsDone: 0, logsShown: 0, complete: false };
    state.view = 'audit';
    scrollToTop();
    render();
    try {
      const data = await api('/api/ai/analyze-production', {
        method: 'POST',
        body: { documents: staged.documents, ...meta },
        timeout: 40000,
      });
      state.production.running = false;
      state.production.run = data;
      state.production.batchId = data.batch_id;
      ensureProductionDecisions();
      startProductionAuditAnimation();
    } catch (err) {
      state.production.running = false;
      state.production.anim = null;
      state.production.runError = err.message || 'Production audit failed.';
      render();
      showToast(`Production audit failed: ${state.production.runError}`, 'error');
    }
  }

  function startProductionAuditAnimation() {
    const run = state.production.run;
    if (!run) return;
    const agents = run.agents || [];
    const logs = run.activity_log || [];
    const totalSteps = Math.max(agents.length, 1);
    state.production.anim = {
      progress: 10,
      agentsDone: 0,
      logsShown: logs.length ? 1 : 0,
      complete: false,
    };
    render();
    const tick = () => {
      if (state.mode !== 'production' || state.view !== 'audit' || !state.production.anim) return;
      const nextDone = state.production.anim.agentsDone + 1;
      state.production.anim.agentsDone = nextDone;
      state.production.anim.progress = Math.min(100, Math.round(10 + (nextDone / totalSteps) * 90));
      state.production.anim.logsShown = Math.min(logs.length, Math.max(state.production.anim.logsShown, Math.ceil((nextDone / totalSteps) * logs.length)));
      if (nextDone >= totalSteps) {
        state.production.anim.progress = 100;
        state.production.anim.logsShown = logs.length;
        state.production.anim.complete = true;
        render();
        showToast(`Production audit complete: net profit ${inr(run.pnl && run.pnl.net_profit)} · ${run.anomaly_count} anomaly flag(s). Human sign-off required.`, 'info');
        later(() => {
          if (state.mode === 'production' && state.view === 'audit' && state.production.anim && state.production.anim.complete) {
            state.production.anim = null;
            navigate('approve');
          }
        }, 1500);
        return;
      }
      render();
      later(tick, 480);
    };
    later(tick, 420);
  }

  function productionStageState(stageIndex, agentsDone, complete) {
    if (complete) return 'done';
    if (agentsDone >= 5) return 'done';
    if (stageIndex === 0) return agentsDone >= 1 ? 'done' : 'active';
    if (stageIndex === 1) {
      if (agentsDone >= 2) return 'done';
      return agentsDone >= 1 ? 'active' : 'pending';
    }
    if (stageIndex === 2) {
      if (agentsDone >= 3) return 'done';
      return agentsDone >= 2 ? 'active' : 'pending';
    }
    if (stageIndex === 3) {
      if (agentsDone >= 3) return 'done';
      return agentsDone >= 2 ? 'active' : 'pending';
    }
    if (stageIndex === 4) {
      if (agentsDone >= 5) return 'done';
      return agentsDone >= 3 ? 'active' : 'pending';
    }
    return 'pending';
  }

  function productionAuditView() {
    const run = state.production.run;
    const anim = state.production.anim;
    if (state.production.running && !run) {
      const st = state.production.staged || {};
      const meta = state.production.metaForm || {};
      const agents = PROD_AGENT_PLACEHOLDERS.map((a, i) => ({
        ...a, status: i === 0 ? 'running' : 'pending', detail: i === 0 ? 'Reading documents…' : 'Queued',
      }));
      return productionAuditShell({
        batchId: meta.batch_id || state.production.batchId || 'PB-AI-DEMO-001',
        product: meta.product || 'Production batch',
        subtitle: `${(st.documents || []).length} documents · ${num(meta.units_produced)} units planned`,
        progress: 8,
        agents,
        logs: [],
        stageState: (idx) => (idx === 0 ? 'active' : 'pending'),
        animating: true,
        complete: false,
        hasRun: false,
        error: state.production.runError,
      });
    }
    if (state.production.runError && !run) {
      return `<div class="flex flex-col gap-4">
        ${errorCard('Production audit failed', state.production.runError, 'data-retry-prod-audit')}
        <div><button type="button" data-nav="upload" class="inline-flex items-center gap-2 px-4 py-2 rounded bg-surface-card text-primary border border-outline-variant hover:bg-surface-container-low font-label text-label-lg cursor-pointer"><span class="material-symbols-outlined text-[18px]" aria-hidden="true">arrow_back</span>Back to upload</button></div>
      </div>`;
    }
    if (!run && !anim) {
      return `<div class="bg-surface-card rounded-lg border border-outline-variant p-10 text-center flex flex-col items-center gap-3">
        <span class="material-symbols-outlined text-[36px] text-on-surface-variant" aria-hidden="true">factory</span>
        <h1 class="font-headline text-headline-md text-on-surface">No production audit in progress</h1>
        <p class="font-body text-body-md text-on-surface-variant">Stage production documents and run the Production AI layer to see the P&amp;L, anomaly and reinvestment agents here.</p>
        <button type="button" data-nav="upload" class="inline-flex items-center gap-2 px-5 py-2.5 rounded bg-crimson text-on-crimson hover:bg-crimson-hover font-label text-label-lg cursor-pointer"><span class="material-symbols-outlined text-[18px]" aria-hidden="true">upload_file</span>Upload production batch</button>
      </div>`;
    }
    if (!run) return '';
    const animating = anim && !anim.complete;
    const agentsDone = animating ? anim.agentsDone : (run.agents || []).length || PROD_AGENT_PLACEHOLDERS.length;
    const complete = !animating;
    const serverAgents = run.agents || [];
    const agents = PROD_AGENT_PLACEHOLDERS.map((base, idx) => {
      const fromServer = serverAgents[idx] || {};
      let status = 'pending';
      if (!animating) status = 'done';
      else if (idx < anim.agentsDone) status = 'done';
      else if (idx === anim.agentsDone) status = 'running';
      return {
        ...base,
        ...fromServer,
        icon: fromServer.icon || base.icon,
        status,
        detail: fromServer.detail || (status === 'running' ? 'Computing in Python sandbox…' : status === 'done' ? 'Completed' : 'Queued after previous agent'),
      };
    });
    const logs = run.activity_log || [];
    const shownLogs = animating ? logs.slice(0, anim.logsShown) : logs;
    const meta = state.production.metaForm || {};
    const subtitle = `${num(run.units_produced || meta.units_produced)} produced · ${num(run.units_defective || meta.units_defective)} defective · ${esc(run.product || meta.product || '')} · Elapsed ${elapsedClock(run.elapsed_ms)}`;
    return productionAuditShell({
      batchId: run.batch_id,
      product: run.product,
      subtitle,
      progress: animating ? anim.progress : 100,
      agents,
      logs: shownLogs,
      stageState: (idx) => productionStageState(idx, agentsDone, complete),
      animating: Boolean(animating),
      complete,
      hasRun: true,
      error: null,
    });
  }

  function productionAuditShell({ batchId, product, subtitle, progress, agents, logs, stageState, animating, complete, hasRun, error }) {
    const doneOrActive = agents.filter((a) => a.status === 'done' || a.status === 'running').length;
    const total = agents.length;
    const stagesHtml = PROD_PIPELINE_STAGES.map((stage, idx) => {
      const stateName = stageState ? stageState(idx) : (complete ? 'done' : idx === 0 ? 'active' : 'pending');
      let cls = 'flex-1 min-w-[140px] rounded-md border px-3 py-2.5 flex flex-col gap-1 ';
      let iconCls = 'material-symbols-outlined text-[15px] ';
      let icon = 'radio_button_unchecked';
      let badge = 'Pending';
      if (stateName === 'done') {
        cls += 'bg-clean-container/60 border-outline-variant';
        iconCls += 'text-clean';
        icon = 'check_circle';
        badge = 'Done';
      } else if (stateName === 'active') {
        cls += 'bg-primary-container/60 border-primary';
        iconCls += 'text-primary animate-spin';
        icon = 'progress_activity';
        badge = 'Active';
      } else {
        cls += 'bg-surface-container-low/50 border-outline-variant';
        iconCls += 'text-on-surface-variant';
      }
      return `<div class="${cls}">
        <div class="flex items-center justify-between gap-2">
          <span class="font-mono text-mono-sm text-on-surface">${esc(stage.stage)}</span>
          <span class="material-symbols-outlined text-[15px] ${stateName === 'done' ? 'text-clean' : stateName === 'active' ? 'text-primary animate-spin' : 'text-on-surface-variant'}" aria-hidden="true">${stateName === 'active' ? 'progress_activity' : (stateName === 'done' ? 'check_circle' : 'radio_button_unchecked')}</span>
        </div>
        <span class="font-body text-body-sm text-on-surface-variant leading-snug">${esc(stage.label)}</span>
        <span class="font-label text-label-md ${stateName === 'done' ? 'text-clean' : stateName === 'active' ? 'text-primary' : 'text-on-surface-variant'}">${badge}</span>
      </div>`;
    }).join('');

    const agentItems = agents.map((agent) => {
      const status = agent.status === 'done' || agent.status === 'running' ? agent.status : 'pending';
      let liCls = 'flex items-start gap-3.5 p-4 rounded-md ';
      let iconCls = 'inline-flex items-center justify-center w-8 h-8 rounded-full shrink-0 ';
      let icon = 'schedule';
      let spin = '';
      let badgeCls = 'inline-flex items-center gap-1 px-2 py-0.5 rounded-full font-label text-label-md ';
      let badgeIcon = 'pause';
      let badgeText = 'Waiting';
      let detailCls = 'font-body text-body-sm text-on-surface-variant mt-0.5';
      if (status === 'done') {
        liCls += 'bg-surface-container-low border border-outline-variant';
        iconCls += 'bg-clean-container text-on-clean-container';
        icon = 'check_circle';
        badgeCls += 'bg-clean-container text-on-clean-container';
        badgeIcon = 'done';
        badgeText = 'Done';
      } else if (status === 'running') {
        liCls += 'bg-repeat-container/50 border border-repeat';
        iconCls += 'bg-repeat text-on-repeat';
        icon = 'progress_activity';
        spin = ' animate-spin';
        badgeCls += 'bg-repeat text-on-repeat';
        badgeIcon = 'play_circle';
        badgeText = 'Running';
        detailCls = 'font-mono text-mono-sm text-on-surface tabular-nums mt-1';
      } else {
        liCls += 'bg-surface-container-low/50 border border-outline-variant';
        iconCls += 'bg-surface-container text-on-surface-variant';
        badgeCls += 'bg-surface-container text-on-surface-variant';
      }
      const stageChip = agent.stage
        ? `<span class="font-mono text-mono-sm text-primary bg-primary-container/50 px-1.5 py-0.5 rounded">${esc(agent.stage)}</span>`
        : '';
      return `<li class="${liCls}">
        <span class="${iconCls}"><span class="material-symbols-outlined text-[18px]${spin}" aria-hidden="true">${icon}</span></span>
        <div class="flex-1 min-w-0">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-2">
              <p class="font-title text-title-md text-on-surface">${esc(agent.name)}</p>
              ${stageChip}
            </div>
            <span class="${badgeCls}">
              <span class="material-symbols-outlined text-[13px]" aria-hidden="true">${badgeIcon}</span>
              ${badgeText}
            </span>
          </div>
          <p class="${detailCls}">${esc(agent.detail || '')}</p>
        </div>
      </li>`;
    }).join('');

    const logItems = logs.length
      ? logs.map((log) => `<li class="flex items-start gap-3 p-3 rounded-md ${logRowClass(log.level)}">
          <span class="font-mono text-mono-sm ${log.level === 'warning' ? '' : 'text-on-surface-variant'} tabular-nums shrink-0 mt-0.5">${esc(parseTime(log.ts))}</span>
          <span class="material-symbols-outlined text-[18px] ${log.level === 'warning' ? '' : logIconClass(log.level)} shrink-0 mt-0.5" aria-hidden="true">${esc(log.icon || 'info')}</span>
          <div class="min-w-0">
            <p class="font-label text-label-md text-on-surface">${esc(log.agent || 'Production Audit Layer')}</p>
            <p class="font-body text-body-md ${log.level === 'warning' ? 'font-medium' : 'text-on-surface'}">${esc(log.message || '')}</p>
          </div>
        </li>`).join('')
      : `<li class="p-4 rounded-md bg-surface-container-low text-center font-body text-body-sm text-on-surface-variant">Waiting for the Document Categorizer to read staged documents…</li>`;

    const btnDisabled = !hasRun || animating;
    return `
      <section class="bg-surface-card rounded-lg border border-outline-variant p-6 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col gap-4">
        <div class="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 class="font-headline text-headline-lg text-on-surface">${complete ? 'Production audit complete: Batch' : 'Auditing production batch'} #${esc(batchId)}</h1>
            <p class="font-body text-body-md text-on-surface-variant tabular-nums">${esc(subtitle)}</p>
          </div>
          <div class="inline-flex items-center gap-2 px-3.5 py-2 rounded-full bg-surface-container-low border border-outline-variant text-on-surface">
            <span class="material-symbols-outlined text-[18px] text-primary" aria-hidden="true">lock</span>
            <span class="font-label text-label-md">Agents never post entries or spend without your approval</span>
          </div>
        </div>
        <div class="flex flex-col gap-2">
          <div class="flex items-center justify-between">
            <span class="font-label text-label-md text-on-surface">Production lifecycle progress</span>
            <span class="font-mono text-mono-md text-on-surface tabular-nums">${progress}%</span>
          </div>
          <div class="w-full h-2.5 rounded-full bg-surface-container overflow-hidden" role="progressbar" aria-valuenow="${progress}" aria-valuemin="0" aria-valuemax="100" aria-label="Production audit progress">
            <div class="h-full rounded-full progress-fill progress-fill-prod ${complete ? 'is-complete' : ''}" style="width: ${progress}%;"></div>
          </div>
        </div>
        <div class="flex flex-wrap gap-2" aria-label="Production pipeline stages">${stagesHtml}</div>
      </section>

      ${error ? errorCard('Production audit error', error, 'data-retry-prod-audit') : ''}

      <div class="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <section class="lg:col-span-5 bg-surface-card rounded-lg border border-outline-variant p-6 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col gap-5">
          <div class="flex items-center justify-between gap-2">
            <h2 class="font-headline text-headline-sm text-on-surface">Production agent pipeline</h2>
            <span class="font-label text-label-md text-on-surface-variant tabular-nums">${doneOrActive} of ${total} stages active/done</span>
          </div>
          <ol class="flex flex-col gap-4">${agentItems}</ol>
          <div class="pt-2 flex flex-wrap items-center justify-between gap-3">
            <span class="font-body text-body-sm text-on-surface-variant">${complete ? 'Paused for human sign-off' : 'Auto-advances on completion'}</span>
            <button type="button" data-nav="approve" ${btnDisabled ? 'disabled' : ''} class="inline-flex items-center gap-1.5 px-4 py-2 rounded font-label text-label-lg transition-colors duration-state-change ${btnDisabled ? 'bg-surface-container text-on-surface-variant cursor-not-allowed' : 'bg-crimson text-on-crimson hover:bg-crimson-hover cursor-pointer'}">
              <span>Inspect P&amp;L approval</span>
              <span class="material-symbols-outlined text-[18px]" aria-hidden="true">arrow_forward</span>
            </button>
          </div>
        </section>

        <section class="lg:col-span-7 bg-surface-card rounded-lg border border-outline-variant p-6 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col gap-4">
          <div class="flex items-center justify-between gap-4 border-b border-outline-variant pb-4">
            <div class="flex items-center gap-2">
              <span class="material-symbols-outlined text-[20px] text-primary" aria-hidden="true">terminal</span>
              <h2 class="font-headline text-headline-sm text-on-surface">Production activity log</h2>
            </div>
            <span class="font-mono text-mono-sm text-on-surface-variant tabular-nums">Stream: #${esc(batchId)}</span>
          </div>
          <ul class="flex flex-col gap-3">${logItems}</ul>
          ${animating ? skeletonRow() : ''}
        </section>
      </div>`;
  }

  // -------------------------------------------------------------------------
  // Production Audit — Approval queue (P&L, anomalies, reinvestment)
  // -------------------------------------------------------------------------

  const PROD_CATEGORY_META = {
    material: { label: 'Material', icon: 'inventory_2', chip: 'bg-primary-container text-on-primary-container' },
    labour: { label: 'Labour', icon: 'engineering', chip: 'bg-warning-container text-on-warning-container' },
    utility: { label: 'Utility', icon: 'bolt', chip: 'bg-policy-container text-on-policy-container' },
    overhead: { label: 'Overhead', icon: 'business_center', chip: 'bg-surface-container text-on-surface-variant' },
    sales: { label: 'Sales', icon: 'point_of_sale', chip: 'bg-clean-container text-on-clean-container' },
  };

  function prodCategoryMeta(category) {
    return PROD_CATEGORY_META[category] || {
      label: category || 'Other', icon: 'label', chip: 'bg-surface-container text-on-surface-variant',
    };
  }

  function productionActions() {
    const run = state.production.run;
    if (!run) return [];
    return Array.isArray(run.proposed_actions) ? run.proposed_actions : [];
  }

  function prodGroupKey(action) {
    if (action.group === 'invest') return `invest:${action.action_key}`;
    return action.group || 'other';
  }

  function groupedProductionActions(actions) {
    const order = [];
    const map = {};
    actions.forEach((a) => {
      const key = prodGroupKey(a);
      if (!map[key]) {
        map[key] = [];
        order.push(key);
      }
      map[key].push(a);
    });
    const rank = (key) => (key === 'costs' ? 0 : key === 'anomaly' ? 1 : key.startsWith('invest') ? 2 : 9);
    order.sort((a, b) => rank(a) - rank(b));
    return order.map((key) => ({ key, group: map[key][0].group || 'other', actions: map[key] }));
  }

  function prodGroupMeta(key, groupActions, run) {
    const action = groupActions[0] || {};
    const pnl = (run && run.pnl) || {};
    if (key === 'costs') {
      return {
        title: action.label || 'Approve batch costs & P&L baseline',
        right: inr(pnl.total_cost),
        icon: 'verified_user',
        color: 'text-primary',
        desc: `Locks revenue ${inr(pnl.revenue)}, total cost ${inr(pnl.total_cost)} and net ${num(pnl.net_profit) < 0 ? 'loss' : 'profit'} ${inr(pnl.net_profit)} as the batch baseline.`,
      };
    }
    if (key === 'anomaly') {
      const count = num(run && run.anomaly_count);
      return {
        title: action.label || `Review ${count} anomaly flag${count === 1 ? '' : 's'}`,
        right: `${count} flag${count === 1 ? '' : 's'}`,
        icon: 'warning',
        color: 'text-warning',
        desc: 'Acknowledges the Anomaly Detector flags for human follow-up. No journal entries are posted.',
      };
    }
    if (key.startsWith('invest')) {
      const payload = action.payload || {};
      return {
        title: action.label || 'Consider reinvestment option',
        right: inr(action.amount),
        icon: 'trending_up',
        color: 'text-clean',
        desc: `${payload.expected_impact || 'Decision aid only'} — recorded as PROPOSED, no spend is executed.`,
      };
    }
    return {
      title: action.label || 'Proposed action',
      right: inr(action.amount),
      icon: action.icon || 'pending_actions',
      color: 'text-primary',
      desc: 'Recorded in the production audit trail.',
    };
  }

  function updateProductionGroupDecision(groupKey, decision) {
    productionActions().forEach((action) => {
      if (prodGroupKey(action) === groupKey) {
        state.production.decisions[action.action_key] = decision;
      }
    });
    render();
  }

  function prodGroupOutcomeChip(groupActions) {
    const statuses = groupActions.map((a) => a.status || 'PROPOSED');
    if (statuses.includes('BLOCKED')) {
      return { cls: 'bg-warning-container text-on-warning-container', icon: 'block', label: 'Blocked by guard' };
    }
    if (statuses.includes('PROPOSED')) {
      return { cls: 'bg-surface-container text-on-surface-variant', icon: 'pending_actions', label: statuses.every((s) => s === 'REJECTED') ? 'Rejected' : 'Pending' };
    }
    if (statuses.includes('EXECUTED') && statuses.includes('REJECTED')) {
      return { cls: 'bg-clean-container text-on-clean-container', icon: 'check_circle', label: 'Partially approved' };
    }
    if (statuses.every((s) => s === 'REJECTED')) {
      return { cls: 'bg-error-container text-on-error-container', icon: 'close', label: 'Rejected' };
    }
    return { cls: 'bg-clean-container text-on-clean-container', icon: 'check_circle', label: 'Approved' };
  }

  function productionApprovalView() {
    const run = state.production.run;
    if (!run) return '';
    ensureProductionDecisions();
    const pnl = run.pnl || {};
    const status = run.status || 'AWAITING_APPROVAL';
    const decided = status !== 'AWAITING_APPROVAL';
    const actions = productionActions();
    const cards = groupedProductionActions(actions);
    const proposedLeft = actions.filter((a) => a.status === 'PROPOSED').length;
    const isLoss = Boolean(pnl.is_loss) || num(pnl.net_profit) < 0;
    const docs = run.categorized_documents || [];
    const anomalies = run.anomalies || [];
    const reinvest = run.reinvestment_options || [];
    const summary = run.categorization_summary || {};
    const byCategory = summary.by_category || {};

    const banner = decided
      ? `<div role="status" class="bg-surface-card rounded-lg border border-outline-variant px-5 py-3.5 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-wrap items-center justify-between gap-3">
          <div class="flex items-center gap-3">
            <span class="inline-flex items-center justify-center w-8 h-8 rounded-full ${status === 'REJECTED' ? 'bg-error-container text-on-error-container' : 'bg-clean-container text-on-clean-container'} shrink-0">
              <span class="material-symbols-outlined text-[18px]" aria-hidden="true">${status === 'REJECTED' ? 'block' : 'verified_user'}</span>
            </span>
            <p class="font-title text-title-md text-on-surface">Production run decided: ${esc(status)}.</p>
          </div>
          <span class="font-body text-body-sm text-on-surface-variant">Your decisions are recorded in the production audit trail. No money or investment spend was executed.</span>
        </div>`
      : `<div role="status" class="bg-surface-card rounded-lg border border-outline-variant px-5 py-3.5 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-wrap items-center justify-between gap-3">
          <div class="flex items-center gap-3">
            <span class="inline-flex items-center justify-center w-8 h-8 rounded-full bg-policy-container text-on-policy-container shrink-0">
              <span class="material-symbols-outlined text-[18px]" aria-hidden="true">pause_circle</span>
            </span>
            <p class="font-title text-title-md text-on-surface">Agents paused: P&amp;L computed, waiting for human sign-off.</p>
          </div>
          <span class="font-body text-body-sm text-on-surface-variant">Python Decimal figures are locked. Review costs, anomalies and proposals, then approve or reject on the right.</span>
        </div>`;

    const summaryCards = `<section class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 items-stretch" aria-label="Production P and L summary">
      <article class="h-full bg-surface-card rounded-lg border border-outline-variant p-5 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex items-start justify-between gap-3">
        <div class="flex flex-col gap-1 min-w-0">
          <span class="font-label text-label-md text-on-surface-variant">${isLoss ? 'Net loss' : 'Net profit'}</span>
          <p class="font-title text-title-lg tabular-nums ${isLoss ? 'text-error' : 'text-clean'}">${inr(pnl.net_profit)}</p>
          <span class="font-body text-body-sm text-on-surface-variant">Margin ${esc(pnl.margin_percent)}%</span>
        </div>
        <span class="inline-flex items-center justify-center w-9 h-9 rounded-full ${isLoss ? 'bg-error-container text-on-error-container' : 'bg-clean-container text-on-clean-container'} shrink-0">
          <span class="material-symbols-outlined text-[20px]" aria-hidden="true">${isLoss ? 'trending_down' : 'trending_up'}</span>
        </span>
      </article>
      <article class="h-full bg-surface-card rounded-lg border border-outline-variant p-5 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex items-start justify-between gap-3">
        <div class="flex flex-col gap-1 min-w-0">
          <span class="font-label text-label-md text-on-surface-variant">Total cost</span>
          <p class="font-title text-title-lg text-on-surface tabular-nums">${inr(pnl.total_cost)}</p>
          <span class="font-body text-body-sm text-on-surface-variant">Cost/good unit ${inr(pnl.cost_per_good_unit)}</span>
        </div>
        <span class="inline-flex items-center justify-center w-9 h-9 rounded-full bg-primary-container text-on-primary-container shrink-0">
          <span class="material-symbols-outlined text-[20px]" aria-hidden="true">payments</span>
        </span>
      </article>
      <article class="h-full bg-surface-card rounded-lg border border-outline-variant p-5 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex items-start justify-between gap-3">
        <div class="flex flex-col gap-1 min-w-0">
          <span class="font-label text-label-md text-on-surface-variant">Revenue</span>
          <p class="font-title text-title-lg text-on-surface tabular-nums">${inr(pnl.revenue)}</p>
          <span class="font-body text-body-sm text-on-surface-variant">${num(pnl.good_units !== undefined ? pnl.good_units : run.good_units)} good units of ${num(pnl.units_produced !== undefined ? pnl.units_produced : run.units_produced)}</span>
        </div>
        <span class="inline-flex items-center justify-center w-9 h-9 rounded-full bg-repeat-container text-on-repeat-container shrink-0">
          <span class="material-symbols-outlined text-[20px]" aria-hidden="true">point_of_sale</span>
        </span>
      </article>
      <article class="h-full bg-surface-card rounded-lg border border-outline-variant p-5 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex items-start justify-between gap-3">
        <div class="flex flex-col gap-1 min-w-0">
          <span class="font-label text-label-md text-on-surface-variant">Anomaly flags</span>
          <p class="font-title text-title-lg text-on-surface tabular-nums">${num(run.anomaly_count !== undefined ? run.anomaly_count : anomalies.length)} flagged</p>
          <span class="font-body text-body-sm text-on-surface-variant">${reinvest.length} reinvestment ${plural(reinvest.length, 'proposal')}</span>
        </div>
        <span class="inline-flex items-center justify-center w-9 h-9 rounded-full bg-warning-container text-on-warning-container shrink-0">
          <span class="material-symbols-outlined text-[20px]" aria-hidden="true">warning</span>
        </span>
      </article>
    </section>`;

    const pnlRow = (label, value, opts = {}) => `<div class="flex items-center justify-between gap-3 ${opts.top ? 'border-t border-outline-variant pt-3 mt-1' : ''}">
      <div class="flex items-center gap-2 min-w-0">
        <span class="font-body text-body-md ${opts.strong ? 'font-semibold text-on-surface' : 'text-on-surface-variant'}">${esc(label)}</span>
        ${opts.note ? `<span class="font-mono text-mono-sm text-on-surface-variant/80 hidden sm:inline">${esc(opts.note)}</span>` : ''}
      </div>
      <span class="font-mono text-mono-md tabular-nums ${opts.cls || (opts.strong ? 'text-on-surface' : 'text-on-surface')}">${inrFixed(value)}</span>
    </div>`;

    const pnlCard = `<article class="bg-surface-card rounded-lg border border-outline-variant p-6 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col gap-4">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2 class="font-headline text-headline-sm text-on-surface">P&amp;L breakdown</h2>
        <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-primary-container text-on-primary-container font-label text-label-md">
          <span class="material-symbols-outlined text-[14px]" aria-hidden="true">calculate</span>
          Computed in Python Decimal
        </span>
      </div>
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-3">
        <div class="flex flex-col gap-3">
          <p class="font-label text-label-md text-on-surface-variant uppercase tracking-wide">Costs</p>
          ${pnlRow('Material', pnl.material_cost)}
          ${pnlRow('Labour', pnl.labour_cost, { note: 'OT × 1.5' })}
          ${pnlRow('Utility', pnl.utility_cost)}
          ${pnlRow('Overhead', pnl.overhead_cost)}
          ${pnlRow('Total cost', pnl.total_cost, { strong: true, top: true })}
        </div>
        <div class="flex flex-col gap-3">
          <p class="font-label text-label-md text-on-surface-variant uppercase tracking-wide">Revenue &amp; result</p>
          ${pnlRow('Revenue', pnl.revenue)}
          ${pnlRow('Gross profit', pnl.gross_profit, { note: 'rev − material' })}
          ${pnlRow(isLoss ? 'Net loss' : 'Net profit', pnl.net_profit, { strong: true, top: true, cls: isLoss ? 'text-error' : 'text-clean' })}
          <div class="flex items-center justify-between gap-3">
            <span class="font-body text-body-md text-on-surface-variant">Margin</span>
            <span class="font-mono text-mono-md tabular-nums ${isLoss ? 'text-error' : 'text-on-surface'}">${esc(pnl.margin_percent)}%</span>
          </div>
          <div class="flex items-center justify-between gap-3">
            <span class="font-body text-body-md text-on-surface-variant">Cost per good unit</span>
            <span class="font-mono text-mono-md tabular-nums text-on-surface">${inrFixed(pnl.cost_per_good_unit)}</span>
          </div>
          <div class="flex items-center justify-between gap-3">
            <span class="font-body text-body-md text-on-surface-variant">Good / produced units</span>
            <span class="font-mono text-mono-md tabular-nums text-on-surface">${num(pnl.good_units !== undefined ? pnl.good_units : run.good_units)} / ${num(pnl.units_produced !== undefined ? pnl.units_produced : run.units_produced)}</span>
          </div>
        </div>
      </div>
    </article>`;

    const categoryChips = Object.keys(byCategory).length
      ? Object.entries(byCategory).map(([cat, count]) => {
        const meta = prodCategoryMeta(cat);
        return `<span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full ${meta.chip} font-label text-label-md">
          <span class="material-symbols-outlined text-[14px]" aria-hidden="true">${meta.icon}</span>${esc(meta.label)} · ${num(count)}
        </span>`;
      }).join('')
      : '';

    const docRows = docs.length ? docs.map((doc, idx) => {
      const meta = prodCategoryMeta(doc.category);
      const rawAmount = doc.computed_amount !== undefined ? doc.computed_amount : doc.amount;
      const docId = doc.doc_id || `DOC-${String(idx + 1).padStart(2, '0')}`;
      const confidence = doc.confidence !== undefined ? `${Math.round(num(doc.confidence) * 100)}%` : '';
      const extras = [];
      if (doc.vendor) extras.push(doc.vendor);
      if (doc.invoice_id) extras.push(doc.invoice_id);
      if (doc.customer) extras.push(doc.customer);
      if (doc.units_sold !== undefined) extras.push(`${num(doc.units_sold)} sold @ ${inr(doc.price)}`);
      const extraLine = extras.length || confidence ? `<span class="font-mono text-mono-sm text-on-surface-variant">${esc(extras.join(' · '))}${extras.length && confidence ? ' · ' : ''}${confidence ? `match ${confidence}` : ''}</span>` : '';
      return `<tr class="hover:bg-surface-container-low/50 transition-colors duration-state-change">
        <td class="px-4 py-3 align-top">
          <p class="font-mono text-mono-sm text-on-surface-variant">${esc(docId)}</p>
          <p class="font-body text-body-md text-on-surface max-w-md" title="${attr(doc.text)}">${esc(doc.text)}</p>
          ${extraLine}
        </td>
        <td class="px-4 py-3 align-top whitespace-nowrap">
          <span class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full ${meta.chip}">
            <span class="material-symbols-outlined text-[14px]" aria-hidden="true">${meta.icon}</span>
            <span class="font-label text-label-md">${esc(meta.label)}</span>
          </span>
        </td>
        <td class="px-4 py-3 align-top text-right font-mono text-mono-md text-on-surface tabular-nums whitespace-nowrap">${inrFixed(rawAmount)}</td>
      </tr>`;
    }).join('') : `<tr><td colspan="3" class="px-4 py-8 text-center font-body text-body-sm text-on-surface-variant">No categorized documents recorded.</td></tr>`;

    const docsCard = `<article class="bg-surface-card rounded-lg border border-outline-variant shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col gap-4 p-6 pb-0">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 class="font-headline text-headline-sm text-on-surface">Categorized documents</h2>
          <p class="font-body text-body-sm text-on-surface-variant">${docs.length} ${plural(docs.length, 'document')} classified into ${Object.keys(byCategory).length} ${plural(Object.keys(byCategory).length, 'category', 'categories')}</p>
        </div>
        ${categoryChips ? `<div class="flex flex-wrap gap-1.5">${categoryChips}</div>` : ''}
      </div>
      <div class="-mx-6 overflow-x-auto border-t border-outline-variant">
        <table class="w-full text-left border-collapse">
          <thead class="bg-surface-container-low border-b border-outline-variant">
            <tr>
              <th scope="col" class="px-4 py-3 font-label text-label-md text-on-surface-variant">Document</th>
              <th scope="col" class="px-4 py-3 font-label text-label-md text-on-surface-variant">Category</th>
              <th scope="col" class="px-4 py-3 text-right font-label text-label-md text-on-surface-variant">Python amount</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-outline-variant">${docRows}</tbody>
        </table>
      </div>
    </article>`;

    const severityChip = (sev) => {
      if (sev === 'critical') return 'bg-error-container text-on-error-container';
      if (sev === 'medium') return 'bg-warning-container text-on-warning-container';
      return 'bg-surface-container text-on-surface-variant';
    };
    const anomaliesHtml = anomalies.length ? anomalies.map((a) => `<li class="flex flex-wrap items-start justify-between gap-3 p-4 rounded-md bg-warning-container/30 border border-warning/25">
        <div class="flex items-start gap-3 min-w-0">
          <span class="material-symbols-outlined text-[20px] text-warning mt-0.5 shrink-0" aria-hidden="true">warning</span>
          <div class="min-w-0">
            <p class="font-title text-title-sm text-on-surface">${esc(a.flag || a.type || 'Anomaly')}</p>
            <p class="font-mono text-mono-sm text-on-surface-variant mt-0.5">${esc(a.evidence || '')}</p>
            ${a.action ? `<p class="font-body text-body-sm text-on-surface-variant mt-1">Recommended: ${esc(a.action)}</p>` : ''}
          </div>
        </div>
        <div class="flex items-center gap-2 shrink-0">
          ${a.anomaly_id ? `<span class="font-mono text-mono-sm text-on-surface-variant">${esc(a.anomaly_id)}</span>` : ''}
          <span class="inline-flex items-center px-2 py-0.5 rounded-full ${severityChip(a.severity)} font-label text-label-md">${esc(a.severity || 'flag')}</span>
        </div>
      </li>`).join('') : `<li class="p-4 rounded-md bg-clean-container/60 border border-outline-variant flex items-center gap-3">
        <span class="material-symbols-outlined text-[20px] text-clean" aria-hidden="true">verified</span>
        <p class="font-body text-body-md text-on-surface">No anomalies detected in this production batch.</p>
      </li>`;
    const anomalyCard = `<article class="bg-surface-card rounded-lg border border-outline-variant p-6 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col gap-4">
      <div class="flex items-center justify-between gap-2">
        <h2 class="font-headline text-headline-sm text-on-surface">Anomaly flags for review</h2>
        <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full ${anomalies.length ? 'bg-warning-container text-on-warning-container' : 'bg-clean-container text-on-clean-container'} font-label text-label-md">
          <span class="material-symbols-outlined text-[14px]" aria-hidden="true">${anomalies.length ? 'warning' : 'check_circle'}</span>
          ${anomalies.length} flagged
        </span>
      </div>
      <ul class="flex flex-col gap-3">${anomaliesHtml}</ul>
    </article>`;

    const reinvestHtml = reinvest.length ? reinvest.map((option, idx) => `<li class="p-4 rounded-md bg-surface-container-low/60 border border-outline-variant flex flex-col gap-2">
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div class="flex items-start gap-3 min-w-0">
            <span class="inline-flex items-center justify-center w-8 h-8 rounded-full bg-clean-container text-on-clean-container shrink-0">
              <span class="material-symbols-outlined text-[18px]" aria-hidden="true">trending_up</span>
            </span>
            <div>
              <p class="font-title text-title-md text-on-surface">${esc(option.option)}</p>
              <p class="font-body text-body-sm text-on-surface-variant">${esc(option.expected_impact || '')}</p>
            </div>
          </div>
          <div class="flex flex-col items-end gap-1 shrink-0">
            <span class="font-mono text-mono-md text-on-surface tabular-nums">${inr(option.estimated_cost)} est.</span>
            <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-policy-container text-on-policy-container font-label text-label-md">
              <span class="material-symbols-outlined text-[12px]" aria-hidden="true">pending_actions</span>PROPOSED
            </span>
          </div>
        </div>
        <p class="font-mono text-mono-sm text-on-surface-variant">Triggered by ${num(option.theme_count)} ${esc(option.theme || 'anomaly')} flag${num(option.theme_count) === 1 ? '' : 's'} · Approval on the right records a planning note only — no spend is executed.</p>
      </li>`).join('') : `<li class="p-4 rounded-md bg-surface-container-low border border-outline-variant flex items-center gap-3">
        <span class="material-symbols-outlined text-[20px] text-on-surface-variant" aria-hidden="true">lightbulb</span>
        <p class="font-body text-body-md text-on-surface-variant">No reinvestment options were triggered by this batch's anomalies.</p>
      </li>`;
    const reinvestCard = `<article class="bg-surface-card rounded-lg border border-outline-variant p-6 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col gap-4">
      <div class="flex items-center justify-between gap-2">
        <h2 class="font-headline text-headline-sm text-on-surface">Reinvestment proposals</h2>
        <span class="font-label text-label-md text-on-surface-variant">${reinvest.length} PROPOSED</span>
      </div>
      <ul class="flex flex-col gap-3">${reinvestHtml}</ul>
      <p class="font-body text-body-sm text-on-surface-variant flex items-start gap-1.5 border-t border-outline-variant pt-3">
        <span class="material-symbols-outlined text-[16px] text-on-surface-variant shrink-0 mt-0.5" aria-hidden="true">info</span>
        ${esc(run.disclaimer || 'Decision aid only. Not a guaranteed return.')}
      </p>
    </article>`;

    const actionCards = cards.length ? cards.map(({ key, group, actions: groupActions }) => {
      const meta = prodGroupMeta(key, groupActions, run);
      const proposedInGroup = groupActions.filter((a) => (a.status || 'PROPOSED') === 'PROPOSED');
      const isDecided = decided || proposedInGroup.length === 0;
      const groupDecisions = proposedInGroup.map((a) => state.production.decisions[a.action_key] || 'approved');
      const allApproved = groupDecisions.length > 0 && groupDecisions.every((d) => d === 'approved');
      const allRejected = groupDecisions.length > 0 && groupDecisions.every((d) => d === 'rejected');
      let footer;
      if (isDecided) {
        const chip = prodGroupOutcomeChip(groupActions);
        footer = `<footer class="flex items-center justify-between gap-2">
          <span class="font-body text-body-sm text-on-surface-variant">${groupActions.length} ${plural(groupActions.length, 'action')}</span>
          <span class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full ${chip.cls} font-label text-label-md">
            <span class="material-symbols-outlined text-[13px]" aria-hidden="true">${chip.icon}</span>${chip.label}
          </span>
        </footer>`;
      } else {
        const approveCls = allApproved
          ? 'bg-clean-container text-on-clean-container'
          : 'bg-surface-card text-on-surface-variant border border-outline-variant hover:bg-surface-container-low';
        const rejectCls = allRejected
          ? 'bg-error-container text-on-error-container'
          : 'bg-surface-card text-on-surface-variant border border-outline-variant hover:bg-surface-container-low';
        footer = `<footer class="flex flex-col gap-2">
          <div class="flex items-center gap-2">
            <button type="button" data-prod-group-toggle data-group="${attr(key)}" data-decision="approved" aria-pressed="${allApproved}" class="flex-1 inline-flex items-center justify-center gap-1 px-3 py-1.5 rounded font-label text-label-md cursor-pointer ${approveCls}">
              <span class="material-symbols-outlined text-[15px]" aria-hidden="true">check</span>
              <span>Approve</span>
            </button>
            <button type="button" data-prod-group-toggle data-group="${attr(key)}" data-decision="rejected" aria-pressed="${allRejected}" class="flex-1 inline-flex items-center justify-center gap-1 px-3 py-1.5 rounded font-label text-label-md cursor-pointer ${rejectCls}">
              <span class="material-symbols-outlined text-[15px]" aria-hidden="true">close</span>
              <span>Reject</span>
            </button>
          </div>
          <p class="font-mono text-mono-sm text-on-surface-variant">${esc(groupActions[0].action_key)}</p>
        </footer>`;
      }
      return `<article class="rounded-md border border-outline-variant bg-surface-container-low/40 p-3.5 flex flex-col gap-2.5">
        <header class="flex items-start justify-between gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <span class="material-symbols-outlined text-[18px] ${meta.color} shrink-0" aria-hidden="true">${meta.icon}</span>
            <h3 class="font-title text-title-sm text-on-surface">${esc(meta.title)}</h3>
          </div>
          <span class="font-mono text-mono-sm text-on-surface-variant tabular-nums whitespace-nowrap">${esc(meta.right)}</span>
        </header>
        <p class="font-body text-body-sm text-on-surface-variant">${esc(meta.desc)}</p>
        ${footer}
      </article>`;
    }).join('') : `<p class="font-body text-body-sm text-on-surface-variant">No proposed production actions recorded for this batch.</p>`;

    const panelFooter = decided
      ? `<button type="button" data-nav="report" class="mt-2 w-full inline-flex items-center justify-center gap-2 px-5 py-3 rounded bg-crimson text-on-crimson hover:bg-crimson-hover font-label text-label-lg transition-colors duration-state-change shadow-sm cursor-pointer">
          <span class="material-symbols-outlined text-[18px]" aria-hidden="true">summarize</span>
          View production report
        </button>`
      : `<button type="button" data-prod-open-confirm class="mt-2 w-full inline-flex items-center justify-center gap-2 px-5 py-3 rounded bg-crimson text-on-crimson hover:bg-crimson-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary transition-colors duration-state-change shadow-sm cursor-pointer">
          <span class="material-symbols-outlined text-[18px]" aria-hidden="true">verified_user</span>
          <span class="font-label text-label-lg">Approve selected decisions</span>
        </button>`;

    return `${banner}
      ${summaryCards}
      <div class="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <section class="lg:col-span-8 flex flex-col gap-6">
          ${pnlCard}
          ${docsCard}
          ${anomalyCard}
          ${reinvestCard}
        </section>
        <aside class="lg:col-span-4 lg:sticky lg:top-24 lg:max-h-[calc(100vh-7rem)] lg:overflow-y-auto bg-surface-card rounded-lg border border-outline-variant p-6 shadow-[0_12px_32px_rgba(31,47,87,0.08)] flex flex-col gap-4">
          <div class="flex items-center justify-between border-b border-outline-variant pb-3.5">
            <h2 class="font-headline text-headline-sm text-on-surface">Proposed decisions</h2>
            <span class="font-label text-label-md text-on-surface-variant tabular-nums">${cards.length} grouped</span>
          </div>
          <div class="flex flex-col gap-3">${actionCards}</div>
          ${!decided ? `<p class="font-body text-body-sm text-on-surface-variant flex items-start gap-1.5"><span class="material-symbols-outlined text-[16px] text-primary shrink-0 mt-0.5" aria-hidden="true">lock</span>${proposedLeft} proposed decision${proposedLeft === 1 ? '' : 's'} require${proposedLeft === 1 ? 's' : ''} human sign-off. No journal entries or spend are executed.</p>` : ''}
          ${panelFooter}
        </aside>
      </div>
      <dialog id="prod-confirm-dialog" role="alertdialog" aria-labelledby="prod-confirm-title" class="bg-surface-card rounded-lg border border-outline-variant p-6 w-[calc(100%-2rem)] max-w-lg shadow-[0_12px_32px_rgba(31,47,87,0.14)]">
        <header class="flex items-start justify-between gap-4 mb-4">
          <div class="flex items-center gap-3">
            <span class="inline-flex items-center justify-center w-10 h-10 rounded-full bg-crimson-container text-on-crimson-container shrink-0">
              <span class="material-symbols-outlined text-[20px]" aria-hidden="true">verified_user</span>
            </span>
            <h2 id="prod-confirm-title" class="font-headline text-headline-sm text-on-surface">Confirm production decisions</h2>
          </div>
          <button data-close-prod-dialog type="button" aria-label="Close dialog" class="inline-flex items-center justify-center w-8 h-8 rounded text-on-surface-variant hover:bg-surface-container-low cursor-pointer">
            <span class="material-symbols-outlined text-[18px]" aria-hidden="true">close</span>
          </button>
        </header>
        <div id="prod-confirm-body" class="mb-6 flex flex-col gap-3"></div>
        <footer class="flex flex-wrap items-center justify-end gap-3">
          <button data-close-prod-dialog type="button" class="px-4 py-2 rounded bg-surface-card text-primary border border-outline-variant hover:bg-surface-container-low cursor-pointer">
            <span class="font-label text-label-lg">Cancel</span>
          </button>
          <button data-prod-confirm type="button" class="px-5 py-2 rounded bg-crimson text-on-crimson hover:bg-crimson-hover cursor-pointer inline-flex items-center gap-1.5">
            <span class="material-symbols-outlined text-[18px]" aria-hidden="true">lock_open</span>
            <span class="font-label text-label-lg">Confirm &amp; record</span>
          </button>
        </footer>
      </dialog>`;
  }

  function productionConfirmLines() {
    const run = state.production.run || {};
    const pnl = run.pnl || {};
    const actions = productionActions().filter((a) => (a.status || 'PROPOSED') === 'PROPOSED');
    const approved = actions.filter((a) => state.production.decisions[a.action_key] !== 'rejected');
    const rejected = actions.filter((a) => state.production.decisions[a.action_key] === 'rejected');
    const lineFor = (action) => {
      if (action.group === 'costs') {
        return {
          icon: 'verified_user', color: 'text-primary',
          text: `Approve batch cost baseline ${inr(pnl.total_cost)} for ${run.batch_id} (revenue ${inr(pnl.revenue)}, net ${num(pnl.net_profit) < 0 ? 'loss' : 'profit'} ${inr(pnl.net_profit)})`,
        };
      }
      if (action.group === 'anomaly') {
        return {
          icon: 'warning', color: 'text-warning',
          text: `Acknowledge ${num(run.anomaly_count)} anomaly flag${num(run.anomaly_count) === 1 ? '' : 's'} for human follow-up (no journal entries posted)`,
        };
      }
      if (action.group === 'invest') {
        const payload = action.payload || {};
        return {
          icon: 'trending_up', color: 'text-clean',
          text: `Note '${payload.option || action.label}' (${inr(action.amount)}) as PROPOSED for planning — no spend is executed`,
        };
      }
      return { icon: action.icon || 'pending_actions', color: 'text-primary', text: `${action.label}${num(action.amount) ? ` (${inr(action.amount)})` : ''}` };
    };
    const lines = approved.map((action) => {
      const line = lineFor(action);
      return `<li class="flex items-start gap-2.5 text-on-surface">
        <span class="material-symbols-outlined text-[17px] ${line.color} shrink-0 mt-0.5" aria-hidden="true">${line.icon}</span>
        <span class="font-body text-body-sm">${esc(line.text)}</span>
      </li>`;
    }).join('');
    const rejectedHtml = rejected.length
      ? `<div class="flex items-start gap-2 rounded-md bg-warning-container border border-warning/30 px-3.5 py-2.5 text-on-warning-container">
          <span class="material-symbols-outlined text-[17px] shrink-0 mt-0.5" aria-hidden="true">block</span>
          <p class="font-body text-body-sm">Rejected (will not execute): ${esc(rejected.map((a) => a.label).join(' · '))}</p>
        </div>`
      : '';
    return { lines, rejectedHtml, approvedCount: approved.length, rejectedCount: rejected.length };
  }

  function openProductionConfirmDialog() {
    const dialog = document.getElementById('prod-confirm-dialog');
    const body = document.getElementById('prod-confirm-body');
    if (!dialog || !body) return;
    const { lines, rejectedHtml, approvedCount, rejectedCount } = productionConfirmLines();
    const intro = approvedCount
      ? 'This records your human decision in the production audit trail. Nothing is posted to the ledger, no money moves, and no investment spend is committed:'
      : 'No action groups are selected for approval. Confirming will reject every proposed production decision and close this run without posting entries or recording a baseline:';
    body.innerHTML = `<p class="font-body text-body-md text-on-surface-variant">${esc(intro)}</p>
      ${lines ? `<ul class="bg-surface-container-low rounded-md p-4 flex flex-col gap-2.5 border border-outline-variant">${lines}</ul>` : ''}
      ${rejectedHtml}
      <p class="font-body text-body-sm text-on-surface-variant">${approvedCount} approved · ${rejectedCount} rejected. Status moves to ${approvedCount ? 'REPORTED' : 'REJECTED'}.</p>`;
    dialog.onclick = (event) => {
      if (event.target === dialog) dialog.close();
    };
    if (typeof dialog.showModal === 'function') {
      if (dialog.open) dialog.close();
      dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }
  }

  async function executeProductionApproval() {
    if (state.production.approving) return;
    const dialog = document.getElementById('prod-confirm-dialog');
    const btn = dialog ? dialog.querySelector('[data-prod-confirm]') : null;
    const actions = productionActions().filter((a) => (a.status || 'PROPOSED') === 'PROPOSED');
    const approvedKeys = [];
    const rejectedKeys = [];
    actions.forEach((a) => {
      if (state.production.decisions[a.action_key] === 'rejected') rejectedKeys.push(a.action_key);
      else approvedKeys.push(a.action_key);
    });
    if (!actions.length) {
      showToast('No proposed decisions remain to record.', 'warning');
      return;
    }
    state.production.approving = true;
    if (btn) {
      btn.disabled = true;
      btn.classList.add('opacity-70', 'cursor-not-allowed');
      btn.innerHTML = `<span class="material-symbols-outlined text-[18px] animate-spin" aria-hidden="true">progress_activity</span><span class="font-label text-label-lg">Recording…</span>`;
    }
    try {
      const batchId = state.production.batchId || (state.production.run && state.production.run.batch_id);
      const res = await api(`/api/production/batches/${encodeURIComponent(batchId)}/approve`, {
        method: 'POST',
        body: { approved_keys: approvedKeys, rejected_keys: rejectedKeys },
      });
      if (dialog && dialog.open) dialog.close();
      state.production.approving = false;
      showToast(
        `Production decision recorded: ${(res.executed_keys || []).length} approved, ${(res.rejected_keys || []).length} rejected. Status ${res.status}.`,
        'success'
      );
      await refreshProductionRun(true);
      navigate('report');
    } catch (err) {
      state.production.approving = false;
      if (btn) {
        btn.disabled = false;
        btn.classList.remove('opacity-70', 'cursor-not-allowed');
        btn.innerHTML = `<span class="material-symbols-outlined text-[18px]" aria-hidden="true">lock_open</span><span class="font-label text-label-lg">Confirm &amp; record</span>`;
      }
      showToast(`Production approval failed: ${err.message}`, 'error');
      if (err.status === 400) {
        await refreshProductionRun(true);
        render();
      }
    }
  }

  async function refreshProductionRun(silent) {
    const id = state.production.batchId || (state.production.run && state.production.run.batch_id);
    if (!id) return;
    try {
      const data = await api(`/api/production/batches/${encodeURIComponent(id)}`);
      state.production.run = data;
      state.production.batchId = data.batch_id || id;
      ensureProductionDecisions();
      if (!silent && (state.view === 'approve' || state.view === 'report') && state.mode === 'production') {
        render();
      }
    } catch (err) {
      // Keep the local snapshot if refresh fails (e.g. offline).
    }
  }

  // -------------------------------------------------------------------------
  // Production Audit — Report
  // -------------------------------------------------------------------------

  function prodActionChip(status) {
    if (status === 'EXECUTED') {
      return { cls: 'bg-clean-container text-on-clean-container', icon: 'check_circle', label: 'Approved' };
    }
    if (status === 'REJECTED') {
      return { cls: 'bg-error-container text-on-error-container', icon: 'close', label: 'Rejected' };
    }
    if (status === 'BLOCKED') {
      return { cls: 'bg-warning-container text-on-warning-container', icon: 'block', label: 'Blocked by guard' };
    }
    return { cls: 'bg-surface-container text-on-surface-variant', icon: 'pending_actions', label: 'Pending' };
  }

  function productionReportView() {
    const run = state.production.run;
    if (!run) {
      return `<div class="bg-surface-card rounded-lg border border-outline-variant p-10 text-center flex flex-col items-center gap-3">
        <span class="material-symbols-outlined text-[36px] text-on-surface-variant" aria-hidden="true">summarize</span>
        <h1 class="font-headline text-headline-md text-on-surface">No production report yet</h1>
        <p class="font-body text-body-md text-on-surface-variant">Run a production audit to generate the P&amp;L report.</p>
        <button type="button" data-nav="upload" class="inline-flex items-center gap-2 px-5 py-2.5 rounded bg-crimson text-on-crimson hover:bg-crimson-hover font-label text-label-lg cursor-pointer"><span class="material-symbols-outlined text-[18px]" aria-hidden="true">upload_file</span>Upload production batch</button>
      </div>`;
    }
    const pnl = run.pnl || {};
    const status = run.status || 'AWAITING_APPROVAL';
    const decided = status !== 'AWAITING_APPROVAL';
    const actions = productionActions();
    const anomalies = run.anomalies || [];
    const reinvest = run.reinvestment_options || [];
    const docs = run.categorized_documents || [];
    const summary = run.categorization_summary || {};
    const byCategory = summary.by_category || {};
    const isLoss = Boolean(pnl.is_loss) || num(pnl.net_profit) < 0;
    const executed = actions.filter((a) => a.status === 'EXECUTED');
    const rejectedActs = actions.filter((a) => a.status === 'REJECTED');
    const pendingActs = actions.filter((a) => (a.status || 'PROPOSED') === 'PROPOSED');
    const goodUnits = pnl.good_units !== undefined ? pnl.good_units : run.good_units;
    const producedUnits = pnl.units_produced !== undefined ? pnl.units_produced : run.units_produced;

    const signedDate = formatDateLong(run.decided_at || run.updated_at || run.created_at || new Date().toISOString());
    const headerTitle = decided
      ? (status === 'REJECTED' ? 'Production decisions rejected' : `Production batch reported in ${elapsedLabel(Math.max(num(run.elapsed_ms), 1000))}`)
      : 'Production report draft';
    const iconWrap = decided
      ? (status === 'REJECTED'
        ? `<span class="inline-flex items-center justify-center w-11 h-11 rounded-full bg-error-container text-on-error-container shrink-0"><span class="material-symbols-outlined text-[24px]" aria-hidden="true">block</span></span>`
        : `<span class="inline-flex items-center justify-center w-11 h-11 rounded-full bg-clean-container text-on-clean-container shrink-0"><span class="material-symbols-outlined text-[24px]" aria-hidden="true">verified</span></span>`)
      : `<span class="inline-flex items-center justify-center w-11 h-11 rounded-full bg-policy-container text-on-policy-container shrink-0"><span class="material-symbols-outlined text-[24px]" aria-hidden="true">pending_actions</span></span>`;

    const draftBanner = decided ? '' : `<div role="status" class="bg-policy-container/50 rounded-lg border border-policy/25 px-5 py-3.5 flex flex-wrap items-center justify-between gap-3">
      <div class="flex items-center gap-2.5 text-on-policy-container">
        <span class="material-symbols-outlined text-[18px]" aria-hidden="true">lock</span>
        <p class="font-title text-title-sm">Draft report — no cost baseline, anomaly review or reinvestment note has been recorded yet.</p>
      </div>
      <button type="button" data-nav="approve" class="inline-flex items-center gap-1.5 px-4 py-2 rounded bg-crimson text-on-crimson hover:bg-crimson-hover font-label text-label-md cursor-pointer"><span class="material-symbols-outlined text-[16px]" aria-hidden="true">fact_check</span>Review P&amp;L approval</button>
    </div>`;

    let decisionSentence;
    if (!decided) {
      decisionSentence = `Human sign-off is still pending on ${actions.length} proposed ${plural(actions.length, 'decision')}. No ledger entries were posted and no investment spend was committed.`;
    } else if (status === 'REJECTED') {
      decisionSentence = `The human reviewer rejected ${rejectedActs.length} of ${actions.length} proposed ${plural(actions.length, 'decision', 'decisions')}, so the run was closed as REJECTED without approving the cost baseline${reinvest.length ? ', anomaly acknowledgement or reinvestment notes' : ''}.`;
    } else {
      const parts = [];
      if (executed.some((a) => a.group === 'costs')) parts.push('the batch cost & P&L baseline');
      if (executed.some((a) => a.group === 'anomaly')) parts.push(`${anomalies.length} anomaly ${plural(anomalies.length, 'flag')} for follow-up`);
      const investApproved = executed.filter((a) => a.group === 'invest');
      if (investApproved.length) parts.push(`${investApproved.length} reinvestment ${plural(investApproved.length, 'option')} noted as PROPOSED for planning (no spend executed)`);
      decisionSentence = `The human reviewer approved ${executed.length} of ${actions.length} proposed ${plural(actions.length, 'decision', 'decisions')}${parts.length ? ` — including ${joinList(parts)}` : ''}${rejectedActs.length ? `; ${rejectedActs.length} ${plural(rejectedActs.length, 'decision')} ${rejectedActs.length === 1 ? 'was' : 'were'} rejected` : ''}. The run is recorded as ${status}.`;
    }

    const summaryText = `Batch #${run.batch_id} produced ${num(producedUnits)} units of ${run.product || 'finished goods'} on ${formatDateLong(run.batch_date)} with ${num(run.units_defective)} defective units (${num(goodUnits)} good units). Revenue was ${inrFixed(pnl.revenue)} against total cost ${inrFixed(pnl.total_cost)}, delivering a net ${isLoss ? 'loss' : 'profit'} of ${inrFixed(pnl.net_profit)} at ${esc(pnl.margin_percent)}% margin (${inrFixed(pnl.cost_per_good_unit)} cost per good unit). The Anomaly Detector flagged ${anomalies.length} ${plural(anomalies.length, 'item')}, and the Reinvestment Proposer put forward ${reinvest.length} ${plural(reinvest.length, 'option')} as PROPOSED only. ${decisionSentence}`;

    const metricCards = `<section class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 items-stretch" aria-label="Production report metrics">
      <article class="h-full bg-surface-card rounded-lg border border-outline-variant p-6 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col justify-between gap-3">
        <div class="flex items-center justify-between">
          <span class="font-label text-label-md text-on-surface-variant">${isLoss ? 'Net loss' : 'Net profit'}</span>
          <span class="inline-flex items-center justify-center w-8 h-8 rounded-full ${isLoss ? 'bg-error-container text-on-error-container' : 'bg-clean-container text-on-clean-container'}"><span class="material-symbols-outlined text-[18px]" aria-hidden="true">${isLoss ? 'trending_down' : 'trending_up'}</span></span>
        </div>
        <p class="font-headline text-display-lg-mobile tabular-nums ${isLoss ? 'text-error' : 'text-clean'}">${inr(pnl.net_profit)}</p>
        <span class="font-body text-body-sm text-on-surface-variant">Gross profit ${inr(pnl.gross_profit)}</span>
      </article>
      <article class="h-full bg-surface-card rounded-lg border border-outline-variant p-6 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col justify-between gap-3">
        <div class="flex items-center justify-between">
          <span class="font-label text-label-md text-on-surface-variant">Total cost</span>
          <span class="inline-flex items-center justify-center w-8 h-8 rounded-full bg-primary-container text-on-primary-container"><span class="material-symbols-outlined text-[18px]" aria-hidden="true">payments</span></span>
        </div>
        <p class="font-headline text-display-lg-mobile text-on-surface tabular-nums">${inr(pnl.total_cost)}</p>
        <span class="font-body text-body-sm text-on-surface-variant">Cost/good unit ${inr(pnl.cost_per_good_unit)}</span>
      </article>
      <article class="h-full bg-surface-card rounded-lg border border-outline-variant p-6 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col justify-between gap-3">
        <div class="flex items-center justify-between">
          <span class="font-label text-label-md text-on-surface-variant">Revenue</span>
          <span class="inline-flex items-center justify-center w-8 h-8 rounded-full bg-repeat-container text-on-repeat-container"><span class="material-symbols-outlined text-[18px]" aria-hidden="true">point_of_sale</span></span>
        </div>
        <p class="font-headline text-display-lg-mobile text-on-surface tabular-nums">${inr(pnl.revenue)}</p>
        <span class="font-body text-body-sm text-on-surface-variant">${num(goodUnits)} good units of ${num(producedUnits)}</span>
      </article>
      <article class="h-full bg-surface-card rounded-lg border border-outline-variant p-6 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col justify-between gap-3">
        <div class="flex items-center justify-between">
          <span class="font-label text-label-md text-on-surface-variant">Margin</span>
          <span class="inline-flex items-center justify-center w-8 h-8 rounded-full bg-warning-container text-on-warning-container"><span class="material-symbols-outlined text-[18px]" aria-hidden="true">percent</span></span>
        </div>
        <p class="font-headline text-display-lg-mobile text-on-surface tabular-nums">${esc(pnl.margin_percent)}%</p>
        <span class="font-body text-body-sm text-on-surface-variant">${anomalies.length} anomaly ${plural(anomalies.length, 'flag')} · ${reinvest.length} ${plural(reinvest.length, 'proposal')}</span>
      </article>
    </section>`;

    const breakdownRows = [
      ['Revenue', pnl.revenue, false, ''],
      ['Material cost', pnl.material_cost, false, ''],
      ['Labour cost', pnl.labour_cost, false, 'regular + OT × 1.5'],
      ['Utility cost', pnl.utility_cost, false, 'units × rate + fixed'],
      ['Overhead cost', pnl.overhead_cost, false, ''],
      ['Total cost', pnl.total_cost, true, ''],
      [isLoss ? 'Net loss' : 'Net profit', pnl.net_profit, true, `${pnl.margin_percent}% margin`],
    ].map(([label, value, strong, note]) => `<div class="flex items-center justify-between gap-3 py-2 ${strong ? 'border-t border-outline-variant' : ''}">
        <div class="flex items-center gap-2">
          <span class="font-body text-body-md ${strong ? 'font-semibold text-on-surface' : 'text-on-surface-variant'}">${esc(label)}</span>
          ${note ? `<span class="font-mono text-mono-sm text-on-surface-variant/80">${esc(note)}</span>` : ''}
        </div>
        <span class="font-mono text-mono-md tabular-nums ${label === 'Net profit' ? 'text-clean' : label === 'Net loss' ? 'text-error' : 'text-on-surface'}">${inrFixed(value)}</span>
      </div>`).join('');

    const pnlCard = `<article class="bg-surface-card rounded-lg border border-outline-variant p-6 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col gap-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2 class="font-headline text-headline-sm text-on-surface">P&amp;L breakdown</h2>
        <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-primary-container text-on-primary-container font-label text-label-md">
          <span class="material-symbols-outlined text-[14px]" aria-hidden="true">calculate</span>
          Python Decimal only
        </span>
      </div>
      <div class="flex flex-col divide-y divide-outline-variant/60">${breakdownRows}</div>
    </article>`;

    const decisionsHtml = actions.length ? actions.map((action) => {
      const chip = prodActionChip(action.status || 'PROPOSED');
      let sub = '';
      if (action.group === 'costs') sub = `Total cost ${inr(pnl.total_cost)} · revenue ${inr(pnl.revenue)}`;
      else if (action.group === 'anomaly') sub = `${anomalies.length} ${plural(anomalies.length, 'flag')} acknowledged for follow-up`;
      else if (action.group === 'invest') {
        const payload = action.payload || {};
        sub = `${inr(action.amount)} est. · ${payload.expected_impact || 'decision aid only'} · no spend executed`;
      }
      return `<li class="flex flex-wrap items-start justify-between gap-3 p-4 rounded-md bg-surface-container-low/50 border border-outline-variant">
        <div class="flex items-start gap-3 min-w-0">
          <span class="material-symbols-outlined text-[20px] ${action.group === 'anomaly' ? 'text-warning' : action.group === 'invest' ? 'text-clean' : 'text-primary'} mt-0.5 shrink-0" aria-hidden="true">${esc(action.icon || 'pending_actions')}</span>
          <div class="min-w-0">
            <p class="font-title text-title-sm text-on-surface">${esc(action.label)}</p>
            <p class="font-body text-body-sm text-on-surface-variant mt-0.5">${esc(sub)}</p>
            <p class="font-mono text-mono-sm text-on-surface-variant mt-0.5">${esc(action.action_key)}</p>
          </div>
        </div>
        <span class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full ${chip.cls} font-label text-label-md shrink-0">
          <span class="material-symbols-outlined text-[13px]" aria-hidden="true">${chip.icon}</span>${chip.label}
        </span>
      </li>`;
    }).join('') : `<li class="p-4 rounded-md bg-surface-container-low border border-outline-variant font-body text-body-sm text-on-surface-variant">No proposed decisions recorded for this run.</li>`;

    const decisionsCard = `<article class="bg-surface-card rounded-lg border border-outline-variant p-6 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col gap-4">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2 class="font-headline text-headline-sm text-on-surface">Decisions recorded</h2>
        <span class="font-label text-label-md text-on-surface-variant tabular-nums">${executed.length} approved · ${rejectedActs.length} rejected${pendingActs.length ? ` · ${pendingActs.length} pending` : ''}</span>
      </div>
      <ul class="flex flex-col gap-3">${decisionsHtml}</ul>
    </article>`;

    const categoryRows = Object.keys(byCategory).length
      ? Object.entries(byCategory).map(([cat, count]) => {
        const meta = prodCategoryMeta(cat);
        return `<div class="flex items-center justify-between gap-3">
          <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full ${meta.chip} font-label text-label-md">
            <span class="material-symbols-outlined text-[14px]" aria-hidden="true">${meta.icon}</span>${esc(meta.label)}
          </span>
          <span class="font-mono text-mono-md text-on-surface tabular-nums">${num(count)} ${plural(num(count), 'document')}</span>
        </div>`;
      }).join('')
      : '<p class="font-body text-body-sm text-on-surface-variant">No categorized documents.</p>';

    const logs = Array.isArray(run.audit_log) ? run.audit_log : [];
    const fallbackLogs = (run.activity_log || []).map((l) => ({ created_at: l.ts, message: `${l.agent || 'Production Audit Layer'}: ${l.message || ''}` }));
    const trail = (logs.length ? logs : fallbackLogs).slice(-6);
    const trailHtml = trail.length ? trail.map((entry) => `<li class="flex items-start gap-2.5">
        <span class="font-mono text-mono-sm text-on-surface-variant tabular-nums shrink-0 mt-0.5">${esc(parseTime(entry.created_at || entry.ts))}</span>
        <p class="font-body text-body-sm text-on-surface">${esc(entry.message || '')}</p>
      </li>`).join('') : `<li class="font-body text-body-sm text-on-surface-variant">Decision trail will populate after human sign-off.</li>`;

    return `${draftBanner}
      <div class="flex flex-wrap items-center justify-between gap-4">
        <div class="flex items-center gap-3">
          ${iconWrap}
          <div>
            <h1 class="font-headline text-display-lg-mobile lg:text-display-lg text-on-surface tabular-nums">${esc(headerTitle)}</h1>
            <p class="font-body text-body-md text-on-surface-variant">Batch #${esc(run.batch_id)} · ${esc(run.product || 'Production batch')} · ${decided ? 'Signed off' : 'Draft prepared'} on ${esc(signedDate)}</p>
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-3">
          <button type="button" data-download-prod-csv class="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded bg-surface-card text-primary border border-outline-variant hover:bg-surface-container-low transition-colors duration-state-change cursor-pointer">
            <span class="material-symbols-outlined text-[18px]" aria-hidden="true">download</span>
            <span class="font-label text-label-lg">Download report (CSV)</span>
          </button>
          <button type="button" data-new-batch="production" class="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded bg-crimson text-on-crimson hover:bg-crimson-hover transition-colors duration-state-change shadow-sm cursor-pointer">
            <span class="material-symbols-outlined text-[18px]" aria-hidden="true">add_circle</span>
            <span class="font-label text-label-lg">Run next batch</span>
          </button>
        </div>
      </div>

      ${metricCards}

      <div class="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <section class="lg:col-span-8 flex flex-col gap-6">
          <article class="bg-surface-card rounded-lg border border-outline-variant p-6 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col gap-3">
            <h2 class="font-headline text-headline-sm text-on-surface">Executive summary</h2>
            <p class="font-body text-body-lg text-on-surface-variant text-pretty max-w-prose">${esc(summaryText)}</p>
            ${run.disclaimer ? `<p class="font-mono text-mono-sm text-on-surface-variant border-t border-outline-variant pt-3">${esc(run.disclaimer)}</p>` : ''}
          </article>
          ${pnlCard}
          ${decisionsCard}
        </section>

        <aside class="lg:col-span-4 flex flex-col gap-6">
          <article class="bg-surface-card rounded-lg border border-outline-variant p-5 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col gap-4">
            <div class="flex items-center justify-between gap-2">
              <h2 class="font-title text-title-md text-on-surface">Decision trail</h2>
              <span class="font-mono text-mono-sm text-on-surface-variant">${logs.length} entries</span>
            </div>
            <ul class="flex flex-col gap-3">${trailHtml}</ul>
          </article>
          <article class="bg-surface-card rounded-lg border border-outline-variant p-5 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col gap-3">
            <h2 class="font-title text-title-md text-on-surface">Documents classified</h2>
            <div class="flex flex-col gap-2.5">${categoryRows}</div>
            <p class="font-mono text-mono-sm text-on-surface-variant border-t border-outline-variant pt-3">${docs.length} documents · batch date ${esc(formatDateLong(run.batch_date))}</p>
          </article>
        </aside>
      </div>`;
  }

  function downloadProductionCsv() {
    const run = state.production.run;
    if (!run) return;
    const pnl = run.pnl || {};
    const headers = ['section', 'key', 'label', 'value', 'status_or_detail'];
    const lines = [headers.join(',')];
    const add = (section, key, label, value, detail) => {
      lines.push([section, key, label, value, detail].map(csvEscape).join(','));
    };
    [
      ['revenue', 'Revenue', pnl.revenue],
      ['material_cost', 'Material cost', pnl.material_cost],
      ['labour_cost', 'Labour cost', pnl.labour_cost],
      ['utility_cost', 'Utility cost', pnl.utility_cost],
      ['overhead_cost', 'Overhead cost', pnl.overhead_cost],
      ['total_cost', 'Total cost', pnl.total_cost],
      ['gross_profit', 'Gross profit', pnl.gross_profit],
      ['net_profit', 'Net profit', pnl.net_profit],
      ['margin_percent', 'Margin %', pnl.margin_percent],
      ['cost_per_good_unit', 'Cost per good unit', pnl.cost_per_good_unit],
      ['good_units', 'Good units', pnl.good_units],
      ['units_produced', 'Units produced', pnl.units_produced],
      ['units_defective', 'Units defective', pnl.units_defective],
    ].forEach(([key, label, value]) => add('pnl', key, label, value === undefined || value === null ? '' : value, ''));
    productionActions().forEach((action) => {
      add('action', action.action_key, action.label, action.amount, `${action.group || ''} | ${action.status || 'PROPOSED'}`);
    });
    (run.anomalies || []).forEach((anomaly) => {
      add('anomaly', anomaly.anomaly_id || anomaly.type || '', anomaly.flag || '', '', `${anomaly.severity || ''} | ${anomaly.evidence || ''}`);
    });
    Object.entries(byCategory).forEach(([cat, count]) => {
      add('category', cat, prodCategoryMeta(cat).label, count, 'documents');
    });
    add('batch', run.batch_id, run.product || '', run.status || '', `batch_date=${run.batch_date || ''} | units=${run.units_produced || 0}/${run.units_defective || 0} defective`);
    const blob = new Blob([lines.join('\n') + '\n'], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `production_report_${run.batch_id}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast(`Prepared production_report_${run.batch_id}.csv`, 'success');
  }

  // -------------------------------------------------------------------------
  // Production Audit — Batch Memory (runs, feedback themes, reinvestment)
  // -------------------------------------------------------------------------

  async function loadProductionMemory() {
    const mem = state.production.memory;
    if (!mem.runs) mem.loading = true;
    mem.error = null;
    if (state.mode === 'production' && state.view === 'memory') render();
    try {
      const [runsRes, feedbackRes, investRes, pnlRes] = await Promise.all([
        api('/api/production/runs', { timeout: 20000 }),
        api('/api/feedback/analyze', { method: 'POST', body: {}, timeout: 20000 }),
        api('/api/invest/options', { timeout: 20000 }),
        api('/api/pnl/summary', { timeout: 20000 }),
      ]);
      mem.runs = Array.isArray(runsRes.runs) ? runsRes.runs : [];
      mem.feedback = feedbackRes || {};
      mem.invest = investRes || {};
      mem.pnl = pnlRes || {};
    } catch (err) {
      mem.error = err.message || 'Could not load batch memory.';
    } finally {
      mem.loading = false;
      if (state.mode === 'production' && state.view === 'memory') render();
    }
  }

  async function loadProductionRun(batchId) {
    try {
      const data = await api(`/api/production/batches/${encodeURIComponent(batchId)}`);
      state.production.run = data;
      state.production.batchId = data.batch_id || batchId;
      state.production.decisions = {};
      ensureProductionDecisions();
      state.production.metaForm = {
        batch_id: data.batch_id || batchId,
        product: data.product || state.production.metaForm.product,
        units_produced: data.units_produced !== undefined ? data.units_produced : state.production.metaForm.units_produced,
        units_defective: data.units_defective !== undefined ? data.units_defective : state.production.metaForm.units_defective,
        batch_date: data.batch_date || state.production.metaForm.batch_date,
      };
      state.lastView.production = 'report';
      state.view = 'report';
      scrollToTop();
      render();
    } catch (err) {
      showToast(`Could not open production run ${batchId}: ${err.message}`, 'error');
    }
  }

  function startNewBatch(mode) {
    clearTimers();
    if (mode === 'production') {
      state.production.staged = null;
      state.production.run = null;
      state.production.batchId = null;
      state.production.decisions = {};
      state.production.runError = null;
      state.production.uploadError = null;
      state.production.anim = null;
      state.production.running = false;
      state.production.approving = false;
      state.production.metaForm = {
        batch_id: 'PB-AI-DEMO-001',
        product: 'Eco Notebooks',
        units_produced: 1000,
        units_defective: 50,
        batch_date: '2026-12-10',
      };
    } else {
      state.vendor.staged = null;
      state.vendor.batch = null;
      state.vendor.batchId = null;
      state.vendor.brief = '';
      state.vendor.filter = 'all';
      state.vendor.expanded = new Set();
      state.vendor.expandedInitFor = null;
      state.vendor.decisions = {};
      state.vendor.runError = null;
      state.vendor.uploadError = null;
      state.vendor.anim = null;
      state.vendor.running = false;
      state.vendor.approving = false;
    }
    state.lastView[mode] = 'upload';
    state.view = 'upload';
    scrollToTop();
    render();
    showToast(mode === 'production' ? 'Ready for the next production batch.' : 'Ready for the next vendor invoice batch.', 'info');
  }

  function productionMemoryView() {
    const mem = state.production.memory;
    const backTarget = state.production.run ? 'approve' : 'upload';
    const backLabel = backTarget === 'approve' ? 'Back to P&L Approval' : 'Back to Upload';
    if (mem.loading && !mem.runs) {
      return `<div class="flex flex-col gap-4">
        <div>
          <h1 class="font-headline text-display-lg-mobile lg:text-display-lg text-on-surface">Batch Memory</h1>
          <p class="font-body text-body-md text-on-surface-variant">Loading production runs, feedback themes and reinvestment proposals…</p>
        </div>
        <section class="bg-surface-card rounded-lg border border-outline-variant p-6 flex flex-col gap-3">
          ${skeletonRow()}${skeletonRow()}${skeletonRow()}
        </section>
      </div>`;
    }
    const runs = mem.runs || [];
    const feedback = mem.feedback || {};
    const themes = Array.isArray(feedback.themes) ? feedback.themes : [];
    const invest = mem.invest || {};
    const options = Array.isArray(invest.options) ? invest.options : [];
    const batches = (mem.pnl && Array.isArray(mem.pnl.batches)) ? mem.pnl.batches : [];

    const runRows = runs.length ? runs.map((r) => {
      const loss = Boolean(r.is_loss) || num(r.net_profit) < 0;
      let chipCls = 'bg-surface-container text-on-surface-variant';
      let chipIcon = 'pending_actions';
      if (r.status === 'AWAITING_APPROVAL') { chipCls = 'bg-policy-container text-on-policy-container'; chipIcon = 'pause_circle'; }
      else if (r.status === 'REPORTED') { chipCls = 'bg-clean-container text-on-clean-container'; chipIcon = 'verified'; }
      else if (r.status === 'REJECTED') { chipCls = 'bg-error-container text-on-error-container'; chipIcon = 'block'; }
      return `<tr class="hover:bg-surface-container-low/50 transition-colors duration-state-change">
        <td class="px-4 py-3.5">
          <p class="font-mono text-mono-md text-on-surface">${esc(r.batch_id)}</p>
          <p class="font-body text-body-sm text-on-surface-variant">${esc(r.product || 'Production batch')}</p>
        </td>
        <td class="px-4 py-3.5 font-body text-body-sm text-on-surface-variant whitespace-nowrap">${esc(formatDateTime(r.batch_date))}</td>
        <td class="px-4 py-3.5 font-mono text-mono-sm text-on-surface-variant tabular-nums whitespace-nowrap">${num(r.units_produced)} / ${num(r.units_defective)} def.</td>
        <td class="px-4 py-3.5 font-mono text-mono-sm text-on-surface tabular-nums text-right whitespace-nowrap">${inrFixed(r.revenue)}</td>
        <td class="px-4 py-3.5 font-mono text-mono-sm text-on-surface tabular-nums text-right whitespace-nowrap">${inrFixed(r.total_cost)}</td>
        <td class="px-4 py-3.5 font-mono text-mono-md tabular-nums text-right whitespace-nowrap ${loss ? 'text-error' : 'text-clean'}">${inrFixed(r.net_profit)}</td>
        <td class="px-4 py-3.5 font-mono text-mono-sm text-on-surface-variant tabular-nums text-right whitespace-nowrap">${esc(r.margin_percent)}%</td>
        <td class="px-4 py-3.5 whitespace-nowrap">
          <span class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full ${chipCls} font-label text-label-md">
            <span class="material-symbols-outlined text-[13px]" aria-hidden="true">${chipIcon}</span>${esc(r.status || '—')}
          </span>
        </td>
        <td class="px-4 py-3.5 text-right whitespace-nowrap">
          <button type="button" data-open-prod-run="${attr(r.batch_id)}" class="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-surface-card text-primary border border-outline-variant hover:bg-surface-container-low font-label text-label-md cursor-pointer">
            Open report
            <span class="material-symbols-outlined text-[14px]" aria-hidden="true">arrow_forward</span>
          </button>
        </td>
      </tr>`;
    }).join('') : `<tr><td colspan="9" class="px-5 py-10 text-center">
        <div class="flex flex-col items-center gap-2">
          <span class="material-symbols-outlined text-[30px] text-on-surface-variant" aria-hidden="true">factory</span>
          <p class="font-body text-body-md text-on-surface-variant">No Production AI runs yet. Run a production audit and approve it to populate batch memory.</p>
          <button type="button" data-nav="upload" class="inline-flex items-center gap-1.5 px-4 py-2 rounded bg-crimson text-on-crimson hover:bg-crimson-hover font-label text-label-md cursor-pointer"><span class="material-symbols-outlined text-[16px]" aria-hidden="true">play_arrow</span>Run production audit</button>
        </div>
      </td></tr>`;

    const runsCard = `<section class="bg-surface-card rounded-lg border border-outline-variant shadow-[0_2px_10px_rgba(31,47,87,0.05)] overflow-hidden">
      <div class="p-6 pb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <div class="inline-flex items-center gap-2 mb-2 px-2.5 py-1 rounded-full bg-repeat-container text-on-repeat-container font-label text-label-md">
            <span class="material-symbols-outlined text-[15px]" aria-hidden="true">history</span>
            Batch memory · production AI runs
          </div>
          <h2 class="font-headline text-headline-md text-on-surface">Production run history</h2>
          <p class="font-body text-body-sm text-on-surface-variant">Persisted P&amp;L snapshots from the Production Audit AI layer (${runs.length} ${plural(runs.length, 'run')}).</p>
        </div>
        <button type="button" data-retry-prod-memory class="inline-flex items-center gap-1.5 px-3.5 py-2 rounded bg-surface-card text-primary border border-outline-variant hover:bg-surface-container-low font-label text-label-md cursor-pointer">
          <span class="material-symbols-outlined text-[16px]" aria-hidden="true">refresh</span>Refresh
        </button>
      </div>
      <div class="overflow-x-auto border-t border-outline-variant">
        <table class="w-full text-left border-collapse">
          <thead class="bg-surface-container-low border-b border-outline-variant">
            <tr>
              <th scope="col" class="px-4 py-3 font-label text-label-md text-on-surface-variant">Batch</th>
              <th scope="col" class="px-4 py-3 font-label text-label-md text-on-surface-variant">Date</th>
              <th scope="col" class="px-4 py-3 font-label text-label-md text-on-surface-variant">Units</th>
              <th scope="col" class="px-4 py-3 text-right font-label text-label-md text-on-surface-variant">Revenue</th>
              <th scope="col" class="px-4 py-3 text-right font-label text-label-md text-on-surface-variant">Total cost</th>
              <th scope="col" class="px-4 py-3 text-right font-label text-label-md text-on-surface-variant">Net profit</th>
              <th scope="col" class="px-4 py-3 text-right font-label text-label-md text-on-surface-variant">Margin</th>
              <th scope="col" class="px-4 py-3 font-label text-label-md text-on-surface-variant">Status</th>
              <th scope="col" class="px-4 py-3 text-right font-label text-label-md text-on-surface-variant">Report</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-outline-variant">${runRows}</tbody>
        </table>
      </div>
    </section>`;

    const seededCard = batches.length ? `<section class="flex flex-col gap-3">
        <div class="flex items-center justify-between gap-2">
          <h2 class="font-headline text-headline-md text-on-surface">Seeded batch P&amp;L</h2>
          <span class="font-label text-label-md text-on-surface-variant">${batches.length} batches · Python Decimal</span>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-4">
          ${batches.map((b) => {
            const loss = Boolean(b.is_loss) || num(b.net_profit) < 0;
            return `<article class="bg-surface-card rounded-lg border border-outline-variant p-5 shadow-[0_2px_10px_rgba(31,46,87,0.05)] flex flex-col gap-2">
              <div class="flex items-center justify-between gap-2">
                <span class="font-mono text-mono-sm text-on-surface-variant">${esc(b.batch_id)}</span>
                <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full ${loss ? 'bg-error-container text-on-error-container' : 'bg-clean-container text-on-clean-container'} font-label text-label-md">
                  <span class="material-symbols-outlined text-[12px]" aria-hidden="true">${loss ? 'trending_down' : 'trending_up'}</span>${loss ? 'Loss' : 'Profit'}
                </span>
              </div>
              <p class="font-title text-title-md text-on-surface">${esc(b.product)}</p>
              <p class="font-headline text-headline-md tabular-nums ${loss ? 'text-error' : 'text-clean'}">${inr(b.net_profit)}</p>
              <p class="font-body text-body-sm text-on-surface-variant">Revenue ${inr(b.revenue)} · cost ${inr(b.total_cost)} · margin ${esc(b.margin_percent)}%</p>
              <p class="font-mono text-mono-sm text-on-surface-variant">${num(b.good_units)} good units</p>
            </article>`;
          }).join('')}
        </div>
      </section>` : '';

    const feedbackCard = `<article class="bg-surface-card rounded-lg border border-outline-variant p-6 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col gap-4">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 class="font-headline text-headline-sm text-on-surface">Customer feedback themes</h2>
          <p class="font-body text-body-sm text-on-surface-variant">Counts computed in Python from ${num(feedback.total_feedback)} responses · avg rating ${esc(feedback.average_rating || '0')}/5</p>
        </div>
        ${feedback.dominant_theme ? `<span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-warning-container text-on-warning-container font-label text-label-md">
          <span class="material-symbols-outlined text-[14px]" aria-hidden="true">forum</span>Top: ${esc(feedback.dominant_theme)}
        </span>` : ''}
      </div>
      ${themes.length ? `<ul class="flex flex-col gap-3">
        ${themes.map((t) => `<li class="flex flex-col gap-1.5">
          <div class="flex items-center justify-between gap-2">
            <span class="font-body text-body-md text-on-surface capitalize">${esc(t.theme)}</span>
            <span class="font-mono text-mono-sm text-on-surface-variant tabular-nums">${num(t.count)} ${plural(num(t.count), 'mention')} · ${esc(t.share_percent)}%</span>
          </div>
          <div class="w-full h-2 rounded-full bg-surface-container overflow-hidden">
            <div class="h-full rounded-full bg-primary progress-fill" style="width: ${Math.max(0, Math.min(100, num(t.share_percent)))}%;"></div>
          </div>
        </li>`).join('')}
      </ul>` : `<p class="font-body text-body-sm text-on-surface-variant">No customer feedback recorded yet.</p>`}
    </article>`;

    const investCard = `<article class="bg-surface-card rounded-lg border border-outline-variant p-6 shadow-[0_2px_10px_rgba(31,47,87,0.05)] flex flex-col gap-4">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 class="font-headline text-headline-sm text-on-surface">Ranked reinvestment proposals</h2>
          <p class="font-body text-body-sm text-on-surface-variant">Deterministic Python ranking by feedback theme share and cost · ${options.length} ${plural(options.length, 'option')}</p>
        </div>
        <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-policy-container text-on-policy-container font-label text-label-md">
          <span class="material-symbols-outlined text-[14px]" aria-hidden="true">pending_actions</span>PROPOSED only
        </span>
      </div>
      ${options.length ? `<ul class="flex flex-col gap-3">
        ${options.map((opt) => `<li class="p-4 rounded-md bg-surface-container-low/60 border border-outline-variant flex flex-wrap items-start justify-between gap-3">
          <div class="flex items-start gap-3 min-w-0">
            <span class="inline-flex items-center justify-center w-8 h-8 rounded-full bg-primary text-on-primary font-mono text-mono-sm shrink-0">#${num(opt.rank)}</span>
            <div class="min-w-0">
              <p class="font-title text-title-md text-on-surface">${esc(opt.option)}</p>
              <p class="font-body text-body-sm text-on-surface-variant">${esc(opt.expected_impact || '')}</p>
              <p class="font-mono text-mono-sm text-on-surface-variant mt-1">${opt.matched_theme ? `theme: ${esc(opt.matched_theme)} · ${esc(opt.theme_share_percent)}% share · ` : ''}rank score ${esc(opt.rank_score)}</p>
            </div>
          </div>
          <div class="flex flex-col items-end gap-1 shrink-0">
            <span class="font-mono text-mono-md text-on-surface tabular-nums">${inr(opt.estimated_cost)} est.</span>
            <span class="font-label text-label-md text-policy">PROPOSED</span>
          </div>
        </li>`).join('')}
      </ul>` : `<p class="font-body text-body-sm text-on-surface-variant">No reinvestment proposals available.</p>`}
      <p class="font-body text-body-sm text-on-surface-variant flex items-start gap-1.5 border-t border-outline-variant pt-3">
        <span class="material-symbols-outlined text-[16px] text-on-surface-variant shrink-0 mt-0.5" aria-hidden="true">info</span>
        ${esc(invest.disclaimer || 'Decision aid only. Not a guaranteed return.')}
      </p>
    </article>`;

    return `<div class="flex flex-wrap items-center justify-between gap-4">
        <div>
          <div class="inline-flex items-center gap-2 mb-3 px-2.5 py-1 rounded-full bg-repeat-container text-on-repeat-container font-label text-label-md">
            <span class="material-symbols-outlined text-[15px]" aria-hidden="true">history</span>
            Batch memory · production runs, feedback &amp; reinvestment
          </div>
          <h1 class="font-headline text-display-lg-mobile lg:text-display-lg text-on-surface">Batch Memory</h1>
          <p class="font-body text-body-md text-on-surface-variant">Persisted production P&amp;L runs, customer feedback themes and ranked reinvestment proposals. Proposals are decision aids only.</p>
        </div>
        <button type="button" data-nav="${backTarget}" class="inline-flex items-center gap-2 px-4 py-2 rounded bg-surface-card text-primary border border-outline-variant hover:bg-surface-container-low font-label text-label-lg transition-colors duration-state-change cursor-pointer">
          <span class="material-symbols-outlined text-[18px]" aria-hidden="true">arrow_back</span>
          ${esc(backLabel)}
        </button>
      </div>
      ${mem.error ? errorCard('Batch memory partially unavailable', mem.error, 'data-retry-prod-memory') : ''}
      ${runsCard}
      ${seededCard}
      <div class="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <section class="lg:col-span-5">${feedbackCard}</section>
        <section class="lg:col-span-7">${investCard}</section>
      </div>`;
  }

  // -------------------------------------------------------------------------
  // Event wiring and bootstrap
  // -------------------------------------------------------------------------

  function toggleInvoiceRow(row) {
    const targetId = row.getAttribute('data-target');
    if (!targetId) return;
    const evidence = document.getElementById(targetId);
    if (!evidence) return;
    const willShow = evidence.hasAttribute('hidden');
    if (willShow) evidence.removeAttribute('hidden');
    else evidence.setAttribute('hidden', '');
    const icon = row.querySelector('.expand-icon');
    if (icon) icon.textContent = willShow ? 'expand_more' : 'chevron_right';
    const invoiceId = row.getAttribute('data-expand-id');
    if (invoiceId) {
      if (willShow) state.vendor.expanded.add(invoiceId);
      else state.vendor.expanded.delete(invoiceId);
    }
  }

  function setDropzoneActive(el, active) {
    if (!el) return;
    el.classList.toggle('border-primary', active);
    el.classList.toggle('dropzone-active', active);
  }

  function bindEvents() {
    // ---- Global click delegation ----------------------------------------
    document.addEventListener('click', (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;

      const newBatch = target.closest('[data-new-batch]');
      if (newBatch) {
        event.preventDefault();
        startNewBatch(newBatch.getAttribute('data-new-batch') || state.mode);
        return;
      }

      const nav = target.closest('[data-nav]');
      if (nav) {
        event.preventDefault();
        const view = nav.getAttribute('data-nav');
        if (view === 'memory') {
          navigate('memory');
        } else {
          navigate(view);
        }
        return;
      }

      const modeBtn = target.closest('[data-mode]');
      if (modeBtn) {
        event.preventDefault();
        setMode(modeBtn.getAttribute('data-mode'));
        return;
      }

      if (target.closest('#retry-backend')) {
        refreshBackendStatus();
        if (state.mode === 'vendor' && state.view === 'memory') loadVendors();
        if (state.mode === 'production' && state.view === 'memory') loadProductionMemory();
        return;
      }

      if (target.closest('#toast-close')) {
        hideToast();
        return;
      }

      // ---- Vendor upload ---------------------------------------------------
      if (target.closest('[data-load-vendor-demo]')) {
        loadVendorDemo();
        return;
      }
      if (target.closest('[data-run-vendor-audit]')) {
        runVendorAudit();
        return;
      }

      // ---- Vendor audit ----------------------------------------------------
      if (target.closest('[data-retry-vendor-audit]')) {
        if (state.vendor.batch) {
          state.vendor.runError = null;
          startVendorAuditAnimation();
        } else {
          runVendorAudit();
        }
        return;
      }

      // ---- Vendor approval -------------------------------------------------
      const filterBtn = target.closest('[data-filter]');
      if (filterBtn) {
        state.vendor.filter = filterBtn.getAttribute('data-filter') || 'all';
        render();
        return;
      }
      const invoiceRow = target.closest('[data-invoice-row]');
      if (invoiceRow) {
        toggleInvoiceRow(invoiceRow);
        return;
      }
      const vendorToggle = target.closest('[data-vendor-group-toggle]');
      if (vendorToggle) {
        updateVendorGroupDecision(
          vendorToggle.getAttribute('data-group'),
          vendorToggle.getAttribute('data-decision') || 'approved'
        );
        return;
      }
      if (target.closest('[data-vendor-open-confirm]')) {
        openVendorConfirmDialog();
        return;
      }
      if (target.closest('[data-close-vendor-dialog]')) {
        const dialog = document.getElementById('vendor-confirm-dialog');
        if (dialog) {
          if (typeof dialog.close === 'function' && dialog.open) dialog.close();
          else dialog.removeAttribute('open');
        }
        return;
      }
      if (target.closest('[data-vendor-confirm]')) {
        executeVendorApproval();
        return;
      }

      // ---- Vendor report & memory -----------------------------------------
      if (target.closest('[data-download-vendor-csv]')) {
        downloadVendorCsv();
        return;
      }
      const clearBtn = target.closest('[data-clear-vendor]');
      if (clearBtn) {
        clearVendorFlag(clearBtn.getAttribute('data-clear-vendor'));
        return;
      }
      if (target.closest('[data-retry-vendors]')) {
        state.vendors.list = null;
        loadVendors();
        return;
      }

      // ---- Production upload -----------------------------------------------
      if (target.closest('[data-load-prod-demo]')) {
        loadProductionDemo();
        return;
      }
      if (target.closest('[data-run-prod-audit]')) {
        runProductionAudit();
        return;
      }

      // ---- Production audit ------------------------------------------------
      if (target.closest('[data-retry-prod-audit]')) {
        if (state.production.run) {
          state.production.runError = null;
          startProductionAuditAnimation();
        } else {
          runProductionAudit();
        }
        return;
      }

      // ---- Production approval ---------------------------------------------
      const prodToggle = target.closest('[data-prod-group-toggle]');
      if (prodToggle) {
        updateProductionGroupDecision(
          prodToggle.getAttribute('data-group'),
          prodToggle.getAttribute('data-decision') || 'approved'
        );
        return;
      }
      if (target.closest('[data-prod-open-confirm]')) {
        openProductionConfirmDialog();
        return;
      }
      if (target.closest('[data-close-prod-dialog]')) {
        const dialog = document.getElementById('prod-confirm-dialog');
        if (dialog) {
          if (typeof dialog.close === 'function' && dialog.open) dialog.close();
          else dialog.removeAttribute('open');
        }
        return;
      }
      if (target.closest('[data-prod-confirm]')) {
        executeProductionApproval();
        return;
      }

      // ---- Production report & memory --------------------------------------
      if (target.closest('[data-download-prod-csv]')) {
        downloadProductionCsv();
        return;
      }
      const openRun = target.closest('[data-open-prod-run]');
      if (openRun) {
        loadProductionRun(openRun.getAttribute('data-open-prod-run'));
        return;
      }
      if (target.closest('[data-retry-prod-memory]')) {
        loadProductionMemory();
        return;
      }
    });

    // ---- File inputs -------------------------------------------------------
    document.addEventListener('change', (event) => {
      const target = event.target;
      if (!(target instanceof HTMLInputElement)) return;
      if (target.id === 'vendor-csv-input') {
        const file = target.files && target.files[0];
        if (file) handleVendorFile(file);
        target.value = '';
        return;
      }
      if (target.id === 'prod-docs-input') {
        const file = target.files && target.files[0];
        if (file) handleProductionFile(file);
        target.value = '';
        return;
      }
      if (target.matches('[data-prod-meta]')) {
        collectProductionMeta();
      }
    });

    document.addEventListener('input', (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.matches('[data-prod-meta]')) {
        collectProductionMeta();
      }
    });

    // ---- Drag & drop for both dropzones -----------------------------------
    const findDropzone = (target) => {
      if (!(target instanceof Element)) return null;
      return target.closest('#vendor-dropzone, #prod-dropzone');
    };
    window.addEventListener('dragover', (event) => {
      event.preventDefault();
      const zone = findDropzone(event.target);
      if (zone) setDropzoneActive(zone, true);
    });
    window.addEventListener('dragleave', (event) => {
      const zone = findDropzone(event.target);
      if (zone) setDropzoneActive(zone, false);
    });
    window.addEventListener('drop', (event) => {
      event.preventDefault();
      const zone = findDropzone(event.target);
      if (!zone) return;
      setDropzoneActive(zone, false);
      const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
      if (!file) return;
      if (zone.id === 'vendor-dropzone') handleVendorFile(file);
      else if (zone.id === 'prod-dropzone') handleProductionFile(file);
    });

    // ---- Keyboard shortcuts ------------------------------------------------
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      ['vendor-confirm-dialog', 'prod-confirm-dialog'].forEach((id) => {
        const dialog = document.getElementById(id);
        if (dialog && dialog.hasAttribute('open') && typeof dialog.close === 'function') {
          dialog.close();
        }
      });
    });
  }

  function boot() {
    bindEvents();
    render();
    refreshBackendStatus();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
