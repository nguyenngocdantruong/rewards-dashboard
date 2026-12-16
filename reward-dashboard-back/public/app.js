'use strict';
(() => {
  const {t, translateBackend, getLang, setLang, onLangChange, fmtNumber, fmtDate, fmtTime} = window.I18N;
  const {icon} = window.ICONS;

  const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[ch]));
  const localDate = (value, seconds = false) => value ? new Date(Date.parse(value) - new Date(value).getTimezoneOffset() * 60000).toISOString().slice(0, seconds ? 19 : 16) : '';
  const $ = (sel, root = document) => root.querySelector(sel);

  // Persistent UI preferences
  const PREF_KEY = 'rewards_central_prefs';
  function loadPrefs() {
    try {
      const raw = JSON.parse(localStorage.getItem(PREF_KEY) || '{}');
      return {
        autoRefresh: raw.autoRefresh !== false,
        intervalSec: [10, 15, 30, 60].includes(Number(raw.intervalSec)) ? Number(raw.intervalSec) : 15,
        defaultRange: [7, 30].includes(Number(raw.defaultRange)) ? Number(raw.defaultRange) : 30,
        maskSensitive: Boolean(raw.maskSensitive),
      };
    } catch {
      return {autoRefresh: true, intervalSec: 15, defaultRange: 30, maskSensitive: false};
    }
  }
  function savePrefs() { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)); }

  function maskEmail(value) {
    const str = String(value ?? '');
    if (!prefs.maskSensitive || !str) return str;
    const at = str.indexOf('@');
    if (at < 0) {
      if (str.length <= 2) return '*'.repeat(str.length);
      const keep = Math.min(3, Math.max(1, str.length - 2));
      return str.slice(0, keep) + '*'.repeat(Math.min(5, str.length - keep));
    }
    const local = str.slice(0, at);
    const domain = str.slice(at + 1);
    const keepLocal = local.length <= 1 ? 0 : Math.min(3, Math.max(1, local.length - 1));
    const maskedLocal = local.slice(0, keepLocal) + '*'.repeat(Math.min(5, Math.max(2, local.length - keepLocal)));
    const maskedDomain = domain.split('.').map((part, idx) => {
      if (!part) return '';
      if (part.length === 1) return '*';
      const keep = idx === 0 ? Math.min(2, part.length - 1) : 1;
      return part.slice(0, keep) + '*'.repeat(Math.max(1, part.length - keep));
    }).join('.');
    return `${maskedLocal}@${maskedDomain}`;
  }

  function maskId(value) {
    const str = String(value ?? '');
    if (!prefs.maskSensitive || !str) return str;
    if (str.length <= 6) return str.slice(0, 1) + '*'.repeat(Math.max(2, str.length - 1));
    if (str.length <= 10) return str.slice(0, 2) + '****' + str.slice(-2);
    return str.slice(0, 3) + '******' + str.slice(-3);
  }

  const prefs = loadPrefs();
  let selectedHistoryDays = prefs.defaultRange;
  let activeRoute = 'home';
  let dashboard = null;
  let dashboardError = '';
  let sessionInfo = null;
  let revealIngestToken = false;
  let lastUpdatedAt = null;
  let dashboardLoading = false;
  let refreshTimer = null;

  // Accounts directory UI state
  let accountQuery = '';
  let accountStatusFilter = 'all';
  let accountSortBy = 'points';
  const expandedClusters = new Set();
  const expandedTasks = new Set();

  // Central TOTP & Password state
  let centralTotpPayload = null;
  let centralTotpClockOffsetMs = 0;
  let centralTotpFetching = false;
  let centralTotpTicker = null;
  const revealedPasswords = new Map(); // "clusterId::emailLower" -> plaintext
  const visiblePasswords = new Set();
  const loadingPasswords = new Set();

  function accountCredKey(clusterId, email) {
    return `${clusterId}::${String(email || '').trim().toLowerCase()}`;
  }

  async function copyPlainText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      if (!document.execCommand('copy')) throw new Error('Copy failed');
    } finally {
      document.body.removeChild(ta);
    }
  }

  function formatTotpCode(code) {
    const str = String(code || '');
    return str.length === 6 ? `${str.slice(0, 3)} ${str.slice(3)}` : str;
  }

  function centralTotpRemaining(entry) {
    if (!entry) return 0;
    const period = entry.period || 30;
    const nowMs = Date.now() + centralTotpClockOffsetMs;
    if (entry.expiresAt) return Math.max(0, Math.ceil((entry.expiresAt - nowMs) / 1000));
    return period - (Math.floor(nowMs / 1000) % period);
  }

  async function loadAccountTotps({ updateDom = true } = {}) {
    if (centralTotpFetching) return;
    centralTotpFetching = true;
    try {
      const data = await api('/api/accounts/totp');
      centralTotpPayload = data;
      if (typeof data?.serverTime === 'number') {
        centralTotpClockOffsetMs = data.serverTime - Date.now();
      }
      if (updateDom) updateCentralTotpDom();
    } catch {
      // Ignore transient errors; next tick or dashboard refresh retries.
    } finally {
      centralTotpFetching = false;
    }
  }

  function updateCentralTotpDom() {
    if (activeRoute !== 'accounts' || !centralTotpPayload?.codes) return;
    const host = $('#accountsView');
    if (!host) return;
    let needsRefetch = false;
    host.querySelectorAll('[data-central-totp]').forEach(chip => {
      const key = chip.dataset.centralTotp;
      const entry = centralTotpPayload.codes[key];
      if (!entry) return;
      const remaining = centralTotpRemaining(entry);
      const period = entry.period || 30;
      if (remaining <= 0) needsRefetch = true;
      const pct = Math.max(0, Math.min(100, (remaining / period) * 100));
      const formatted = formatTotpCode(entry.code);
      chip.dataset.totpRaw = entry.code;
      chip.classList.toggle('is-urgent', remaining <= 5);
      const codeEl = chip.querySelector('[data-totp-code]');
      if (codeEl && codeEl.textContent !== formatted) codeEl.textContent = formatted;
      const remEl = chip.querySelector('[data-totp-remaining]');
      const remText = `${remaining}s`;
      if (remEl && remEl.textContent !== remText) {
        remEl.textContent = remText;
        const barEl = chip.querySelector('[data-totp-progress]');
        if (barEl) barEl.style.width = `${pct}%`;
      }
    });
    if (needsRefetch && !centralTotpFetching) {
      loadAccountTotps({ updateDom: true });
    }
  }

  function startCentralTotpTicker() {
    if (centralTotpTicker) return;
    centralTotpTicker = setInterval(() => {
      if (document.visibilityState === 'hidden' || activeRoute !== 'accounts') return;
      if (!centralTotpPayload?.codes) return;
      updateCentralTotpDom();
    }, 250);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && activeRoute === 'accounts') {
        updateCentralTotpDom();
      }
    });
  }

  async function ensureCentralPassword(clusterId, email) {
    const key = accountCredKey(clusterId, email);
    if (revealedPasswords.has(key)) return revealedPasswords.get(key);
    if (loadingPasswords.has(key)) return null;
    loadingPasswords.add(key);
    try {
      const res = await api('/api/accounts/password', {
        method: 'POST',
        body: JSON.stringify({ clusterId, email }),
      });
      if (typeof res?.password === 'string') {
        revealedPasswords.set(key, res.password);
        return res.password;
      }
      return null;
    } catch (err) {
      showNotice(err.message || 'Error', true);
      return null;
    } finally {
      loadingPasswords.delete(key);
    }
  }

  // Cluster editor state
  let editorOpen = false;
  let editorCluster = null;
  let editorCreatedId = '';

  // Cluster share editor state
  let shareClusterId = '';
  let shareableUsers = [];
  let clusterSharesList = [];
  let shareTargetUserId = '';
  let shareAllAccounts = false;
  let shareSelectedEmails = new Set();
  let shareRunAll = false;
  let shareRunnableEmails = new Set();

  // Remote run & SSE state
  const logOptions = new Set();
  const logSessions = new Map();

  class RunLogs extends HTMLElement {
    connectedCallback() {
      this.render();
      const s = logSessions.get(this.dataset.job);
      if (s?.progress && s.status==='live') queueMicrotask(()=>updateJobRows(s));
    }
    updateProgress(session) {
      const el = $('.job-progress',this);
      if (!el) return;
      const p = session.progress;
      const stale = session.status === 'interrupted' ||
        (session.status === 'live' && Date.now()-session.received > 3500);
      const phase = stale ? 'interrupted' : p.phase;
      const seconds = Math.max(0, Math.floor(p.elapsed));
      const duration = [Math.floor(seconds / 3600),Math.floor(seconds/60)%60,seconds%60]
        .map(v=>String(v).padStart(2,'0')).join(':');
      el.className = 'job-progress ' + (['failed','interrupted'].includes(phase) ? 'tone-red' : 'tone-green');
      el.textContent = [t('logs.'+phase), duration, session.progress.completed+'/'+session.targets.length,
        fmtNumber(p.gained,0)+' '+t('accounts.table.points')].join(' · ');
    }
    render() {
      const session = logSessions.get(this.dataset.job);
      if (!session) return this.replaceChildren();
      const progress = session.progress ? `<div class="job-line">
        <strong>${esc(maskEmail(session.targets[0]))}${session.targets.length>1 ? ' +'+(session.targets.length-1) : ''}</strong>
        <span class="job-progress"></span>
        ${session.status==='live' && !['cleanup','cancelled'].includes(session.progress.phase)
          ? `<button type="button" class="button button-small" data-stop-job ${session.stopping?'disabled':''}>${esc(t(session.stopping?'logs.stopping':'logs.stop'))}</button>` : ''}
      </div>` : '';
      this.onclick = async event=>{
        const button = event.target.closest('[data-stop-job]');
        if (!button || !confirm(t('logs.confirmStop'))) return;
        button.disabled = true;
        try {
          await api('/api/commands/'+encodeURIComponent(session.id)+'/cancel',{method:'POST'});
          session.stopping = true;
          button.textContent = t('logs.stopping');
        } catch(e) { showNotice(e.message,'error'); button.disabled = false; }
      };
      if (session.showLogs === false) {
        this.innerHTML = progress;
        this.updateProgress(session);
        return;
      }
      this.innerHTML = progress + `<div class="log-controls">
        <strong>${esc(t('logs.title'))}</strong>
        <span ${session.progress ? 'hidden' : ''} role="status" class="${session.status === 'live' ? 'tone-green' : 'tone-muted'}">${esc(t('logs.' + session.status))}</span>
        <select aria-label="${esc(t('logs.all'))}"><option value="">${esc(t('logs.all'))}</option></select>
        <label><input type="checkbox" ${session.follow ? 'checked' : ''}> ${esc(t('logs.follow'))}</label>
        <button type="button" class="button button-small">${esc(t('logs.clear'))}</button>
      </div><div class="log-lines" tabindex="0" aria-label="${esc(t('logs.title'))}"></div>`;
      $('select', this).onchange = e => {
        session.email = e.target.value;
        this.draw(session);
      };
      $('input', this).onchange = e => {
        session.follow = e.target.checked;
        if (session.follow) this.scrollEnd();
      };
      $('button', this).onclick = () => {
        session.rows = [];
        this.draw(session);
      };
      this.draw(session);
      this.updateProgress(session);
    }
    scrollEnd() {
      const box = $('.log-lines', this);
      if (box) box.scrollTop = box.scrollHeight;
    }
    draw(session, batch) {
      const select = $('select', this);
      const box = $('.log-lines', this);
      const emails = new Set(Array.from(select.options, o => o.value));
      if (session.email && !emails.has(session.email)) {
        select.add(new Option(maskEmail(session.email), session.email, true, true));
        emails.add(session.email);
      }
      if (!batch || !box.children.length) box.replaceChildren();
      const rows = batch || session.rows;
      const html = [];
      for (const row of rows) {
        if (!emails.has(row.email)) {
          select.add(new Option(maskEmail(row.email), row.email));
          emails.add(row.email);
        }
        if (session.email && session.email !== row.email) continue;
        html.push(`<div data-level="${esc(row.level)}"><time>${new Date(row.time).toTimeString().slice(0,8)}</time><b>${esc(row.level.toUpperCase())}</b><span>${esc(maskEmail(row.email))}</span><samp>${esc(row.message)}</samp></div>`);
      }
      box.insertAdjacentHTML('beforeend', html.join(''));
      while (box.childElementCount > 1000) box.firstElementChild.remove();
      if (!box.children.length) box.textContent = t(session.status === 'live' ? 'logs.wait' : 'logs.empty');
      if (session.follow) this.scrollEnd();
    }
  }
  customElements.define('run-logs', RunLogs);

  function panels(clusterId) {
    return [...logSessions.values()].filter(s=>s.clusterId===clusterId)
      .map(s=>`<run-logs data-job="${esc(s.id)}"></run-logs>`).join('');
  }

  const observedAccounts = new Map();
  function paintJobRow(cell,shown,active) {
    const badge = $('.status',cell);
    badge.textContent = t('logs.'+shown);
    badge.className = 'status '+(shown==='ended' ? 'success' : ['failed','interrupted'].includes(shown)?'error':'running');
    cell.closest('tr').querySelectorAll('.central-run-cell input,.central-run-cell button').forEach(control=>{
      control.disabled = active || control.dataset.offline==='1';
    });
  }
  function paintObservers() {
    if (!observedAccounts.size) return;
    document.querySelectorAll('[data-pool-account]').forEach(cell=>{
      const key = accountCredKey(cell.dataset.poolCluster,cell.dataset.poolAccount);
      const record = observedAccounts.get(key);
      if (!record) return;
      const stale = Date.now()-record.time>3500;
      paintJobRow(cell,stale?'interrupted':record.state,record.active && !stale);
      if (!record.active || stale) observedAccounts.delete(key);
    });
  }
  function updateJobRows(session) {
    const stale = session.status==='interrupted' || (session.status==='live' && Date.now()-session.received>3500);
    const phase = stale ? 'interrupted' : session.progress.phase;
    document.querySelectorAll('[data-pool-account]').forEach(cell=>{
      if (cell.dataset.poolCluster!==session.clusterId || !session.targets.includes(cell.dataset.poolAccount)) return;
      const email = cell.dataset.poolAccount;
      const state = session.progress.states?.[email];
      const active = session.status==='live' && !stale;
      const shown = state && state!=='running' ? state : active && phase==='running' && !state ? 'queued' : phase;
      observedAccounts.delete(accountCredKey(session.clusterId,email));
      paintJobRow(cell,shown,active);
    });
  }
  function receiveLogs(packet) {
    const { clusterId, id, status, rows, reset } = packet;
    const previous = logSessions.get(id);
    if (status === 'expired') {
      logSessions.delete(id);
      document.querySelectorAll('run-logs').forEach(el=>{ if (el.dataset.job===id) el.remove(); });
      return;
    }
    const session = previous || {id,clusterId,rows:[],email:'',follow:true};
    if (reset) session.rows = [];
    session.rows.push(...rows);
    if (session.rows.length>1000) session.rows.splice(0,session.rows.length-1000);
    const append = previous && !reset && session.status===status && session.progress?.phase===packet.progress?.phase;
    Object.assign(session,{status,progress:packet.progress,targets:packet.targets,showLogs:packet.showLogs,received:Date.now()});
    logSessions.set(id,session);
    if (session.progress) updateJobRows(session);
    document.querySelectorAll('[data-job-list]').forEach(host=>{
      if (host.dataset.jobList!==clusterId) return;
      const el = [...host.children].find(o=>o.dataset.job===id);
      if (!el) {
        const panel = document.createElement('run-logs');
        panel.dataset.job = id;
        host.append(panel);
      } else if (!append) el.render();
      else {
        if (rows.length && session.showLogs!==false) el.draw(session,rows);
        el.updateProgress(session);
      }
    });
  }
  setInterval(()=>{
    paintObservers();
    document.querySelectorAll('run-logs').forEach(el=>{
      const s = logSessions.get(el.dataset.job);
      if (s?.progress && s.status==='live' && Date.now()-s.received>3500) {
        el.updateProgress(s);
        updateJobRows(s);
      }
    });
  },1000);

  const selectedRunByCluster = new Map(); // clusterId -> Set<emailLower>
  const sendingRunClusters = new Set();
  const pendingOwnCommands = new Set();
  let centralEventSource = null;
  let sseRefreshTimer = null;

  function getSelectedRunSet(clusterId) {
    let set = selectedRunByCluster.get(clusterId);
    if (!set) {
      set = new Set();
      selectedRunByCluster.set(clusterId, set);
    }
    return set;
  }

  async function sendClusterRunCommand(clusterId, { mode, emails = [], clusterName = '' }) {
    if (sendingRunClusters.has(clusterId)) return;
    sendingRunClusters.add(clusterId);
    if (activeRoute === 'accounts') {
      const updated = renderAccountDirectoryHtml();
      const host = $('#accountsView');
      if (host && $('#accDirectory', host)) {
        $('#accDirectory', host).innerHTML = typeof updated === 'string' ? updated : updated.body;
      }
    }
    try {
      const res = await api(`/api/clusters/${encodeURIComponent(clusterId)}/commands`, {
        method: 'POST',
        body: JSON.stringify({ mode, emails, streamLogs: logOptions.has(clusterId) }),
      });
      if (res?.command?.id) pendingOwnCommands.add(res.command.id);
      if (mode === 'selected') getSelectedRunSet(clusterId).clear();
      showNotice(t('accounts.run.queued', { cluster: clusterName || clusterId }));
      await loadDashboard();
    } catch (err) {
      showNotice(err.message || 'Error', 'error');
    } finally {
      sendingRunClusters.delete(clusterId);
      if (activeRoute === 'accounts') {
        const updated = renderAccountDirectoryHtml();
        const host = $('#accountsView');
        if (host && $('#accDirectory', host)) {
          $('#accDirectory', host).innerHTML = typeof updated === 'string' ? updated : updated.body;
        }
      }
    }
  }

  function scheduleSseDashboardRefresh() {
    if (sseRefreshTimer) clearTimeout(sseRefreshTimer);
    sseRefreshTimer = setTimeout(() => {
      sseRefreshTimer = null;
      if (rdmEditorOpen) return;
      loadDashboard();
    }, 250);
  }

  function connectCentralEvents() {
    if (centralEventSource || typeof EventSource === 'undefined') return;
    try {
      const es = new EventSource('/api/events');
      centralEventSource = es;
      es.addEventListener('ready', () => {
        // Rebuild from the server's current, permission-checked replay on reconnect.
        logSessions.clear();
        observedAccounts.clear();
        document.querySelectorAll('run-logs').forEach(el => el.remove());
      });
      es.addEventListener('account-progress',e=>{
        const {clusterId,states,active} = JSON.parse(e.data);
        for (const [email,state] of Object.entries(states)) {
          observedAccounts.set(accountCredKey(clusterId,email),{state,active,time:Date.now()});
        }
        paintObservers();
      });
      es.addEventListener('run-logs', e => receiveLogs(JSON.parse(e.data)));
      es.addEventListener('update', e => {
        let info = null;
        try { info = JSON.parse(e.data || '{}'); } catch {}
        if (info?.reason === 'command-ack' && info.commandId && pendingOwnCommands.has(info.commandId)) {
          pendingOwnCommands.delete(info.commandId);
          if (info.status === 'succeeded' && !info.workerPool) showNotice(t('accounts.run.started'));
          else if (info.status === 'busy') showNotice(t('accounts.run.busyRejected'), 'error');
          else if (info.status === 'failed') showNotice('Remote run failed on cluster.', 'error');
        }
        scheduleSseDashboardRefresh();
      });
      es.onerror = () => {
        for (const session of logSessions.values()) {
          if (session.status === 'live') session.status = 'interrupted';
        }
        document.querySelectorAll('run-logs').forEach(el => el.render());
        if (es.readyState === EventSource.CLOSED) {
          centralEventSource = null;
          setTimeout(connectCentralEvents, 5000);
        }
      };
    } catch {
      centralEventSource = null;
    }
  }

  // Rewards Calendar state (month/year & selected day key YYYY-MM-DD)
  const initNow = new Date();
  let calYear = initNow.getFullYear();
  let calMonth = initNow.getMonth(); // 0..11
  let calSelectedDay = '';

  // Redemption mark inline editor state (shared by Accounts & Rewards pages)
  let rdmEditorOpen = false;
  let rdmDraft = null; // {id?, walletId, rewardId, pointsSpent, redeemedAt, note}

  // Rewards sub-tab ('calendar' | 'wishlist') and wishlist inline editor state
  const WL_CATEGORIES = ['food', 'household', 'tech', 'personal', 'fashion', 'other'];
  let rewardsSubTab = 'calendar';
  let wlCategoryFilter = 'all';
  let wlEditorOpen = false;
  let wlDraft = null; // {id?, name, category, priceMin, priceMax, priority, note, imageUrl, imageData, removeImage}

  // Planner state
  const GROUP_KEY = 'rewards_central_group_id';
  let activeGroupId = localStorage.getItem(GROUP_KEY) || '';
  let allGroupsSummary = null;
  let groupsSummaryError = '';
  let planState = null;
  let planReport = null;
  let planEditing = false;
  let planBusy = false;
  let planRefreshQueued = false;
  let planGeneration = 0;
  let planSaveTimer = null;
  let planStatusMsg = '';
  let planStatusErr = false;

  // Group editor state
  let grpEditorOpen = false;
  let grpDraft = null; // {id?, name, imageUrl, imageData, removeImage}

  function groupQuery() {
    return activeGroupId ? `?groupId=${encodeURIComponent(activeGroupId)}` : '';
  }
  function setActiveGroup(id) {
    if (!id || id === activeGroupId) return;
    activeGroupId = id;
    localStorage.setItem(GROUP_KEY, id);
    planState = null;
    planReport = null;
    rdmEditorOpen = false;
    wlEditorOpen = false;
    grpEditorOpen = false;
    calSelectedDay = '';
    wlCategoryFilter = 'all';
    syncUrlState();
    renderCurrentView();
    loadPlanner();
  }

  async function api(url, options = {}) {
    const response = await fetch(url, {
      cache: 'no-store',
      ...options,
      headers: {'Content-Type': 'application/json', ...(options.headers || {})},
    });
    if (response.status === 401) {
      location.replace('/login');
      throw new Error(t('settings.error.session'));
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(translateBackend(data.error) || `HTTP ${response.status}`);
    return data;
  }

  function showNotice(message, kind = 'success') {
    const el = $('#globalNotice');
    el.textContent = message;
    el.dataset.kind = kind;
    el.hidden = false;
    clearTimeout(showNotice.timer);
    showNotice.timer = setTimeout(() => { el.hidden = true; }, 6000);
  }

  function setConnection(online, errorMsg = '') {
    const box = $('.connection');
    const dot = $('#connectionDot');
    const label = $('#connection');
    const err = $('#globalError');
    const text = online ? t('topbar.receiving') : t('topbar.offline');
    if (box) {
      box.title = text;
      box.setAttribute('aria-label', text);
    }
    if (label) label.textContent = text;
    if (online) {
      dot.classList.remove('offline');
      err.hidden = true;
    } else {
      dot.classList.add('offline');
      if (errorMsg) {
        err.textContent = t('settings.error.load', {msg: errorMsg});
        err.hidden = false;
      }
    }
  }

  function accountStatus(account) {
    const st = String(account.status || '').toLowerCase();
    const out = String(account.lastOutcome || '').toLowerCase();
    if (/running|started|in.progress/.test(st)) return 'running';
    if (/error|fail/.test(st) || (account.lastError && !/success|complete/.test(out))) return 'error';
    if (/success|complete/.test(st) || /success|complete/.test(out)) return 'success';
    return 'other';
  }

  function formatWhen(item) {
    if (item?.day == null) return t('plan.when.unknown');
    const rel = item.day < 1e-7 ? t('plan.when.today') : t('plan.when.afterDays', {days: fmtNumber(item.day)});
    return `${rel} · ${fmtDate(item.at)}`;
  }

  function fmtVnd(val) {
    return `${fmtNumber(val || 0, 0)} đ`;
  }
  function fmtPriceRange(min, max) {
    const a = Number(min) || 0;
    const b = Math.max(a, Number(max) || a);
    return a === b ? fmtVnd(a) : `${fmtNumber(a, 0)} – ${fmtVnd(b)}`;
  }
  function fmtOopBadge(min, max) {
    if (max <= 0) return `<span class="rdm-status is-done">${esc(t('shop.oopZero'))}</span>`;
    return `<span class="rdm-status is-pending">${esc(t('shop.oopAmount', {amount: fmtPriceRange(min, max)}))}</span>`;
  }

  function syncStaticI18n() {
    document.querySelectorAll('[data-i18n]').forEach(el => {
      el.textContent = t(el.dataset.i18n);
    });
    const nav = $('#mainNav');
    if (nav) nav.setAttribute('aria-label', t('nav.aria'));
    document.querySelectorAll('.lang-btn').forEach(btn => {
      btn.setAttribute('aria-pressed', String(btn.dataset.lang === getLang()));
    });
    const titles = {
      home: t('nav.home'),
      accounts: t('nav.accounts'),
      rewards: t('nav.rewards'),
      clusters: t('nav.clusters'),
      settings: t('nav.settings'),
    };
    document.title = `${titles[activeRoute] || t('nav.home')} · Rewards Central`;
  }

  function parseHash() {
    const raw = (location.hash || '#home').replace(/^#/, '');
    const qIdx = raw.indexOf('?');
    const routePart = (qIdx >= 0 ? raw.slice(0, qIdx) : raw).toLowerCase();
    const params = new URLSearchParams(qIdx >= 0 ? raw.slice(qIdx + 1) : '');
    const route = ['home', 'accounts', 'rewards', 'clusters', 'settings'].includes(routePart) ? routePart : 'home';
    return {route, params};
  }

  function resolveRoute() {
    return parseHash().route;
  }

  function syncUrlState(push = false) {
    const params = new URLSearchParams();
    if (activeRoute === 'rewards') {
      if (rewardsSubTab === 'wishlist') params.set('tab', 'wishlist');
      if (rewardsSubTab === 'wishlist' && wlCategoryFilter !== 'all') params.set('cat', wlCategoryFilter);
    }
    if ((activeRoute === 'rewards' || activeRoute === 'accounts' || activeRoute === 'settings') && activeGroupId) {
      params.set('group', activeGroupId);
    }
    const qs = params.toString();
    const nextHash = `#${activeRoute}${qs ? `?${qs}` : ''}`;
    if (location.hash !== nextHash) {
      if (push) location.hash = nextHash;
      else history.replaceState(null, '', nextHash);
    }
  }

  function navigate() {
    const {route, params} = parseHash();
    activeRoute = route;
    if (route === 'rewards') {
      const tab = params.get('tab');
      rewardsSubTab = tab === 'wishlist' ? 'wishlist' : 'calendar';
      const cat = params.get('cat');
      wlCategoryFilter = (cat && WL_CATEGORIES.includes(cat)) ? cat : 'all';
    }
    const urlGroup = params.get('group');
    if (urlGroup && urlGroup !== activeGroupId) {
      activeGroupId = urlGroup;
      localStorage.setItem(GROUP_KEY, urlGroup);
      planState = null;
      planReport = null;
    }
    const views = {
      home: $('#homeView'),
      accounts: $('#accountsView'),
      rewards: $('#rewardsView'),
      clusters: $('#clustersView'),
      settings: $('#settingsView'),
    };
    for (const [key, el] of Object.entries(views)) el.hidden = key !== activeRoute;
    document.querySelectorAll('.central-nav a[data-route]').forEach(link => {
      if (link.dataset.route === activeRoute) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
    syncStaticI18n();
    renderCurrentView();
    if ((activeRoute === 'accounts' || activeRoute === 'rewards' || activeRoute === 'settings' || activeRoute === 'home') && !planState && !planBusy) {
      loadPlanner();
    }
  }

  function renderCurrentView() {
    if (activeRoute === 'home') renderHome();
    else if (activeRoute === 'accounts') renderAccounts();
    else if (activeRoute === 'rewards') renderRewardsPage();
    else if (activeRoute === 'clusters') renderClustersPage();
    else if (activeRoute === 'settings') renderSettings();
  }

  // ── 1. HOME VIEW ────────────────────────────────────────────────────────────
  function renderHistorySvg(history) {
    const rows = (Array.isArray(history) ? history : []).slice(-selectedHistoryDays);
    const values = rows.map(row => row.points != null && Number.isFinite(Number(row.points)) ? Number(row.points) : null);
    const known = values.filter(v => v != null);
    if (!known.length) return `<p class="history-empty">${esc(t('home.history.empty'))}</p>`;
    const width = 840, height = 248, left = 64, right = 30, top = 30, bottom = 36;
    const min = Math.min(...known), max = Math.max(...known);
    const span = Math.max(1, max - min);
    const low = Math.max(0, min - span * 0.14), high = max + span * 0.14 || 1;
    const x = i => left + (rows.length < 2 ? (width - left - right) / 2 : i * (width - left - right) / (rows.length - 1));
    const y = v => top + (high - v) * (height - top - bottom) / (high - low || 1);
    const pts = values.map((v, i) => v == null ? null : {x: x(i), y: y(v), v, day: rows[i].day});
    const linePath = pts.map((pt, i) => !pt ? '' : `${i === 0 || !pts[i - 1] ? 'M' : 'L'}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).filter(Boolean).join(' ');
    const validPts = pts.filter(Boolean);
    const areaPath = validPts.length >= 2
      ? `${linePath} L${validPts[validPts.length - 1].x.toFixed(1)},${(height - bottom).toFixed(1)} L${validPts[0].x.toFixed(1)},${(height - bottom).toFixed(1)} Z`
      : '';
    const lines = [0, 1, 2].map(i => {
      const v = high - (high - low) * i / 2;
      const yy = y(v);
      return `<line class="chart-grid" x1="${left}" y1="${yy}" x2="${width - right}" y2="${yy}"/><text class="chart-label" x="${left - 10}" y="${yy + 4}" text-anchor="end">${esc(fmtNumber(Math.round(v), 0))}</text>`;
    }).join('');
    const step = Math.max(1, Math.ceil(rows.length / 6));
    const labels = rows.map((row, i) => (i % step === 0 || i === rows.length - 1)
      ? `<text class="chart-label" x="${x(i)}" y="${height - 8}" text-anchor="middle">${esc(row.day.slice(5))}</text>` : '').join('');
    const dense = validPts.length > 14;
    const valLabels = validPts.map((pt, idx) => {
      const placeBelow = dense && idx % 2 === 1 && pt.y < height - bottom - 22;
      const ly = placeBelow ? pt.y + 17 : Math.max(13, pt.y - 10);
      const cls = dense ? 'chart-val is-dense' : 'chart-val';
      return `<text class="${cls}" x="${pt.x.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle">${esc(fmtNumber(Math.round(pt.v), 0))}</text>`;
    }).join('');
    const circles = pts.map(pt => !pt ? '' : `<circle class="chart-point" cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="3.8" tabindex="0" aria-label="${esc(pt.day)}: ${fmtNumber(pt.v, 0)}"><title>${esc(pt.day)} · ${fmtNumber(pt.v, 0)}</title></circle>`).join('');
    return `<svg class="point-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(t('home.history.aria', {days: selectedHistoryDays}))}">
      <defs><linearGradient id="chartAreaGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#58a6ff" stop-opacity="0.22"/><stop offset="100%" stop-color="#58a6ff" stop-opacity="0"/></linearGradient></defs>
      ${lines}${areaPath ? `<path class="chart-area" d="${areaPath}"/>` : ''}<path class="chart-line" d="${linePath}"/>${circles}${valLabels}${labels}
    </svg>`;
  }

  function readImageFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      if (!file || !file.type?.startsWith('image/')) return reject(new Error('Chọn tệp ảnh hợp lệ (PNG, JPG, WebP, GIF).'));
      if (file.size > 5 * 1024 * 1024) return reject(new Error('Ảnh quá lớn (tối đa 5MB).'));
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error('Không đọc được ảnh.'));
      reader.readAsDataURL(file);
    });
  }

  function renderGroupAvatar(group, sizeCls = '') {
    if (group?.imageUrl) {
      const dim = sizeCls === 'lg' ? 32 : 22;
      return `<img class="grp-avatar${sizeCls ? ' ' + sizeCls : ''}" src="${esc(group.imageUrl)}" alt="${esc(group.name)}" width="${dim}" height="${dim}">`;
    }
    return `<span class="grp-avatar is-fallback${sizeCls ? ' ' + sizeCls : ''}">${icon('gift', 'tone-blue')}</span>`;
  }

  function renderGroupSwitcherHtml(showManage = false) {
    const groups = planState?.groups || [];
    if (!groups.length) return '';
    const activeId = planState?.groupId || groups[0].id;
    const activeGroup = groups.find(g => g.id === activeId) || groups[0];

    const editorHtml = (showManage && grpEditorOpen && grpDraft) ? `<section class="editor rdm-editor" style="margin-top:12px" aria-labelledby="grpEditorTitle">
      <div class="editor-head">
        <div><h2 id="grpEditorTitle">${icon('gift', 'tone-blue')} <span>${esc(grpDraft.id ? t('group.editor.editTitle') : t('group.editor.createTitle'))}</span></h2></div>
        <button id="grpClose" class="editor-close" type="button" aria-label="Close">×</button>
      </div>
      <form id="grpForm" class="rdm-form">
        <label class="field rdm-note-field">${esc(t('group.field.name'))}
          <input id="grpName" type="text" maxlength="80" required value="${esc(grpDraft.name)}" placeholder="${esc(t('group.field.namePlaceholder'))}">
        </label>
        <div class="field rdm-note-field">
          <span>${esc(t('group.field.image'))}</span>
          <div id="grpDropzone" class="wl-dropzone" role="button" tabindex="0" aria-label="${esc(t('shop.dropzone.hint'))}">
            <input id="grpFileInput" type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden>
            ${(grpDraft.imageData || (grpDraft.imageUrl && !grpDraft.removeImage))
              ? `<div class="wl-preview-wrap">
                  <img class="wl-preview-img" src="${esc(grpDraft.imageData || grpDraft.imageUrl)}" alt="Preview" width="120" height="80">
                  <button id="grpRemoveImg" class="button button-small button-danger" type="button">${icon('trash')}<span>${esc(t('shop.dropzone.remove'))}</span></button>
                </div>`
              : `<div class="wl-drop-empty">${icon('image', 'tone-blue')}<span>${esc(t('shop.dropzone.hint'))}</span></div>`}
          </div>
        </div>
        <div class="editor-actions rdm-actions">
          <button id="grpSubmit" class="button button-primary" type="submit">${icon('check')}<span>${esc(grpDraft.id ? t('group.update') : t('group.save'))}</span></button>
          <button id="grpCancel" class="button" type="button">${esc(t('clusters.editor.cancel'))}</button>
        </div>
      </form>
    </section>` : '';

    return `<div class="group-bar">
      <div class="group-switcher" role="tablist" aria-label="${esc(t('group.switcherAria'))}">
        ${groups.map(g => `<button type="button" class="group-pill" role="tab" data-switch-group="${esc(g.id)}" aria-selected="${g.id === activeId}">
          ${renderGroupAvatar(g)}
          <span class="group-pill-name">${esc(g.name)}</span>
          <span class="group-pill-count">${fmtNumber(g.selectedCount, 0)}</span>
        </button>`).join('')}
      </div>
      ${showManage ? `<div class="group-manage-actions">
        <button id="grpAddBtn" class="button button-small button-primary" type="button">${icon('plus')}<span>${esc(t('group.addBtn'))}</span></button>
        <button id="grpEditBtn" class="button button-small" type="button">${icon('edit')}<span>${esc(t('group.editBtn'))}</span></button>
        ${groups.length > 1 ? `<button id="grpDelBtn" class="button button-small button-danger" type="button" data-del-grp="${esc(activeGroup.id)}" data-del-grp-name="${esc(activeGroup.name)}">${icon('trash')}<span>${esc(t('group.deleteBtn'))}</span></button>` : ''}
      </div>` : ''}
    </div>${editorHtml}`;
  }

  function wireGroupSwitcher(host) {
    host.querySelectorAll('[data-switch-group]').forEach(btn => {
      btn.addEventListener('click', () => setActiveGroup(btn.dataset.switchGroup));
    });
    $('#grpAddBtn', host)?.addEventListener('click', () => {
      grpDraft = {id: '', name: '', imageUrl: null, imageData: null, removeImage: false};
      grpEditorOpen = true;
      renderSettings();
      $('#grpName', host)?.focus();
    });
    $('#grpEditBtn', host)?.addEventListener('click', () => {
      const g = planState?.group;
      if (!g) return;
      grpDraft = {id: g.id, name: g.name, imageUrl: g.imageUrl, imageData: null, removeImage: false};
      grpEditorOpen = true;
      renderSettings();
      $('#grpName', host)?.focus();
    });
    $('#grpDelBtn', host)?.addEventListener('click', async e => {
      const btn = e.currentTarget;
      if (!window.confirm(t('group.confirm.delete', {name: btn.dataset.delGrpName}))) return;
      btn.disabled = true;
      try {
        const res = await api(`/api/reward-plan/groups/${encodeURIComponent(btn.dataset.delGrp)}`, {method: 'DELETE'});
        planState = res.state;
        activeGroupId = planState.groupId;
        localStorage.setItem(GROUP_KEY, activeGroupId);
        showNotice(t('group.notice.deleted'));
        await fetchPlanReport(++planGeneration);
        loadAllGroupsSummary();
        renderSettings();
      } catch (err) { showNotice(err.message, 'error'); btn.disabled = false; }
    });
    $('#grpClose', host)?.addEventListener('click', () => { grpEditorOpen = false; grpDraft = null; renderSettings(); });
    $('#grpCancel', host)?.addEventListener('click', () => { grpEditorOpen = false; grpDraft = null; renderSettings(); });

    const dz = $('#grpDropzone', host);
    const fi = $('#grpFileInput', host);
    if (dz && fi) {
      const handleImg = async file => {
        try {
          grpDraft.imageData = await readImageFileAsDataUrl(file);
          grpDraft.removeImage = false;
          renderSettings();
        } catch (err) { showNotice(err.message, 'error'); }
      };
      dz.addEventListener('click', e => { if (!e.target.closest('#grpRemoveImg')) fi.click(); });
      dz.addEventListener('keydown', e => {
        if ((e.key === 'Enter' || e.key === ' ') && !e.target.closest('#grpRemoveImg')) {
          e.preventDefault();
          fi.click();
        }
      });
      fi.addEventListener('change', () => { if (fi.files?.[0]) handleImg(fi.files[0]); });
      dz.addEventListener('dragover', e => { e.preventDefault(); dz.classList.add('is-drag'); });
      dz.addEventListener('dragleave', () => dz.classList.remove('is-drag'));
      dz.addEventListener('drop', e => { e.preventDefault(); dz.classList.remove('is-drag'); if (e.dataTransfer?.files?.[0]) handleImg(e.dataTransfer.files[0]); });
      $('#grpRemoveImg', host)?.addEventListener('click', e => {
        e.stopPropagation();
        grpDraft.imageData = null;
        grpDraft.imageUrl = null;
        grpDraft.removeImage = true;
        renderSettings();
      });
      $('#grpForm', host).addEventListener('input', () => { if (grpDraft) grpDraft.name = $('#grpName', host).value; });
      $('#grpForm', host).addEventListener('paste', e => {
        for (const item of (e.clipboardData?.items || [])) {
          if (item.type?.startsWith('image/')) {
            e.preventDefault();
            const f = item.getAsFile();
            if (f) handleImg(f);
            return;
          }
        }
      });
      $('#grpForm', host).addEventListener('submit', async e => {
        e.preventDefault();
        const btn = $('#grpSubmit', host);
        btn.disabled = true;
        try {
          const payload = {
            name: $('#grpName', host).value.trim(),
            imageData: grpDraft.imageData || undefined,
            removeImage: grpDraft.removeImage || undefined,
          };
          if (grpDraft.id) {
            const res = await api(`/api/reward-plan/groups/${encodeURIComponent(grpDraft.id)}`, {method: 'PATCH', body: JSON.stringify(payload)});
            planState = res.state;
            showNotice(t('group.notice.updated', {name: res.group.name}));
          } else {
            const res = await api('/api/reward-plan/groups', {method: 'POST', body: JSON.stringify(payload)});
            planState = res.state;
            activeGroupId = planState.groupId;
            localStorage.setItem(GROUP_KEY, activeGroupId);
            showNotice(t('group.notice.created', {name: res.group.name}));
          }
          grpEditorOpen = false;
          grpDraft = null;
          await fetchPlanReport(++planGeneration);
          loadAllGroupsSummary();
          renderSettings();
        } catch (err) { showNotice(err.message, 'error'); btn.disabled = false; }
      });
    }
  }

  function renderHome() {
    const host = $('#homeView');
    if (!dashboard && dashboardError) {
      host.innerHTML = `<div class="page-head">
          <div>
            <h1>${esc(t('home.title'))}</h1>
            <p>${esc(t('home.subtitle'))}</p>
          </div>
        </div>
        <section class="panel">
          <div class="plan-alert">
            <div class="plan-alert-body">${icon('alert', 'tone-red')}<p>${esc(t('home.loadError', {msg: dashboardError}))}</p></div>
            <button id="retryDashboard" class="button button-primary button-small" type="button">${esc(t('common.retry'))}</button>
          </div>
        </section>`;
      $('#retryDashboard', host)?.addEventListener('click', () => { dashboardError = ''; loadDashboard(); loadPlanner(); loadAllGroupsSummary(); });
      return;
    }
    const totals = dashboard?.totals || {clusters: 0, online: 0, offline: 0, accounts: 0, points: 0, todayGains: 0, yesterdayGains: 0, statusCounts: {}};
    const sc = totals.statusCounts || {};
    const totalStatus = (sc.success || 0) + (sc.running || 0) + (sc.error || 0) + (sc.other || 0);
    const seg = key => totalStatus && sc[key] ? `<span class="status-bar-seg ${key}" style="width:${(sc[key] * 100 / totalStatus).toFixed(2)}%"></span>` : '';

    // Next reward card content (shows all reward groups at a glance)
    let nextRewardHtml = `<p class="plan-muted">${esc(t('home.nextReward.loading'))}</p>`;
    if (allGroupsSummary?.groups?.length) {
      nextRewardHtml = `<div class="summary-list">${allGroupsSummary.groups.map(g => {
        if (g.error || !g.next) {
          return `<div class="summary-row">
            <div class="summary-row-main">
              <strong>${renderGroupAvatar(g)}<span>${esc(g.name)}</span></strong>
              <small>${esc(translateBackend(g.error) || t('home.nextReward.empty'))}</small>
            </div>
            <button class="button button-small" type="button" data-home-grp="${esc(g.groupId)}" data-home-dest="settings">${esc(t('home.nextReward.configure'))}</button>
          </div>`;
        }
        const nx = g.next;
        const isPrem = nx.rewardId === 'premium';
        const rewardLabel = isPrem ? t('plan.reward.premium') : t('plan.reward.basic');
        const supText = g.supportPoints > 0
          ? t('home.nextReward.supportNeeded', {points: fmtNumber(g.supportPoints)})
          : t('home.nextReward.noSupport');
        return `<button type="button" class="summary-row summary-row-btn" data-home-grp="${esc(g.groupId)}" data-home-dest="rewards">
          <div class="summary-row-main">
            <strong>${renderGroupAvatar(g)}<span>${esc(g.name)}</span> <span class="reward-badge ${isPrem ? 'is-premium' : 'is-basic'}">${icon(isPrem ? 'crown' : 'gift')}<span>${esc(rewardLabel)}</span></span></strong>
            <small>${esc(maskEmail(nx.account))} · ${esc(nx.clusterName)} · ${esc(fmtDate(nx.at))}</small>
          </div>
          <div class="summary-row-val">${fmtNumber(nx.before)} → ${fmtNumber(nx.after)}<small>${esc(supText)}</small></div>
        </button>`;
      }).join('')}</div>`;
    } else if (groupsSummaryError) {
      nextRewardHtml = `<div class="plan-alert"><div class="plan-alert-body">${icon('alert', 'tone-red')}<p>${esc(t('home.nextReward.error', {msg: groupsSummaryError}))}</p></div><button id="retryGroupsSummary" class="button button-small" type="button">${esc(t('common.retry'))}</button></div>`;
    } else if (planReport?.error) {
      nextRewardHtml = `<div class="plan-alert"><div class="plan-alert-body">${icon('alert', 'tone-amber')}<p>${esc(translateBackend(planReport.error))}</p></div><a class="button button-small" href="#settings">${esc(t('home.nextReward.configure'))}</a></div>`;
    }

    // Cluster health card content
    const pendingCount = dashboard?.pendingClusters?.length || 0;
    const clusters = dashboard?.clusters || [];
    const clusterHealthHtml = `${pendingCount ? `<div class="pending-banner"><span>${icon('alert', 'tone-amber')} ${esc(t('home.clusterHealth.pendingBanner', {count: pendingCount}))}</span><a class="button button-small" href="#clusters">${esc(t('home.clusterHealth.review'))}</a></div>` : ''}
      ${clusters.length ? `<div class="summary-list">${clusters.slice(0, 6).map(c => {
        const accs = Array.isArray(c.payload?.accounts) ? c.payload.accounts : [];
        const pts = accs.reduce((s, a) => s + (Number(a.lastPoints) || 0), 0);
        return `<div class="summary-row">
          <div class="summary-row-main">
            <strong>${esc(c.name)} <span class="online-badge ${c.online ? 'online' : ''}">${esc(c.online ? t('clusters.badge.online') : t('clusters.badge.offline'))}</span></strong>
            <small>${c.lastSeenMinutes == null ? esc(t('accounts.awaitingSnap')) : esc(t('accounts.seenAgo', {mins: fmtNumber(c.lastSeenMinutes, 0)}))}</small>
          </div>
          <div class="summary-row-val">${fmtNumber(pts, 0)}<small>${esc(t('accounts.directory.count', {count: fmtNumber(accs.length, 0)}))}</small></div>
        </div>`;
      }).join('')}</div>` : `<p class="plan-muted">${esc(t('home.clusterHealth.empty'))}</p>`}`;

    host.innerHTML = `<div class="page-head">
        <div>
          <h1>${esc(t('home.title'))}</h1>
          <p>${esc(t('home.subtitle'))}</p>
        </div>
        <div class="page-tools">
          <span class="updated">${lastUpdatedAt ? esc(t('home.updated', {time: fmtTime(lastUpdatedAt)})) : esc(t('home.waiting'))}</span>
          <button id="homeAutoRefresh" class="button" type="button" aria-pressed="${prefs.autoRefresh}">${icon('clock', prefs.autoRefresh ? 'tone-green' : 'tone-muted')}<span>${esc(prefs.autoRefresh ? t('home.autoRefreshOn') : t('home.autoRefreshOff'))}</span></button>
          <button id="homeRefresh" class="button button-primary" type="button">${icon('refresh')}<span>${esc(t('home.refresh'))}</span></button>
        </div>
      </div>

      <div class="metrics" aria-label="KPI">
        <div class="metric" data-tone="blue">
          <div class="metric-head"><span class="metric-label">${esc(t('home.metric.clusters'))}</span>${icon('clusters', 'tone-blue')}</div>
          <strong class="metric-value">${fmtNumber(totals.clusters, 0)}</strong>
          <small class="metric-note">${esc(t('home.metric.clustersNote', {online: fmtNumber(totals.online, 0), offline: fmtNumber(totals.offline, 0)}))}</small>
        </div>
        <div class="metric" data-tone="blue">
          <div class="metric-head"><span class="metric-label">${esc(t('home.metric.accounts'))}</span>${icon('accounts', 'tone-blue')}</div>
          <strong class="metric-value">${fmtNumber(totals.accounts, 0)}</strong>
          <small class="metric-note">${esc(t('home.metric.accountsNote'))}</small>
        </div>
        <div class="metric" data-tone="green">
          <div class="metric-head"><span class="metric-label">${esc(t('home.metric.points'))}</span>${icon('coins', 'tone-green')}</div>
          <strong class="metric-value tone-green">${fmtNumber(totals.points, 0)}</strong>
          <small class="metric-note">${esc(t('home.metric.pointsNote'))}</small>
        </div>
        <div class="metric" data-tone="green">
          <div class="metric-head"><span class="metric-label">${esc(t('home.metric.todayGains'))}</span>${icon('trend', 'tone-green')}</div>
          <strong class="metric-value tone-green">+${fmtNumber(totals.todayGains, 0)}</strong>
          <small class="metric-note">${esc(t('home.metric.todayNote'))}</small>
        </div>
        <div class="metric">
          <div class="metric-head"><span class="metric-label">${esc(t('home.metric.yesterdayGains'))}</span>${icon('calendar', 'tone-muted')}</div>
          <strong class="metric-value">+${fmtNumber(totals.yesterdayGains, 0)}</strong>
          <small class="metric-note">${esc(t('home.metric.yesterdayNote'))}</small>
        </div>
      </div>

      <section class="panel" aria-labelledby="historyTitle">
        <div class="panel-head">
          <h2 id="historyTitle">${icon('chart', 'tone-blue')}<span>${esc(t('home.history.title'))}</span></h2>
          <div class="range-switch" role="group">
            <button class="range-button" type="button" data-days="7" aria-pressed="${selectedHistoryDays === 7}">${esc(t('home.history.days7'))}</button>
            <button class="range-button" type="button" data-days="30" aria-pressed="${selectedHistoryDays === 30}">${esc(t('home.history.days30'))}</button>
          </div>
        </div>
        <div>${renderHistorySvg(dashboard?.pointHistory)}</div>
      </section>

      <section class="panel" aria-labelledby="statusTitle">
        <div class="panel-head">
          <h2 id="statusTitle">${icon('activity', 'tone-green')}<span>${esc(t('home.status.title'))}</span></h2>
          <div class="status-counts">
            <span class="status-count success">${icon('check')}<span>${esc(t('home.status.success'))}</span><b>${fmtNumber(sc.success || 0, 0)}</b></span>
            <span class="status-count running">${icon('clock')}<span>${esc(t('home.status.running'))}</span><b>${fmtNumber(sc.running || 0, 0)}</b></span>
            <span class="status-count error">${icon('alert')}<span>${esc(t('home.status.error'))}</span><b>${fmtNumber(sc.error || 0, 0)}</b></span>
            <span class="status-count"><span>${esc(t('home.status.other'))}</span><b>${fmtNumber(sc.other || 0, 0)}</b></span>
          </div>
        </div>
        <div class="status-bar" aria-hidden="true">${seg('success')}${seg('running')}${seg('error')}${seg('other')}</div>
      </section>

      <div class="home-grid">
        <section class="panel">
          <div class="panel-head">
            <h2>${icon('gift', 'tone-blue')}<span>${esc(t('home.nextReward.title'))}</span></h2>
            <a class="button button-small" href="#rewards">${esc(t('home.nextReward.viewAll'))}</a>
          </div>
          ${nextRewardHtml}
        </section>
        <section class="panel">
          <div class="panel-head">
            <h2>${icon('clusters', 'tone-green')}<span>${esc(t('home.clusterHealth.title'))}</span></h2>
            <a class="button button-small" href="#clusters">${esc(t('home.clusterHealth.manage'))}</a>
          </div>
          ${clusterHealthHtml}
        </section>
      </div>`;

    $('#homeRefresh', host)?.addEventListener('click', () => { loadDashboard(); loadPlanner(); loadAllGroupsSummary(); });
    $('#retryDashboard', host)?.addEventListener('click', () => { loadDashboard(); loadPlanner(); loadAllGroupsSummary(); });
    $('#retryGroupsSummary', host)?.addEventListener('click', () => { groupsSummaryError = ''; renderHome(); loadAllGroupsSummary(); });
    host.querySelectorAll('[data-home-grp]').forEach(el => {
      el.addEventListener('click', () => {
        setActiveGroup(el.dataset.homeGrp);
        location.hash = `#${el.dataset.homeDest || 'rewards'}`;
      });
    });
    $('#homeAutoRefresh', host).addEventListener('click', () => {
      prefs.autoRefresh = !prefs.autoRefresh;
      savePrefs();
      resetRefreshTimer();
      renderHome();
    });
    host.querySelectorAll('.range-button').forEach(btn => {
      btn.addEventListener('click', () => {
        selectedHistoryDays = Number(btn.dataset.days);
        renderHome();
      });
    });
  }

  // ── 2. ACCOUNTS & REWARD SCHEDULE VIEW ──────────────────────────────────────
  function renderPlanSummaryHtml() {
    if (!planReport) return `<p class="plan-muted">${esc(t('plan.loading'))}</p>`;
    if (planReport.error) {
      return `<div class="plan-alert"><div class="plan-alert-body">${icon('alert', 'tone-amber')}<p>${esc(translateBackend(planReport.error))}</p></div><a class="button button-small" href="#settings">${esc(t('accounts.editConfig'))}</a></div>`;
    }
    const r = planReport;
    const supportStr = t('plan.pointsUnit', {points: fmtNumber(r.support.points)});
    const supportTone = r.support.points > 0 ? 'amber' : 'green';
    const supportNote = r.support.events.length
      ? `${r.support.events.map(e => `${t('plan.pointsUnit', {points: fmtNumber(e.points)})} → ${esc(maskEmail(e.account))} (${esc(e.clusterName)}), ${esc(fmtDate(e.at))}`).join('<br>')}${r.support.infinite ? '' : `<br>${esc(t('plan.metric.supportMore', {cycles: r.support.horizonCycles}))}`}`
      : esc(t('plan.metric.supportNone'));
    const premiumTone = r.premiumStart.day !== null ? 'blue' : 'muted';
    const premiumNote = r.premiumStart.day !== null
      ? t('plan.metric.premiumStartNote', {account: maskEmail(r.premiumStart.account), cluster: r.premiumStart.clusterName ? ` (${r.premiumStart.clusterName})` : ''})
      : translateBackend(r.premiumStart.reason);
    const basicTone = r.basicStart.day !== null ? 'green' : 'red';
    const autonomyTone = r.autonomy.permanent ? 'green' : 'red';
    const ratioTone = r.sustainablePremium.ratio === null ? 'red' : r.sustainablePremium.ratio > 0 ? 'blue' : 'muted';
    const ratioVal = r.sustainablePremium.ratio === null
      ? t('plan.metric.sustainableNone')
      : `${t('plan.metric.sustainableVal', {pct: fmtNumber(r.sustainablePremium.ratio * 100)})}${r.sustainablePremium.cyclesPerPremium ? t('plan.metric.sustainableEvery', {cycles: fmtNumber(r.sustainablePremium.cyclesPerPremium)}) : ''}`;
    const nextIsPrem = r.next.rewardId === 'premium';
    const nextLabel = nextIsPrem ? t('plan.reward.premium') : t('plan.reward.basic');

    const item = (label, value, note, iconName, tone) => `<div class="plan-result" data-tone="${tone}">
      <dt>${icon(iconName, `tone-${tone}`)}<span>${esc(label)}</span></dt>
      <dd><strong class="tone-${tone}">${value}</strong>${note ? `<p>${note}</p>` : ''}</dd>
    </div>`;

    return `<div class="plan-context-bar">
        <span class="plan-pill">${icon('wallet', 'tone-blue')}<b>${fmtNumber(r.selectedCount, 0)}</b> ${esc(t('plan.pill.wallets', {count: ''}).trim())}</span>
        <span class="plan-pill">${icon('coins', 'tone-green')}<b>${fmtNumber(r.totalBalance, 0)}</b> ${esc(t('plan.pill.balance', {points: ''}).trim())}</span>
        <span class="plan-pill">${icon('trend', 'tone-green')}<b>+${fmtNumber(r.dailyIncome, 0)}</b> ${esc(t('plan.pill.income', {points: ''}).replace(/^\+/, '').trim())}</span>
      </div>
      <dl class="plan-results">
        ${item(t('plan.metric.basicStart'), esc(formatWhen(r.basicStart)), esc(r.basicStart.reason ? translateBackend(r.basicStart.reason) : t('plan.metric.basicStartNote')), r.basicStart.day !== null ? 'check' : 'alert', basicTone)}
        ${item(t('plan.metric.premiumStart'), esc(formatWhen(r.premiumStart)), esc(premiumNote), 'crown', premiumTone)}
        ${item(r.dueDay > 0 ? t('plan.metric.supportDue') : t('plan.metric.supportNow'), esc(supportStr), supportNote, r.support.points > 0 ? 'alert' : 'shield', supportTone)}
        ${item(t('plan.metric.autonomy'), esc(r.autonomy.permanent ? formatWhen(r.autonomy) : t('plan.metric.autonomyNever')), esc(r.autonomy.permanent ? t('plan.metric.autonomyPermanent') : translateBackend(r.autonomy.reason)), r.autonomy.permanent ? 'infinity' : 'alert', autonomyTone)}
        ${item(t('plan.metric.sustainable'), esc(ratioVal), esc(translateBackend(r.sustainablePremium.reason)), 'percent', ratioTone)}
        ${item(t('plan.metric.next'), `${esc(maskEmail(r.next.account))} <span class="reward-badge ${nextIsPrem ? 'is-premium' : 'is-basic'}">${icon(nextIsPrem ? 'crown' : 'gift')}<span>${esc(nextLabel)}</span></span>`, esc(`${r.next.clusterName} · ${fmtDate(r.next.at)} · ${fmtNumber(r.next.before)} → ${fmtNumber(r.next.after)}${r.next.support ? t('plan.metric.nextSupport', {points: fmtNumber(r.next.support)}) : ''}`), 'arrowRight', nextIsPrem ? 'blue' : 'green')}
      </dl>
      <p class="plan-muted plan-footnote">${esc(t('plan.footnote', {when: r.dueDay > 0 ? t('plan.footnote.atExpiry') : t('plan.footnote.today')}))}</p>`;
  }

  function renderPlanScheduleHtml(limitCycles = null) {
    if (!planReport) return `<p class="plan-muted">${esc(t('plan.loading'))}</p>`;
    if (planReport.error) {
      return `<div class="plan-alert"><div class="plan-alert-body">${icon('alert', 'tone-amber')}<p>${esc(translateBackend(planReport.error))}</p></div><a class="button button-small" href="#settings">${esc(t('accounts.editConfig'))}</a></div>`;
    }
    if (!planReport.transactions?.length) {
      return `<p class="plan-muted">${esc(t('plan.noSchedule'))}</p>`;
    }
    const r = planReport;
    const rows = limitCycles ? r.transactions.slice(0, limitCycles) : r.transactions;
    const shopMap = new Map((r.shopping?.assignments || []).map(a => [a.slot, a]));
    const hasShop = shopMap.size > 0;
    return `<div class="table-wrap" tabindex="0">
        <table>
          <thead><tr>
            <th>${esc(t('plan.col.date'))}</th>
            <th>${esc(t('plan.col.wallet'))}</th>
            <th>${esc(t('plan.col.reward'))}</th>
            <th>${esc(t('plan.col.before'))}</th>
            <th>${esc(t('plan.col.support'))}</th>
            <th>${esc(t('plan.col.cost'))}</th>
            <th>${esc(t('plan.col.after'))}</th>
            ${hasShop ? `<th>${esc(t('shop.suggestCol'))}</th>` : ''}
            <th style="text-align:right">${esc(t('clusters.col.actions'))}</th>
          </tr></thead>
          <tbody>${rows.map((tx, idx) => {
            const isPrem = tx.rewardId === 'premium';
            const label = isPrem ? t('plan.reward.premium') : t('plan.reward.basic');
            const rel = tx.day < 1e-7 ? t('plan.when.today') : t('plan.when.afterDays', {days: fmtNumber(tx.day)});
            const bundle = shopMap.get(idx);
            const shopCell = hasShop ? `<td>${bundle ? `<div class="shop-cell"><strong>${esc(bundle.items.map(i => i.name).join(' + '))}</strong><div class="shop-cell-meta">${fmtOopBadge(bundle.outOfPocketMin, bundle.outOfPocketMax)}</div></div>` : '<span class="tone-muted">—</span>'}</td>` : '';
            return `<tr class="${idx === 0 ? 'is-next' : ''}${isPrem ? ' is-premium-row' : ''}">
              <td class="mono">${esc(fmtDate(tx.at))}<small>${esc(rel)}</small></td>
              <td><strong>${esc(maskEmail(tx.account))}</strong><small>${esc(tx.clusterName)}</small></td>
              <td><span class="reward-badge ${isPrem ? 'is-premium' : 'is-basic'}">${icon(isPrem ? 'crown' : 'gift')}<span>${esc(label)}</span></span></td>
              <td class="mono">${fmtNumber(tx.before)}</td>
              <td class="mono">${tx.support ? `<span class="support-badge">+${fmtNumber(tx.support)}</span>` : '<span class="tone-muted">—</span>'}</td>
              <td class="mono">${fmtNumber(tx.cost)}</td>
              <td class="mono">${fmtNumber(tx.after)}</td>
              ${shopCell}
              <td><div class="row-actions">${renderRedemptionButtons(tx)}</div></td>
            </tr>`;
          }).join('')}</tbody>
        </table>
      </div>`;
  }

  function renderRedemptionButtons(tx) {
    const walletAttr = `data-mark-wallet="${esc(tx.walletId)}"`;
    const mark = `<button class="button button-small" type="button" ${walletAttr} data-mark-reward="${esc(tx.rewardId)}">${icon('check', 'tone-green')}<span>${esc(t('rdm.markBtn'))}</span></button>`;
    const fallback = tx.rewardId === 'premium'
      ? `<button class="button button-small" type="button" ${walletAttr} data-mark-reward="basic">${icon('gift')}<span>${esc(t('rdm.markBasicInstead'))}</span></button>`
      : '';
    return mark + fallback;
  }

  function openRedemptionEditor(draft = {}) {
    const wallets = planState?.wallets || [];
    const cfg = planState?.config || {basicRewardCost: 3000, premiumRewardCost: 5400};
    const rewardId = draft.rewardId === 'premium' ? 'premium' : 'basic';
    const defaultCost = rewardId === 'premium' ? cfg.premiumRewardCost : cfg.basicRewardCost;
    rdmDraft = {
      id: draft.id || '',
      walletId: draft.walletId || wallets.find(w => w.selected)?.id || wallets[0]?.id || '',
      rewardId,
      pointsSpent: draft.pointsSpent ?? defaultCost,
      redeemedAt: draft.redeemedAt || new Date().toISOString(),
      note: draft.note || '',
    };
    rdmEditorOpen = true;
    renderCurrentView();
    const el = $('#rdmPoints');
    if (el) {
      el.closest('.rdm-editor').scrollIntoView({block: 'center'});
      el.focus({preventScroll: true});
      el.select();
    }
  }

  function renderRedemptionEditorHtml() {
    if (!rdmEditorOpen || !rdmDraft) return '';
    const wallets = planState?.wallets || [];
    const isEdit = Boolean(rdmDraft.id);
    const walletOpts = wallets.map(w => {
      const bal = w.balance === null ? t('settings.wallets.noBalance') : fmtNumber(w.balance, 0);
      return `<option value="${esc(w.id)}" ${w.id === rdmDraft.walletId ? 'selected' : ''}>${esc(maskEmail(w.name))} (${esc(w.clusterName)} · ${esc(bal)})</option>`;
    }).join('');

    return `<section class="editor rdm-editor" aria-labelledby="rdmEditorTitle">
      <div class="editor-head">
        <div>
          <h2 id="rdmEditorTitle">${icon('check', 'tone-green')} <span>${esc(isEdit ? t('rdm.editor.editTitle') : t('rdm.editor.createTitle'))}</span></h2>
          <p>${esc(t('rdm.editor.desc'))}</p>
        </div>
        <button id="rdmClose" class="editor-close" type="button" aria-label="Close">×</button>
      </div>
      <form id="rdmForm" class="rdm-form">
        <label class="field">${esc(t('rdm.field.wallet'))}
          <select id="rdmWallet" class="pref-select" required>${walletOpts}</select>
        </label>
        <label class="field">${esc(t('rdm.field.reward'))}
          <select id="rdmReward" class="pref-select">
            <option value="basic" ${rdmDraft.rewardId === 'basic' ? 'selected' : ''}>${esc(t('plan.reward.basic'))}</option>
            <option value="premium" ${rdmDraft.rewardId === 'premium' ? 'selected' : ''}>${esc(t('plan.reward.premium'))}</option>
          </select>
        </label>
        <label class="field">${esc(t('rdm.field.points'))}
          <input id="rdmPoints" type="number" step="1" min="0" max="1000000000" value="${esc(rdmDraft.pointsSpent)}" required>
          <small>${esc(t('rdm.field.pointsHint'))}</small>
        </label>
        <label class="field">${esc(t('rdm.field.redeemedAt'))}
          <input id="rdmAt" type="datetime-local" step="1" value="${localDate(rdmDraft.redeemedAt, true)}" required>
        </label>
        <label class="field rdm-note-field">${esc(t('rdm.field.note'))}
          <input id="rdmNote" type="text" maxlength="200" value="${esc(rdmDraft.note)}" placeholder="${esc(t('rdm.field.notePlaceholder'))}">
        </label>
        <div class="editor-actions rdm-actions">
          <button id="rdmSubmit" class="button button-primary" type="submit">${icon('check')}<span>${esc(isEdit ? t('rdm.update') : t('rdm.save'))}</span></button>
          <button id="rdmCancel" class="button" type="button">${esc(t('clusters.editor.cancel'))}</button>
        </div>
      </form>
    </section>`;
  }

  function wireRedemptionActions(host) {
    $('#rdmClose', host)?.addEventListener('click', () => { rdmEditorOpen = false; rdmDraft = null; renderCurrentView(); });
    $('#rdmCancel', host)?.addEventListener('click', () => { rdmEditorOpen = false; rdmDraft = null; renderCurrentView(); });
    $('#rdmReward', host)?.addEventListener('change', e => {
      const cfg = planState?.config;
      const pts = $('#rdmPoints', host);
      if (cfg && pts) {
        pts.value = e.target.value === 'premium' ? cfg.premiumRewardCost : cfg.basicRewardCost;
      }
    });
    $('#rdmForm', host)?.addEventListener('submit', async e => {
      e.preventDefault();
      const btn = $('#rdmSubmit', host);
      btn.disabled = true;
      try {
        const redeemedAt = $('#rdmAt', host).value;
        const payload = {
          walletId: $('#rdmWallet', host).value,
          rewardId: $('#rdmReward', host).value,
          pointsSpent: Number($('#rdmPoints', host).value),
          redeemedAt: new Date(redeemedAt).getTime() === new Date(localDate(rdmDraft.redeemedAt, true)).getTime()
            ? rdmDraft.redeemedAt
            : new Date(redeemedAt).toISOString(),
          note: $('#rdmNote', host).value.trim(),
        };
        if (rdmDraft?.id) {
          const res = await api(`/api/reward-plan/redemptions/${encodeURIComponent(rdmDraft.id)}`, {method: 'PATCH', body: JSON.stringify(payload)});
          planState = res.state;
          showNotice(t('rdm.notice.updated'));
        } else {
          const res = await api(`/api/reward-plan/redemptions${groupQuery()}`, {method: 'POST', body: JSON.stringify(payload)});
          planState = res.state;
          showNotice(t('rdm.notice.created'));
        }
        rdmEditorOpen = false;
        rdmDraft = null;
        await fetchPlanReport(++planGeneration);
        loadAllGroupsSummary();
        renderCurrentView();
      } catch (err) {
        showNotice(err.message, 'error');
        btn.disabled = false;
      }
    });

    host.querySelectorAll('[data-mark-wallet]').forEach(btn => {
      btn.addEventListener('click', () => {
        openRedemptionEditor({
          walletId: btn.dataset.markWallet,
          rewardId: btn.dataset.markReward,
        });
      });
    });

    host.querySelectorAll('[data-edit-rdm]').forEach(btn => {
      btn.addEventListener('click', () => {
        const list = planState?.redemptions || planReport?.redemptions || [];
        const item = list.find(x => x.id === btn.dataset.editRdm);
        if (item) openRedemptionEditor(item);
      });
    });

    host.querySelectorAll('[data-del-rdm]').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!window.confirm(t('rdm.confirm.delete', {account: maskEmail(btn.dataset.account)}))) return;
        btn.disabled = true;
        try {
          const res = await api(`/api/reward-plan/redemptions/${encodeURIComponent(btn.dataset.delRdm)}`, {method: 'DELETE'});
          planState = res.state;
          showNotice(t('rdm.notice.deleted'));
          await fetchPlanReport(++planGeneration);
          renderCurrentView();
        } catch (err) {
          showNotice(err.message, 'error');
          btn.disabled = false;
        }
      });
    });
  }

  function renderAccountDirectoryHtml() {
    const clusters = dashboard?.clusters || [];
    if (!clusters.length) {
      return `<div class="empty"><strong>${esc(t('accounts.emptyClusters'))}</strong>${esc(t('accounts.emptyClustersDesc'))}</div>`;
    }
    const q = accountQuery.trim().toLowerCase();
    let filteredCount = 0;
    const html = clusters.map(cluster => {
      const payload = cluster.payload || {};
      const allAccs = Array.isArray(payload.accounts) ? payload.accounts : [];
      const accs = allAccs.filter(a => (!q || String(a.email || '').toLowerCase().includes(q)) && (accountStatusFilter === 'all' || accountStatus(a) === accountStatusFilter));
      if ((q || accountStatusFilter !== 'all') && !accs.length) return '';
      filteredCount += accs.length;
      accs.sort((a, b) => accountSortBy === 'lastRun'
        ? (Date.parse(b.lastEndAt || b.lastStartAt || 0) || 0) - (Date.parse(a.lastEndAt || a.lastStartAt || 0) || 0)
        : (Number(b.lastPoints) || 0) - (Number(a.lastPoints) || 0));
      const pts = accs.reduce((s, a) => s + (Number(a.lastPoints) || 0), 0);
      const gains = accs.reduce((s, a) => s + (Number(a.lastGained) || 0), 0);
      const seen = cluster.lastSeenMinutes == null ? t('accounts.awaitingSnap') : t('accounts.seenAgo', {mins: fmtNumber(cluster.lastSeenMinutes, 0)});
      const ver = t('accounts.botVersion', {version: payload.status?.version || t('accounts.versionUnknown')});
      const hasRemote = Boolean(cluster.remoteControl);
      const isBusy = Boolean(cluster.remoteBusy || sendingRunClusters.has(cluster.id));
      const runSelSet = getSelectedRunSet(cluster.id);
      const runnableEmailsInCluster = new Set(
        allAccs.filter(a => a.canRun && a.email).map(a => String(a.email).trim().toLowerCase()),
      );
      for (const em of [...runSelSet]) {
        if (!runnableEmailsInCluster.has(em)) runSelSet.delete(em);
      }
      const rows = accs.map(acc => {
        const kind = accountStatus(acc);
        const acts = Array.isArray(acc.activities) ? acc.activities : [];
        const errMsg = acc.lastError || acc.lastOutcome || acc.status || 'Error';
        const errTip = kind === 'error' ? `<span class="error-detail" tabindex="0" role="img" aria-label="${esc(errMsg)}" title="${esc(errMsg)}" data-error="${esc(errMsg)}">!</span>` : '';
        const tKey = `${cluster.name}:${acc.email || ''}`;
        const emailLower = String(acc.email || '').trim().toLowerCase();
        const credKey = accountCredKey(cluster.id, acc.email);
        const totpEntry = centralTotpPayload?.codes?.[credKey] || null;
        let totpHtml = '—';
        if (totpEntry) {
          const rem = centralTotpRemaining(totpEntry);
          const pct = Math.max(0, Math.min(100, (rem / (totpEntry.period || 30)) * 100));
          totpHtml = `<button type="button" class="central-totp-chip${rem <= 5 ? ' is-urgent' : ''}" data-central-totp="${esc(credKey)}" data-totp-raw="${esc(totpEntry.code)}" title="Click to copy TOTP">
            <span class="central-totp-main">
              <span class="central-totp-code" data-totp-code>${esc(formatTotpCode(totpEntry.code))}</span>
              <span class="central-totp-timer" data-totp-remaining>${rem}s</span>
            </span>
            <span class="central-totp-bar"><span class="central-totp-bar-fill" data-totp-progress style="width:${pct}%"></span></span>
          </button>`;
        } else if (acc.hasTotpSecret) {
          totpHtml = '<span class="plan-muted">…</span>';
        }
        let pwHtml = '—';
        if (acc.hasPassword) {
          const isVis = visiblePasswords.has(credKey);
          const pwVal = revealedPasswords.get(credKey);
          pwHtml = `<span class="central-pw-cell">
            <span class="mono central-pw-val${isVis && pwVal != null ? '' : ' is-masked'}">${isVis && pwVal != null ? esc(pwVal) : '••••••••'}</span>
            <button type="button" class="central-pw-btn" data-toggle-pw="${esc(credKey)}" data-cluster-id="${esc(cluster.id)}" data-email="${esc(acc.email)}" title="${esc(t(isVis ? 'accounts.password.hide' : 'accounts.password.show'))}">${isVis ? '🙈' : '👁'}</button>
            <button type="button" class="central-pw-btn" data-copy-pw="${esc(credKey)}" data-cluster-id="${esc(cluster.id)}" data-email="${esc(acc.email)}" title="${esc(t('accounts.password.copy'))}">📋</button>
          </span>`;
        }
        let runCellHtml = '';
        if (hasRemote) {
          if (acc.canRun) {
            const disabled = !cluster.online || isBusy;
            const title = !cluster.online
              ? t('accounts.run.offline')
              : isBusy
                ? t('accounts.run.busy')
                : t('accounts.run.account');
            runCellHtml = `<td class="central-run-cell">
              ${runnableEmailsInCluster.size > 1 ? `<input type="checkbox" class="central-run-check" data-offline="${cluster.online?0:1}" data-run-select-cluster="${esc(cluster.id)}" value="${esc(emailLower)}" ${runSelSet.has(emailLower) ? 'checked' : ''} ${disabled ? 'disabled' : ''} aria-label="Select ${esc(maskEmail(acc.email))}">` : ''}
              <button type="button" class="button button-small central-run-btn" data-offline="${cluster.online?0:1}" data-run-account-cluster="${esc(cluster.id)}" data-run-cluster-name="${esc(cluster.name)}" data-run-email="${esc(acc.email)}" ${disabled ? 'disabled' : ''} title="${esc(title)}">▶</button>
            </td>`;
          } else {
            runCellHtml = `<td><span class="tone-muted" title="${esc(t('accounts.run.noPerm'))}">—</span></td>`;
          }
        }
        const taskHtml = acts.length
          ? `<details class="tasks" data-task-key="${esc(tKey)}" ${expandedTasks.has(tKey) ? 'open' : ''}><summary>${esc(t('accounts.tasksCount', {count: acts.length}))}</summary><div class="task-list">${acts.map(tk => `<div class="task"><span>${esc(tk.title || tk.activity || 'Task')}</span><b>${esc(tk.status || 'unknown')}${tk.pointsGained != null ? ` · ${fmtNumber(tk.pointsGained, 0)}` : ''}</b></div>`).join('')}</div></details>`
          : '—';
        return `<tr>
          <td><strong>${esc(maskEmail(acc.email))}</strong></td>
          <td class="mono">${fmtNumber(acc.lastPoints, 0)}</td>
          <td class="mono">${acc.lastGained == null ? '—' : `+${fmtNumber(acc.lastGained, 0)}`}</td>
          <td data-pool-cluster="${esc(cluster.id)}" data-pool-account="${esc(emailLower)}"><span class="status ${kind}">${esc(acc.status || 'unknown')}</span>${errTip}</td>
          <td>${totpHtml}</td>
          <td>${pwHtml}</td>
          ${runCellHtml}
          <td>${taskHtml}</td>
          <td class="mono">${esc(fmtDate(acc.lastEndAt))}</td>
        </tr>`;
      }).join('');
      const busyBadge = isBusy
        ? `<span class="central-busy-badge">${esc(cluster.botRunning ? t('accounts.run.running') : t('accounts.run.busy'))}</span>`
        : '';
      const remoteToolbar = hasRemote && (cluster.canRunAll || cluster.canRunAny)
        ? `<div class="central-remote-bar">
            ${payload.capabilities?.liveLogs ? `<label class="log-option"><input type="checkbox" data-log-option="${esc(cluster.id)}" ${logOptions.has(cluster.id) ? 'checked' : ''}> ${esc(t('logs.option'))}</label>` : ''}
            ${cluster.canRunAll ? `<button type="button" class="button button-small button-primary" data-run-cluster-all="${esc(cluster.id)}" data-run-cluster-name="${esc(cluster.name)}" ${(!cluster.online || isBusy) ? 'disabled' : ''} title="${esc(!cluster.online ? t('accounts.run.offline') : isBusy ? t('accounts.run.busy') : t('accounts.run.cluster'))}">▶ ${esc(t('accounts.run.cluster'))}</button>` : ''}
            ${runnableEmailsInCluster.size > 1 ? `<button type="button" class="button button-small" data-run-cluster-selected="${esc(cluster.id)}" data-run-cluster-name="${esc(cluster.name)}" ${(!cluster.online || isBusy || runSelSet.size === 0) ? 'disabled' : ''}>▶ ${esc(t('accounts.run.selected', { count: runSelSet.size }))}</button>` : ''}
            ${isBusy ? `<span class="plan-muted">${esc(t('accounts.run.busy'))}</span>` : ''}
          </div>`
        : '';
      return `<details class="cluster" data-id="${esc(cluster.id)}" ${expandedClusters.has(cluster.id) ? 'open' : ''}>
        <summary>
          <div>
            <div class="cluster-name">${icon('clusters', 'tone-blue')}<span>${esc(cluster.name)}</span><span class="online-badge ${cluster.online ? 'online' : ''}">${esc(cluster.online ? t('clusters.badge.online') : t('clusters.badge.offline'))}</span>${busyBadge}</div>
            <div class="cluster-meta">${esc(seen)} · ${esc(ver)}</div>
          </div>
          <div class="cluster-summary-stats">
            <div class="cluster-stat"><label>${esc(t('accounts.table.account'))}</label><strong>${fmtNumber(accs.length, 0)}</strong></div>
            <div class="cluster-stat"><label>${esc(t('accounts.table.points'))}</label><strong class="tone-green">${fmtNumber(pts, 0)}</strong></div>
            <div class="cluster-stat"><label>${esc(t('accounts.table.lastGain'))}</label><strong>+${fmtNumber(gains, 0)}</strong></div>
          </div>
          <span class="chevron" aria-hidden="true">›</span>
        </summary>
        <div class="cluster-body">
          ${remoteToolbar}
          <div data-job-list="${esc(cluster.id)}">${panels(cluster.id)}</div>
          <div class="table-wrap"><table>
            <thead><tr>
              <th>${esc(t('accounts.table.account'))}</th>
              <th>${esc(t('accounts.table.points'))}</th>
              <th>${esc(t('accounts.table.lastGain'))}</th>
              <th>${esc(t('accounts.table.status'))}</th>
              <th>${esc(t('accounts.table.totp'))}</th>
              <th>${esc(t('accounts.table.password'))}</th>
              ${hasRemote ? `<th>${esc(t('accounts.table.run'))}</th>` : ''}
              <th>${esc(t('accounts.table.tasks'))}</th>
              <th>${esc(t('accounts.table.lastRun'))}</th>
            </tr></thead>
            <tbody>${rows || `<tr><td colspan="${hasRemote ? 9 : 8}">${esc(t('accounts.noAccountsInSnap'))}</td></tr>`}</tbody>
          </table></div>
        </div>
      </details>`;
    }).join('');
    const filterActive = Boolean(q) || accountStatusFilter !== 'all';
    const countLabel = filterActive ? t('accounts.directory.countMatching', {count: fmtNumber(filteredCount, 0)}) : t('accounts.directory.count', {count: fmtNumber(filteredCount, 0)});
    return {
      countLabel,
      body: html || `<div class="empty"><strong>${esc(t('accounts.emptyFilter'))}</strong>${esc(t('accounts.emptyFilterDesc'))}</div>`,
    };
  }

  function renderAccounts() {
    const host = $('#accountsView');
    const dir = renderAccountDirectoryHtml();
    const dirBody = typeof dir === 'string' ? dir : dir.body;
    const dirCount = typeof dir === 'string' ? '' : dir.countLabel;
    const allOpen = (dashboard?.clusters?.length || 0) > 0 && (dashboard.clusters || []).every(c => expandedClusters.has(c.id));
    const duration = planReport?.config?.rewardDurationDays || planState?.config?.rewardDurationDays || 3;
    const windowDays = duration * 10;

    host.innerHTML = `<div class="page-head">
        <div>
          <h1>${esc(t('accounts.title'))}</h1>
          <p>${esc(t('accounts.subtitle', {days: fmtNumber(windowDays, 0)}))}</p>
        </div>
        <div class="page-tools">
          <a class="button button-primary" href="#rewards">${icon('calendar')}<span>${esc(t('accounts.viewCalendar'))}</span></a>
          <button id="accRefresh" class="button" type="button">${icon('refresh')}<span>${esc(t('home.refresh'))}</span></button>
        </div>
      </div>

      ${renderGroupSwitcherHtml(false)}

      <section class="section" style="margin-top:0">
        <div class="section-head">
          <h2 class="section-title">${icon('gift', 'tone-blue section-icon')}<span>${esc(t('accounts.scheduleNextTitle', {days: fmtNumber(windowDays, 0)}))}</span></h2>
        </div>
        <p class="plan-muted" style="margin:-6px 0 14px">${esc(t('accounts.scheduleNextSub', {duration: fmtNumber(duration, 0)}))}</p>
        ${renderRedemptionEditorHtml()}
        <div id="accPlanSchedule">${renderPlanScheduleHtml(10)}</div>
      </section>

      <section class="section">
        <div class="section-head">
          <h2 class="section-title">${icon('accounts', 'tone-green section-icon')}<span>${esc(t('accounts.directory.title'))}</span></h2>
          <span id="accDirCount" class="section-count">${esc(dirCount)}</span>
        </div>
        <div class="data-controls">
          <label class="control-field control-search">${esc(t('accounts.search.label'))}<input id="accSearch" type="search" value="${esc(accountQuery)}" placeholder="${esc(t('accounts.search.placeholder'))}" autocomplete="off"></label>
          <label class="control-field">${esc(t('accounts.filter.label'))}<select id="accFilter">
            <option value="all" ${accountStatusFilter === 'all' ? 'selected' : ''}>${esc(t('accounts.filter.all'))}</option>
            <option value="success" ${accountStatusFilter === 'success' ? 'selected' : ''}>${esc(t('home.status.success'))}</option>
            <option value="running" ${accountStatusFilter === 'running' ? 'selected' : ''}>${esc(t('home.status.running'))}</option>
            <option value="error" ${accountStatusFilter === 'error' ? 'selected' : ''}>${esc(t('home.status.error'))}</option>
            <option value="other" ${accountStatusFilter === 'other' ? 'selected' : ''}>${esc(t('home.status.other'))}</option>
          </select></label>
          <label class="control-field">${esc(t('accounts.sort.label'))}<select id="accSort">
            <option value="points" ${accountSortBy === 'points' ? 'selected' : ''}>${esc(t('accounts.sort.points'))}</option>
            <option value="lastRun" ${accountSortBy === 'lastRun' ? 'selected' : ''}>${esc(t('accounts.sort.lastRun'))}</option>
          </select></label>
          <button id="accToggleAll" class="button" type="button">${esc(allOpen ? t('accounts.collapseAll') : t('accounts.expandAll'))}</button>
        </div>
        <div id="accDirectory" class="cluster-list">${dirBody}</div>
      </section>`;

    $('#accRefresh', host).addEventListener('click', () => { loadDashboard(); loadPlanner(); });
    wireGroupSwitcher(host);
    wireRedemptionActions(host);
    const updateDirOnly = () => {
      const updated = renderAccountDirectoryHtml();
      $('#accDirectory', host).innerHTML = typeof updated === 'string' ? updated : updated.body;
      $('#accDirCount', host).textContent = typeof updated === 'string' ? '' : updated.countLabel;
    };
    $('#accSearch', host).addEventListener('input', e => { accountQuery = e.target.value; updateDirOnly(); });
    $('#accFilter', host).addEventListener('change', e => { accountStatusFilter = e.target.value; updateDirOnly(); });
    $('#accSort', host).addEventListener('change', e => { accountSortBy = e.target.value; updateDirOnly(); });
    $('#accToggleAll', host).addEventListener('click', () => {
      const details = [...host.querySelectorAll('#accDirectory details.cluster')];
      const shouldOpen = !details.every(d => d.open);
      details.forEach(d => {
        d.open = shouldOpen;
        if (shouldOpen) expandedClusters.add(d.dataset.id);
        else expandedClusters.delete(d.dataset.id);
      });
      $('#accToggleAll', host).textContent = shouldOpen ? t('accounts.collapseAll') : t('accounts.expandAll');
    });
    $('#accDirectory', host).addEventListener('click', async e => {
      const totpBtn = e.target.closest('button[data-central-totp]');
      if (totpBtn) {
        const code = totpBtn.dataset.totpRaw || '';
        if (!code) return;
        try {
          await copyPlainText(code);
          totpBtn.classList.add('is-copied');
          setTimeout(() => totpBtn.classList.remove('is-copied'), 1200);
          showNotice(t('accounts.totp.copied', { code }));
        } catch {
          showNotice('Copy failed', true);
        }
        return;
      }
      const togglePwBtn = e.target.closest('button[data-toggle-pw]');
      if (togglePwBtn) {
        const key = togglePwBtn.dataset.togglePw;
        if (visiblePasswords.has(key)) {
          visiblePasswords.delete(key);
          updateDirOnly();
          return;
        }
        const pw = await ensureCentralPassword(togglePwBtn.dataset.clusterId, togglePwBtn.dataset.email);
        if (pw != null) {
          visiblePasswords.add(key);
          updateDirOnly();
        }
        return;
      }
      const copyPwBtn = e.target.closest('button[data-copy-pw]');
      if (copyPwBtn) {
        const email = copyPwBtn.dataset.email;
        const pw = await ensureCentralPassword(copyPwBtn.dataset.clusterId, email);
        if (pw == null) return;
        try {
          await copyPlainText(pw);
          showNotice(t('accounts.password.copied', { email: maskEmail(email) }));
        } catch {
          showNotice('Copy failed', true);
        }
        return;
      }
      const runAccBtn = e.target.closest('button[data-run-account-cluster]');
      if (runAccBtn) {
        await sendClusterRunCommand(runAccBtn.dataset.runAccountCluster, {
          mode: 'single',
          emails: [runAccBtn.dataset.runEmail],
          clusterName: runAccBtn.dataset.runClusterName,
        });
        return;
      }
      const runAllBtn = e.target.closest('button[data-run-cluster-all]');
      if (runAllBtn) {
        await sendClusterRunCommand(runAllBtn.dataset.runClusterAll, {
          mode: 'all',
          clusterName: runAllBtn.dataset.runClusterName,
        });
        return;
      }
      const runSelBtn = e.target.closest('button[data-run-cluster-selected]');
      if (runSelBtn) {
        const cid = runSelBtn.dataset.runClusterSelected;
        const emails = [...getSelectedRunSet(cid)];
        if (!emails.length) return;
        await sendClusterRunCommand(cid, {
          mode: 'selected',
          emails,
          clusterName: runSelBtn.dataset.runClusterName,
        });
      }
    });
    $('#accDirectory', host).addEventListener('change', e => {
      const option = e.target.dataset.logOption;
      if (option) {
        if (e.target.checked) logOptions.add(option);
        else logOptions.delete(option);
        return;
      }
      const cb = e.target.closest('input[data-run-select-cluster]');
      if (!cb) return;
      const cid = cb.dataset.runSelectCluster;
      const set = getSelectedRunSet(cid);
      if (cb.checked) set.add(cb.value);
      else set.delete(cb.value);
      updateDirOnly();
    });
    startCentralTotpTicker();
    if (!centralTotpPayload) loadAccountTotps({ updateDom: false }).then(() => { if (activeRoute === 'accounts') updateDirOnly(); });
    $('#accDirectory', host).addEventListener('toggle', e => {
      const el = e.target;
      if (el.matches('details.cluster')) {
        if (el.open) {
          expandedClusters.add(el.dataset.id);
          el.querySelectorAll('run-logs').forEach(panel=>{ if (logSessions.get(panel.dataset.job)?.follow) panel.scrollEnd(); });
        }
        else expandedClusters.delete(el.dataset.id);
      } else if (el.matches('details.tasks')) {
        if (el.open) expandedTasks.add(el.dataset.taskKey);
        else expandedTasks.delete(el.dataset.taskKey);
      }
    }, true);
  }

  // ── 3. REWARDS CALENDAR VIEW (THROUGH 2030) ─────────────────────────────────
  function localDayKey(dateObj) {
    const y = dateObj.getFullYear();
    const m = String(dateObj.getMonth() + 1).padStart(2, '0');
    const d = String(dateObj.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function renderRewardsPage() {
    const host = $('#rewardsView');
    const nowDate = new Date();
    const minYear = nowDate.getFullYear();
    const maxYear = 2030;
    if (calYear < minYear) { calYear = minYear; calMonth = nowDate.getMonth(); }
    if (calYear > maxYear) { calYear = maxYear; calMonth = 11; }

    // Index both planned transactions, shopping bundles, and recorded redemptions by local YYYY-MM-DD
    const txByDay = new Map();
    const rdmByDay = new Map();
    const shopBySlot = new Map((planReport?.shopping?.assignments || []).map(a => [a.slot, a]));
    const txs = (!planReport?.error && Array.isArray(planReport?.transactions)) ? planReport.transactions : [];
    const rdms = planState?.redemptions || planReport?.redemptions || [];
    const wishlist = planState?.wishlist || planReport?.wishlist || [];
    const pendingWlCount = wishlist.filter(w => w.status !== 'bought').length;
    let totalBasic = 0, totalPremium = 0;
    for (let slot = 0; slot < txs.length; slot++) {
      const tx = txs[slot];
      const key = localDayKey(new Date(tx.at));
      if (!txByDay.has(key)) txByDay.set(key, []);
      txByDay.get(key).push({...tx, _slot: slot, _bundle: shopBySlot.get(slot) || null});
      if (tx.rewardId === 'premium') totalPremium++;
      else totalBasic++;
    }
    for (const rdm of rdms) {
      const key = localDayKey(new Date(rdm.redeemedAt));
      if (!rdmByDay.has(key)) rdmByDay.set(key, []);
      rdmByDay.get(key).push(rdm);
    }

    // Build month calendar matrix (Monday-first)
    const firstOfMonth = new Date(calYear, calMonth, 1);
    const daysInMonth = new Date(calYear, calMonth + 1, 0).getDate();
    const startOffset = (firstOfMonth.getDay() + 6) % 7; // 0=Mon..6=Sun
    const totalCells = Math.ceil((startOffset + daysInMonth) / 7) * 7;
    const todayKey = localDayKey(nowDate);

    let monthBasic = 0, monthPremium = 0, monthSupport = 0;
    const monthEvents = [];
    const cellsHtml = [];

    for (let cell = 0; cell < totalCells; cell++) {
      const dayNum = cell - startOffset + 1;
      if (dayNum < 1 || dayNum > daysInMonth) {
        cellsHtml.push('<div class="cal-cell is-out" aria-hidden="true"></div>');
        continue;
      }
      const dObj = new Date(calYear, calMonth, dayNum);
      const key = localDayKey(dObj);
      const items = txByDay.get(key) || [];
      const marked = rdmByDay.get(key) || [];
      const hasAny = items.length > 0 || marked.length > 0;
      let hasPrem = false, hasBasic = false, hasSup = false, hasMarked = marked.length > 0;
      for (const it of items) {
        if (it.rewardId === 'premium') { monthPremium++; hasPrem = true; }
        else { monthBasic++; hasBasic = true; }
        if (it.support > 0) { monthSupport += it.support; hasSup = true; }
        monthEvents.push({key, dayNum, tx: it});
      }
      const isToday = key === todayKey;
      const isSelected = key === calSelectedDay;
      const cls = [
        'cal-cell',
        hasAny ? 'has-event' : '',
        hasPrem ? 'has-premium' : hasBasic ? 'has-basic' : '',
        isToday ? 'is-today' : '',
        isSelected ? 'is-selected' : '',
      ].filter(Boolean).join(' ');

      const markedDesktop = marked.map(rdm => `<span class="cal-event is-done">
          ${icon('check')}
          <span class="cal-event-acc">${esc(maskEmail(rdm.account))}</span>
        </span>`).join('');

      const eventsDesktop = items.map(it => {
        const isP = it.rewardId === 'premium';
        return `<span class="cal-event ${isP ? 'is-premium' : 'is-basic'}">
          ${icon(isP ? 'crown' : 'gift')}
          <span class="cal-event-acc">${esc(maskEmail(it.account))}</span>
          ${it.support ? `<span class="cal-event-sup">+${fmtNumber(it.support, 0)}</span>` : ''}
        </span>`;
      }).join('');

      const dotsMobile = hasAny ? `<span class="cal-dots" aria-hidden="true">
        ${hasMarked ? '<span class="cal-dot is-done"></span>' : ''}
        ${hasBasic ? '<span class="cal-dot is-basic"></span>' : ''}
        ${hasPrem ? '<span class="cal-dot is-premium"></span>' : ''}
        ${hasSup ? '<span class="cal-dot is-support"></span>' : ''}
      </span>` : '';

      cellsHtml.push(`<button type="button" class="${cls}" data-cal-day="${key}" ${hasAny ? '' : 'tabindex="-1"'}>
        <span class="cal-day-num">${dayNum}</span>
        <span class="cal-events-wrap">${markedDesktop}${eventsDesktop}</span>
        ${dotsMobile}
      </button>`);
    }

    // Selected day detail panel (both recorded redemptions and planned slots)
    const selectedItems = calSelectedDay ? (txByDay.get(calSelectedDay) || []) : [];
    const selectedMarked = calSelectedDay ? (rdmByDay.get(calSelectedDay) || []) : [];
    const detailHtml = (selectedItems.length || selectedMarked.length)
      ? `<div class="cal-detail">
          <div class="cal-detail-head">
            <h3>${icon('calendar', 'tone-blue')}<span>${esc(t('rewards.calendar.detailTitle', {date: calSelectedDay}))}</span></h3>
          </div>
          <div class="cal-detail-list">
            ${selectedMarked.map(rdm => {
              const isP = rdm.rewardId === 'premium';
              const label = isP ? t('plan.reward.premium') : t('plan.reward.basic');
              return `<div class="cal-detail-row">
                <div class="cal-detail-main">
                  <strong>${esc(maskEmail(rdm.account))} <span class="reward-badge ${isP ? 'is-premium' : 'is-basic'}">${icon(isP ? 'crown' : 'gift')}<span>${esc(label)}</span></span> <span class="rdm-status is-done">${esc(t('rdm.tag.marked'))}</span></strong>
                  <small>${esc(rdm.clusterName)} · ${esc(fmtDate(rdm.redeemedAt))} · ${esc(t('rewards.calendar.expiresAt', {date: fmtDate(rdm.expiresAt)}))}${rdm.note ? ` · ${esc(rdm.note)}` : ''}</small>
                </div>
                <div class="cal-detail-nums">
                  <span>${esc(t('rdm.col.spent'))}: <b>-${fmtNumber(rdm.pointsSpent, 0)}</b></span>
                  ${rdm.status === 'pending_sync' ? `<span class="support-badge">${esc(t('rdm.status.pending_sync'))}</span>` : ''}
                  <button class="button button-small" type="button" data-edit-rdm="${esc(rdm.id)}">${icon('edit')}<span>${esc(getLang() === 'en' ? 'Edit' : 'Sửa')}</span></button>
                  <button class="button button-small button-danger" type="button" data-del-rdm="${esc(rdm.id)}" data-account="${esc(rdm.account)}">${icon('trash')}</button>
                </div>
              </div>`;
            }).join('')}
            ${selectedItems.map(tx => {
              const isP = tx.rewardId === 'premium';
              const label = isP ? t('plan.reward.premium') : t('plan.reward.basic');
              const b = tx._bundle;
              const bundleHtml = b ? `<div class="cal-shop-box">
                <div class="cal-shop-head">
                  <span>${icon('bag', 'tone-blue')} <strong>${esc(t('shop.suggestTitle', {voucher: fmtVnd(b.voucherValue)}))}</strong></span>
                  <div class="cal-shop-badges">
                    ${fmtOopBadge(b.outOfPocketMin, b.outOfPocketMax)}
                    ${b.wastedMid > 0 ? `<span class="plan-muted" style="font-size:11px">${esc(t('shop.suggestWaste', {amount: fmtVnd(b.wastedMid)}))}</span>` : ''}
                  </div>
                </div>
                <div class="cal-shop-items">${b.items.map(it => `<div class="cal-shop-item">
                  ${it.imageUrl ? `<img class="shop-thumb-sm" src="${esc(it.imageUrl)}" alt="${esc(it.name)}" width="28" height="28">` : `<span class="shop-thumb-sm is-empty">${icon('bag', 'tone-muted')}</span>`}
                  <div class="cal-shop-item-info"><strong>${esc(it.name)}</strong>${it.note ? `<small>${esc(it.note)}</small>` : ''}</div>
                  <span class="mono">${esc(fmtPriceRange(it.priceMin, it.priceMax))}</span>
                </div>`).join('')}</div>
              </div>` : '';
              return `<div class="cal-detail-row ${isP ? 'is-premium' : 'is-basic'}">
                <div class="cal-detail-main">
                  <strong>${esc(maskEmail(tx.account))} <span class="reward-badge ${isP ? 'is-premium' : 'is-basic'}">${icon(isP ? 'crown' : 'gift')}<span>${esc(label)}</span></span></strong>
                  <small>${esc(tx.clusterName)} · ${esc(fmtDate(tx.at))} · ${esc(t('rewards.calendar.expiresAt', {date: fmtDate(tx.expiresAt)}))}</small>
                </div>
                <div class="cal-detail-nums">
                  <span>${esc(t('plan.col.before'))}: <b>${fmtNumber(tx.before)}</b></span>
                  ${tx.support ? `<span class="support-badge">+${fmtNumber(tx.support)}</span>` : ''}
                  <span>${esc(t('plan.col.cost'))}: <b>-${fmtNumber(tx.cost)}</b></span>
                  <span>${esc(t('plan.col.after'))}: <b class="tone-green">${fmtNumber(tx.after)}</b></span>
                  ${renderRedemptionButtons(tx)}
                </div>
                ${bundleHtml}
              </div>`;
            }).join('')}
          </div>
        </div>`
      : `<p class="plan-muted" style="margin:12px 0 0">${esc(monthEvents.length ? t('rewards.calendar.pickHint') : t('rewards.calendar.noEventsMonth'))}</p>`;

    // Recorded redemption history table (full CRUD, clean & simple)
    const historyHtml = `<section class="section">
      <div class="section-head">
        <h2 class="section-title">${icon('check', 'tone-green section-icon')}<span>${esc(t('rdm.history.title'))}</span></h2>
        <span class="section-count">${esc(t('rdm.history.count', {count: rdms.length}))}</span>
      </div>
      ${rdms.length ? `<div class="table-wrap" tabindex="0"><table>
        <thead><tr>
          <th>${esc(t('rdm.col.time'))}</th>
          <th>${esc(t('plan.col.wallet'))}</th>
          <th>${esc(t('plan.col.reward'))}</th>
          <th>${esc(t('rdm.col.spent'))}</th>
          <th>${esc(t('rdm.col.note'))}</th>
          <th style="text-align:right">${esc(t('clusters.col.actions'))}</th>
        </tr></thead>
        <tbody>${rdms.map(rdm => {
          const isP = rdm.rewardId === 'premium';
          const label = isP ? t('plan.reward.premium') : t('plan.reward.basic');
          return `<tr>
            <td class="mono">${esc(fmtDate(rdm.redeemedAt))}<small>${esc(t('rewards.calendar.expiresAt', {date: fmtDate(rdm.expiresAt)}))}</small></td>
            <td><strong>${esc(maskEmail(rdm.account))}</strong><small>${esc(rdm.clusterName)}</small></td>
            <td><span class="reward-badge ${isP ? 'is-premium' : 'is-basic'}">${icon(isP ? 'crown' : 'gift')}<span>${esc(label)}</span></span></td>
            <td class="mono">-${fmtNumber(rdm.pointsSpent, 0)}${rdm.status === 'pending_sync' ? `<small>${esc(t('rdm.status.pending_sync'))}</small>` : ''}</td>
            <td>${rdm.note ? esc(rdm.note) : '<span class="tone-muted">—</span>'}</td>
            <td><div class="row-actions">
              <button class="button button-small" type="button" data-edit-rdm="${esc(rdm.id)}">${icon('edit')}</button>
              <button class="button button-small button-danger" type="button" data-del-rdm="${esc(rdm.id)}" data-account="${esc(rdm.account)}">${icon('trash')}</button>
            </div></td>
          </tr>`;
        }).join('')}</tbody>
      </table></div>` : `<p class="plan-muted">${esc(t('rdm.history.empty'))}</p>`}
    </section>`;

    // Compact month agenda list (great for quick scanning on mobile)
    const agendaHtml = monthEvents.length ? `<div class="cal-agenda">
      ${monthEvents.map(({key, tx}) => {
        const isP = tx.rewardId === 'premium';
        const label = isP ? t('plan.reward.premium') : t('plan.reward.basic');
        return `<button type="button" class="cal-agenda-item ${key === calSelectedDay ? 'is-selected' : ''}" data-cal-day="${key}">
          <span class="mono">${esc(key)}</span>
          <span class="reward-badge ${isP ? 'is-premium' : 'is-basic'}">${icon(isP ? 'crown' : 'gift')}<span>${esc(label)}</span></span>
          <strong>${esc(maskEmail(tx.account))}</strong>
          <span class="mono">${tx.support ? `<span class="support-badge">+${fmtNumber(tx.support)}</span>` : `${fmtNumber(tx.before)} → ${fmtNumber(tx.after)}`}</span>
        </button>`;
      }).join('')}
    </div>` : '';

    const localeCode = getLang() === 'en' ? 'en-US' : 'vi-VN';
    const monthOptions = Array.from({length: 12}, (_, m) => {
      const label = new Date(2026, m, 1).toLocaleString(localeCode, {month: 'long'});
      const cap = label.charAt(0).toUpperCase() + label.slice(1);
      return `<option value="${m}" ${m === calMonth ? 'selected' : ''}>${esc(cap)}</option>`;
    }).join('');
    const yearOptions = Array.from({length: maxYear - minYear + 1}, (_, i) => {
      const y = minYear + i;
      return `<option value="${y}" ${y === calYear ? 'selected' : ''}>${y}</option>`;
    }).join('');

    const totalAll = totalBasic + totalPremium;
    const premPct = totalAll ? fmtNumber((totalPremium * 100) / totalAll, 1) : '0';
    const atStart = calYear === minYear && calMonth === 0;
    const atEnd = calYear === maxYear && calMonth === 11;
    const firstPrem = txs.find(tx => tx.rewardId === 'premium');

    const calendarBlock = planReport?.error ? '' : `<section class="section">
      <div class="section-head">
        <h2 class="section-title">${icon('calendar', 'tone-blue section-icon')}<span>${esc(t('rewards.calendar.title'))}</span></h2>
        <span class="section-count">${esc(t('rewards.calendar.horizonStats', {total: fmtNumber(totalAll, 0), basic: fmtNumber(totalBasic, 0), premium: fmtNumber(totalPremium, 0), pct: premPct}))}</span>
      </div>

      <div class="cal-toolbar">
        <div class="cal-nav-group">
          <button id="calPrev" class="button button-small" type="button" ${atStart ? 'disabled' : ''} aria-label="${esc(t('rewards.calendar.prevMonth'))}">${icon('chevronLeft')}</button>
          <select id="calMonthSel" class="pref-select" aria-label="Month">${monthOptions}</select>
          <select id="calYearSel" class="pref-select" aria-label="Year">${yearOptions}</select>
          <button id="calNext" class="button button-small" type="button" ${atEnd ? 'disabled' : ''} aria-label="${esc(t('rewards.calendar.nextMonth'))}">${icon('chevronRight')}</button>
        </div>
        <div class="cal-quick-group">
          <button id="calToday" class="button button-small" type="button">${esc(t('rewards.calendar.today'))}</button>
          ${firstPrem ? `<button id="calFirstPrem" class="button button-small" type="button">${icon('crown', 'tone-blue')}<span>${esc(t('rewards.calendar.firstPremium'))}</span></button>` : ''}
        </div>
      </div>

      <div class="cal-stats">
        <span class="plan-pill">${icon('gift', 'tone-green')}<span>${esc(t('rewards.calendar.monthStats', {basic: fmtNumber(monthBasic, 0), premium: fmtNumber(monthPremium, 0)}))}${monthSupport > 0 ? esc(t('rewards.calendar.monthSupport', {points: fmtNumber(monthSupport, 0)})) : ''}</span></span>
      </div>

      <div class="cal-grid" role="grid">
        ${[0, 1, 2, 3, 4, 5, 6].map(i => `<div class="cal-weekday" role="columnheader">${esc(t(`rewards.calendar.wd${i}`))}</div>`).join('')}
        ${cellsHtml.join('')}
      </div>

      ${detailHtml}
      ${agendaHtml}
    </section>`;

    // Wishlist / Shopping tab content
    const shopSum = planReport?.shopping?.summary || {pendingCount: pendingWlCount, cyclesNeeded: 0, totalMin: 0, totalMax: 0, totalVoucher: 0, totalOutOfPocketMin: 0, totalOutOfPocketMax: 0};
    const itemSched = planReport?.shopping?.itemSchedule || {};
    const wlEditorHtml = (wlEditorOpen && wlDraft) ? `<section class="editor rdm-editor" aria-labelledby="wlEditorTitle">
      <div class="editor-head">
        <div>
          <h2 id="wlEditorTitle">${icon('bag', 'tone-blue')} <span>${esc(wlDraft.id ? t('shop.editor.editTitle') : t('shop.editor.createTitle'))}</span></h2>
        </div>
        <button id="wlClose" class="editor-close" type="button" aria-label="Close">×</button>
      </div>
      <form id="wlForm" class="rdm-form">
        <label class="field">${esc(t('shop.field.name'))}
          <input id="wlName" type="text" maxlength="120" required value="${esc(wlDraft.name)}" placeholder="${esc(t('shop.field.namePlaceholder'))}">
        </label>
        <label class="field">${esc(t('shop.field.category'))}
          <select id="wlCategory" class="pref-select">
            ${WL_CATEGORIES.map(c => `<option value="${c}" ${(wlDraft.category || 'other') === c ? 'selected' : ''}>${esc(t(`shop.cat.${c}`))}</option>`).join('')}
          </select>
        </label>
        <label class="field">${esc(t('shop.field.priority'))}
          <select id="wlPriority" class="pref-select">
            <option value="urgent" ${wlDraft.priority === 'urgent' ? 'selected' : ''}>${esc(t('shop.priority.urgent'))}</option>
            <option value="high" ${wlDraft.priority === 'high' ? 'selected' : ''}>${esc(t('shop.priority.high'))}</option>
            <option value="normal" ${wlDraft.priority !== 'high' && wlDraft.priority !== 'urgent' ? 'selected' : ''}>${esc(t('shop.priority.normal'))}</option>
          </select>
        </label>
        <label class="field">${esc(t('shop.field.priceMin'))}
          <input id="wlPriceMin" type="number" step="1000" min="0" max="1000000000" required value="${esc(wlDraft.priceMin)}">
        </label>
        <label class="field">${esc(t('shop.field.priceMax'))}
          <input id="wlPriceMax" type="number" step="1000" min="0" max="1000000000" value="${wlDraft.priceMax && wlDraft.priceMax !== wlDraft.priceMin ? esc(wlDraft.priceMax) : ''}" placeholder="${esc(t('shop.field.priceMax'))}">
        </label>
        <label class="field rdm-note-field">${esc(t('shop.field.note'))}
          <input id="wlNote" type="text" maxlength="400" value="${esc(wlDraft.note)}" placeholder="${esc(t('shop.field.notePlaceholder'))}">
        </label>
        <div class="field rdm-note-field">
          <span>${esc(t('shop.field.image'))}</span>
          <div id="wlDropzone" class="wl-dropzone" role="button" tabindex="0" aria-label="${esc(t('shop.dropzone.hint'))}">
            <input id="wlFileInput" type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden>
            ${(wlDraft.imageData || (wlDraft.imageUrl && !wlDraft.removeImage))
              ? `<div class="wl-preview-wrap">
                  <img class="wl-preview-img" src="${esc(wlDraft.imageData || wlDraft.imageUrl)}" alt="Preview" width="120" height="80">
                  <button id="wlRemoveImg" class="button button-small button-danger" type="button">${icon('trash')}<span>${esc(t('shop.dropzone.remove'))}</span></button>
                </div>`
              : `<div class="wl-drop-empty">${icon('image', 'tone-blue')}<span>${esc(t('shop.dropzone.hint'))}</span></div>`}
          </div>
        </div>
        <div class="editor-actions rdm-actions">
          <button id="wlSubmit" class="button button-primary" type="submit">${icon('check')}<span>${esc(wlDraft.id ? t('shop.update') : t('shop.save'))}</span></button>
          <button id="wlCancel" class="button" type="button">${esc(t('clusters.editor.cancel'))}</button>
        </div>
      </form>
    </section>` : '';

    const wishlistTabHtml = `<div class="metrics metrics-4">
        <div class="metric" data-tone="blue">
          <div class="metric-head"><span class="metric-label">${esc(t('shop.stat.pending'))}</span>${icon('bag', 'tone-blue')}</div>
          <strong class="metric-value">${fmtNumber(shopSum.pendingCount, 0)}</strong>
          <small class="metric-note">${esc(t('shop.stat.cyclesNote', {cycles: fmtNumber(shopSum.cyclesNeeded, 0)}))}</small>
        </div>
        <div class="metric">
          <div class="metric-head"><span class="metric-label">${esc(t('shop.stat.totalValue'))}</span>${icon('coins', 'tone-muted')}</div>
          <strong class="metric-value">${esc(fmtPriceRange(shopSum.totalMin, shopSum.totalMax))}</strong>
        </div>
        <div class="metric" data-tone="green">
          <div class="metric-head"><span class="metric-label">${esc(t('shop.stat.totalVoucher'))}</span>${icon('gift', 'tone-green')}</div>
          <strong class="metric-value tone-green">${esc(fmtVnd(shopSum.totalVoucher))}</strong>
        </div>
        <div class="metric" data-tone="${shopSum.totalOutOfPocketMax > 0 ? 'amber' : 'green'}">
          <div class="metric-head"><span class="metric-label">${esc(t('shop.stat.outOfPocket'))}</span>${icon('wallet', shopSum.totalOutOfPocketMax > 0 ? 'tone-amber' : 'tone-green')}</div>
          <strong class="metric-value ${shopSum.totalOutOfPocketMax > 0 ? 'tone-amber' : 'tone-green'}">${esc(fmtPriceRange(shopSum.totalOutOfPocketMin, shopSum.totalOutOfPocketMax))}</strong>
        </div>
      </div>
      ${wlEditorHtml}
      ${wishlist.length ? `<div class="wl-cat-bar" role="group" aria-label="${esc(t('shop.field.category'))}">
        <button type="button" class="wl-cat-pill" data-wl-cat="all" aria-pressed="${wlCategoryFilter === 'all'}">${esc(t('shop.cat.all'))} <b>${wishlist.length}</b></button>
        ${WL_CATEGORIES.map(c => {
          const cnt = wishlist.filter(x => (x.category || 'other') === c).length;
          return `<button type="button" class="wl-cat-pill" data-wl-cat="${c}" aria-pressed="${wlCategoryFilter === c}">${esc(t(`shop.cat.${c}`))}${cnt ? ` <b>${cnt}</b>` : ''}</button>`;
        }).join('')}
      </div>` : ''}
      ${(() => {
        const filteredWl = wlCategoryFilter === 'all' ? wishlist : wishlist.filter(x => (x.category || 'other') === wlCategoryFilter);
        return filteredWl.length ? `<div class="wl-grid">${filteredWl.map(it => {
        const isBought = it.status === 'bought';
        const sch = itemSched[it.id];
        const cat = WL_CATEGORIES.includes(it.category) ? it.category : 'other';
        return `<article class="wl-card${isBought ? ' is-bought' : ''}">
          <div class="wl-card-media">
            ${it.imageUrl ? `<img src="${esc(it.imageUrl)}" alt="${esc(it.name)}" width="320" height="180" loading="lazy">` : `<div class="wl-card-placeholder">${icon('bag', 'tone-muted')}</div>`}
            ${it.priority === 'urgent' && !isBought ? `<span class="wl-urgent-badge">${icon('alert')}<span>${esc(t('shop.priority.urgent'))}</span></span>` : ''}
            ${it.priority === 'high' && !isBought ? `<span class="wl-prio-badge">${icon('star')}<span>${esc(t('shop.priority.high'))}</span></span>` : ''}
            ${isBought ? `<span class="wl-bought-badge">${icon('check')}<span>${esc(t('shop.bought'))}</span></span>` : ''}
            <span class="wl-cat-badge">${esc(t(`shop.cat.${cat}`))}</span>
          </div>
          <div class="wl-card-body">
            <h3>${esc(it.name)}</h3>
            <div class="wl-price">${esc(fmtPriceRange(it.priceMin, it.priceMax))}</div>
            ${it.note ? `<p class="wl-note">${esc(it.note)}</p>` : ''}
            ${sch && !isBought ? `<div class="wl-plan-pill">
              <span>${icon(sch.rewardId === 'premium' ? 'crown' : 'gift', sch.rewardId === 'premium' ? 'tone-blue' : 'tone-green')} ${esc(t('shop.planTag', {date: fmtDate(sch.at), voucher: fmtVnd(sch.voucherValue)}))}</span>
              ${fmtOopBadge(sch.outOfPocketMin, sch.outOfPocketMax)}
            </div>` : ''}
            <div class="wl-card-actions">
              <button class="button button-small ${isBought ? '' : 'button-approve'}" type="button" data-wl-toggle="${esc(it.id)}" data-wl-status="${isBought ? 'pending' : 'bought'}">${icon('check')}<span>${esc(isBought ? t('shop.markPending') : t('shop.markBought'))}</span></button>
              <button class="button button-small" type="button" data-wl-edit="${esc(it.id)}">${icon('edit')}</button>
              <button class="button button-small button-danger" type="button" data-wl-del="${esc(it.id)}" data-wl-name="${esc(it.name)}">${icon('trash')}</button>
            </div>
          </div>
        </article>`;
      }).join('')}</div>` : `<div class="empty"><strong>${esc(t('shop.title'))}</strong>${esc(t('shop.empty'))}</div>`;
      })()}`;

    const activeGroup = planState?.group || {id: activeGroupId, name: '', imageUrl: null};
    const cfg = planState?.config || {basicRewardCost: 3000, premiumRewardCost: 5400, rewardDurationDays: 3, averageDailyPoints: 150};
    const vals = planState?.rewardValues || {basicRewardValueVnd: 50000, premiumRewardValueVnd: 100000};
    const selectedWalletsCount = planState?.selectedWalletIds?.length || 0;
    const groupBannerHtml = activeGroup.name ? `<section class="group-banner" aria-label="${esc(activeGroup.name)}">
      <div class="group-banner-main">
        ${activeGroup.imageUrl
          ? `<img class="group-banner-img" src="${esc(activeGroup.imageUrl)}" alt="${esc(activeGroup.name)}" width="72" height="72">`
          : `<div class="group-banner-img is-fallback">${icon('gift', 'tone-blue')}</div>`}
        <div class="group-banner-info">
          <div class="group-banner-title-row">
            <h2>${esc(activeGroup.name)}</h2>
            <span class="wallet-count is-active">${esc(t('group.walletsCount', {count: fmtNumber(selectedWalletsCount, 0)}))}</span>
          </div>
          <div class="group-banner-meta">
            <span class="group-banner-tag is-basic">${icon('gift', 'tone-green')}<span>${esc(t('group.banner.basic', {pts: fmtNumber(cfg.basicRewardCost, 0), vnd: fmtVnd(vals.basicRewardValueVnd)}))}</span></span>
            <span class="group-banner-tag is-premium">${icon('crown', 'tone-blue')}<span>${esc(t('group.banner.premium', {pts: fmtNumber(cfg.premiumRewardCost, 0), vnd: fmtVnd(vals.premiumRewardValueVnd)}))}</span></span>
            <span class="group-banner-tag">${icon('clock', 'tone-muted')}<span>${esc(t('group.banner.cycle', {days: fmtNumber(cfg.rewardDurationDays, 0), daily: fmtNumber(cfg.averageDailyPoints, 0)}))}</span></span>
          </div>
        </div>
      </div>
      <div class="group-banner-actions">
        <a class="button button-small" href="#settings">${icon('edit')}<span>${esc(t('group.banner.editLink'))}</span></a>
      </div>
    </section>` : '';

    host.innerHTML = `<div class="page-head">
        <div>
          <h1>${esc(rewardsSubTab === 'wishlist' ? t('shop.title') : t('rewards.title'))}</h1>
          <p>${esc(rewardsSubTab === 'wishlist' ? t('shop.subtitle') : t('rewards.subtitle'))}</p>
        </div>
        <div class="page-tools">
          ${rewardsSubTab === 'wishlist'
            ? `<button id="wlAddBtn" class="button button-primary" type="button">${icon('plus')}<span>${esc(t('shop.addBtn'))}</span></button>`
            : `<button id="rewAddMark" class="button button-primary" type="button">${icon('plus')}<span>${esc(t('rdm.addBtn'))}</span></button>`}
          <a class="button" href="#settings">${icon('settings')}<span>${esc(t('accounts.editConfig'))}</span></a>
          <button id="rewRefresh" class="button" type="button">${icon('refresh')}<span>${esc(t('home.refresh'))}</span></button>
        </div>
      </div>

      ${renderGroupSwitcherHtml(false)}
      ${groupBannerHtml}

      <div class="sub-tabs" role="tablist">
        <button type="button" class="sub-tab" role="tab" data-subtab="calendar" aria-selected="${rewardsSubTab === 'calendar'}">${icon('calendar')}<span>${esc(t('shop.tab.calendar'))}</span></button>
        <button type="button" class="sub-tab" role="tab" data-subtab="wishlist" aria-selected="${rewardsSubTab === 'wishlist'}">${icon('bag')}<span>${esc(t('shop.tab.wishlist', {count: pendingWlCount}))}</span></button>
      </div>

      ${rewardsSubTab === 'wishlist' ? wishlistTabHtml : `
        ${renderRedemptionEditorHtml()}
        <section class="section" style="margin-top:0">
          <div class="section-head">
            <h2 class="section-title">${icon('chart', 'tone-green section-icon')}<span>${esc(t('accounts.planSummary.title'))}</span></h2>
          </div>
          <div>${renderPlanSummaryHtml()}</div>
        </section>
        ${calendarBlock}
        ${historyHtml}
      `}`;

    host.querySelectorAll('[data-subtab]').forEach(btn => {
      btn.addEventListener('click', () => {
        rewardsSubTab = btn.dataset.subtab;
        syncUrlState(true);
        renderRewardsPage();
      });
    });
    $('#rewRefresh', host).addEventListener('click', () => { loadDashboard(); loadPlanner(); });
    $('#rewAddMark', host)?.addEventListener('click', () => openRedemptionEditor());
    wireGroupSwitcher(host);
    wireRedemptionActions(host);
    wireWishlistActions(host);
    $('#calPrev', host)?.addEventListener('click', () => {
      if (calMonth === 0) { if (calYear > minYear) { calYear--; calMonth = 11; } }
      else calMonth--;
      calSelectedDay = '';
      renderRewardsPage();
    });
    $('#calNext', host)?.addEventListener('click', () => {
      if (calMonth === 11) { if (calYear < maxYear) { calYear++; calMonth = 0; } }
      else calMonth++;
      calSelectedDay = '';
      renderRewardsPage();
    });
    $('#calMonthSel', host)?.addEventListener('change', e => { calMonth = Number(e.target.value); calSelectedDay = ''; renderRewardsPage(); });
    $('#calYearSel', host)?.addEventListener('change', e => { calYear = Number(e.target.value); calSelectedDay = ''; renderRewardsPage(); });
    $('#calToday', host)?.addEventListener('click', () => {
      const n = new Date();
      calYear = n.getFullYear(); calMonth = n.getMonth(); calSelectedDay = localDayKey(n);
      renderRewardsPage();
    });
    $('#calFirstPrem', host)?.addEventListener('click', () => {
      if (!firstPrem) return;
      const d = new Date(firstPrem.at);
      calYear = d.getFullYear(); calMonth = d.getMonth(); calSelectedDay = localDayKey(d);
      renderRewardsPage();
    });
    host.querySelectorAll('[data-cal-day]').forEach(btn => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.calDay;
        if (!txByDay.has(key) && !rdmByDay.has(key)) return;
        calSelectedDay = calSelectedDay === key ? '' : key;
        renderRewardsPage();
      });
    });
  }

  function wireWishlistActions(host) {
    const readFileAsDataUrl = file => new Promise((resolve, reject) => {
      if (!file || !file.type?.startsWith('image/')) return reject(new Error('Chọn tệp ảnh hợp lệ (PNG, JPG, WebP, GIF).'));
      if (file.size > 5 * 1024 * 1024) return reject(new Error('Ảnh quá lớn (tối đa 5MB).'));
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error('Không đọc được ảnh.'));
      reader.readAsDataURL(file);
    });

    const handleImageFile = async file => {
      try {
        wlDraft.imageData = await readFileAsDataUrl(file);
        wlDraft.removeImage = false;
        renderRewardsPage();
      } catch (err) { showNotice(err.message, 'error'); }
    };

    $('#wlAddBtn', host)?.addEventListener('click', () => {
      wlDraft = {id: '', name: '', category: wlCategoryFilter !== 'all' ? wlCategoryFilter : 'food', priceMin: 50000, priceMax: '', priority: 'normal', note: '', imageUrl: null, imageData: null, removeImage: false};
      wlEditorOpen = true;
      renderRewardsPage();
      $('#wlName', host)?.focus();
    });
    host.querySelectorAll('[data-wl-cat]').forEach(btn => {
      btn.addEventListener('click', () => {
        wlCategoryFilter = btn.dataset.wlCat;
        renderRewardsPage();
      });
    });
    $('#wlClose', host)?.addEventListener('click', () => { wlEditorOpen = false; wlDraft = null; renderRewardsPage(); });
    $('#wlCancel', host)?.addEventListener('click', () => { wlEditorOpen = false; wlDraft = null; renderRewardsPage(); });

    const dropzone = $('#wlDropzone', host);
    const fileInput = $('#wlFileInput', host);
    if (dropzone && fileInput) {
      dropzone.addEventListener('click', e => {
        if (e.target.closest('#wlRemoveImg')) return;
        fileInput.click();
      });
      dropzone.addEventListener('keydown', e => {
        if ((e.key === 'Enter' || e.key === ' ') && !e.target.closest('#wlRemoveImg')) {
          e.preventDefault();
          fileInput.click();
        }
      });
      fileInput.addEventListener('change', () => {
        if (fileInput.files?.[0]) handleImageFile(fileInput.files[0]);
      });
      dropzone.addEventListener('dragover', e => { e.preventDefault(); dropzone.classList.add('is-drag'); });
      dropzone.addEventListener('dragleave', () => dropzone.classList.remove('is-drag'));
      dropzone.addEventListener('drop', e => {
        e.preventDefault();
        dropzone.classList.remove('is-drag');
        const file = e.dataTransfer?.files?.[0];
        if (file) handleImageFile(file);
      });
      $('#wlRemoveImg', host)?.addEventListener('click', e => {
        e.stopPropagation();
        wlDraft.imageData = null;
        wlDraft.imageUrl = null;
        wlDraft.removeImage = true;
        renderRewardsPage();
      });
      // Sync text fields into draft so pasting an image doesn't wipe typed values
      $('#wlForm', host).addEventListener('input', () => {
        if (!wlDraft) return;
        wlDraft.name = $('#wlName', host).value;
        wlDraft.category = $('#wlCategory', host).value;
        wlDraft.priceMin = $('#wlPriceMin', host).value;
        wlDraft.priceMax = $('#wlPriceMax', host).value;
        wlDraft.priority = $('#wlPriority', host).value;
        wlDraft.note = $('#wlNote', host).value;
      });
      $('#wlForm', host).addEventListener('paste', e => {
        const items = e.clipboardData?.items || [];
        for (const item of items) {
          if (item.type?.startsWith('image/')) {
            e.preventDefault();
            const file = item.getAsFile();
            if (file) handleImageFile(file);
            return;
          }
        }
      });
      $('#wlForm', host).addEventListener('submit', async e => {
        e.preventDefault();
        const btn = $('#wlSubmit', host);
        btn.disabled = true;
        try {
          const priceMin = Number($('#wlPriceMin', host).value);
          const rawMax = $('#wlPriceMax', host).value.trim();
          const payload = {
            name: $('#wlName', host).value.trim(),
            category: $('#wlCategory', host).value,
            priceMin,
            priceMax: rawMax === '' ? priceMin : Number(rawMax),
            priority: $('#wlPriority', host).value,
            note: $('#wlNote', host).value.trim(),
            imageData: wlDraft.imageData || undefined,
            removeImage: wlDraft.removeImage || undefined,
          };
          if (wlDraft.id) {
            const res = await api(`/api/wishlist/${encodeURIComponent(wlDraft.id)}`, {method: 'PATCH', body: JSON.stringify(payload)});
            planState = res.state;
            showNotice(t('shop.notice.updated'));
          } else {
            const res = await api(`/api/wishlist${groupQuery()}`, {method: 'POST', body: JSON.stringify(payload)});
            planState = res.state;
            showNotice(t('shop.notice.created'));
          }
          wlEditorOpen = false;
          wlDraft = null;
          await fetchPlanReport(++planGeneration);
          renderRewardsPage();
        } catch (err) {
          showNotice(err.message, 'error');
          btn.disabled = false;
        }
      });
    }

    host.querySelectorAll('[data-wl-toggle]').forEach(btn => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          const res = await api(`/api/wishlist/${encodeURIComponent(btn.dataset.wlToggle)}`, {
            method: 'PATCH',
            body: JSON.stringify({status: btn.dataset.wlStatus}),
          });
          planState = res.state;
          await fetchPlanReport(++planGeneration);
          renderRewardsPage();
        } catch (err) { showNotice(err.message, 'error'); btn.disabled = false; }
      });
    });

    host.querySelectorAll('[data-wl-edit]').forEach(btn => {
      btn.addEventListener('click', () => {
        const list = planState?.wishlist || planReport?.wishlist || [];
        const it = list.find(x => x.id === btn.dataset.wlEdit);
        if (!it) return;
        wlDraft = {...it, imageData: null, removeImage: false};
        wlEditorOpen = true;
        renderRewardsPage();
        $('#wlName', host)?.focus();
      });
    });

    host.querySelectorAll('[data-wl-del]').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!window.confirm(t('shop.confirm.delete', {name: btn.dataset.wlName}))) return;
        btn.disabled = true;
        try {
          const res = await api(`/api/wishlist/${encodeURIComponent(btn.dataset.wlDel)}`, {method: 'DELETE'});
          planState = res.state;
          showNotice(t('shop.notice.deleted'));
          await fetchPlanReport(++planGeneration);
          renderRewardsPage();
        } catch (err) { showNotice(err.message, 'error'); btn.disabled = false; }
      });
    });
  }

  async function openClusterShareEditor(clusterId) {
    shareClusterId = clusterId;
    shareTargetUserId = '';
    shareAllAccounts = false;
    shareSelectedEmails = new Set();
    shareRunAll = false;
    shareRunnableEmails = new Set();
    clusterSharesList = [];
    renderClustersPage();
    try {
      const [uRes, sRes] = await Promise.all([
        api('/api/shareable-users'),
        api(`/api/clusters/${encodeURIComponent(clusterId)}/shares`),
      ]);
      shareableUsers = uRes.users || [];
      clusterSharesList = sRes.shares || [];
      if (shareableUsers.length) {
        shareTargetUserId = shareableUsers[0].id;
        syncShareDraftForTarget(shareTargetUserId);
      }
      renderClustersPage();
    } catch (err) {
      showNotice(err.message, 'error');
    }
  }

  function syncShareDraftForTarget(targetUid) {
    shareTargetUserId = targetUid;
    const existing = clusterSharesList.find(s => s.targetUserId === targetUid);
    if (existing) {
      shareAllAccounts = Boolean(existing.shareAll);
      shareSelectedEmails = new Set(existing.sharedEmails || []);
      shareRunAll = Boolean(existing.runAll);
      shareRunnableEmails = new Set(existing.runnableEmails || []);
    } else {
      shareAllAccounts = false;
      shareSelectedEmails = new Set();
      shareRunAll = false;
      shareRunnableEmails = new Set();
    }
  }

  // ── 3. CLUSTERS MANAGEMENT VIEW ─────────────────────────────────────────────
  function renderClustersPage() {
    const host = $('#clustersView');
    const totals = dashboard?.totals || {clusters: 0, online: 0, offline: 0, pending: 0};
    const pending = dashboard?.pendingClusters || [];
    const clusters = dashboard?.clusters || [];
    const isEdit = Boolean(editorCluster?.id);
    const sharingCluster = shareClusterId ? clusters.find(c => c.id === shareClusterId && !c.shared) : null;
    const sharingAccs = sharingCluster && Array.isArray(sharingCluster.payload?.accounts) ? sharingCluster.payload.accounts : [];

    const shareEditorHtml = sharingCluster ? `<section id="clusterShareEditor" class="editor" aria-labelledby="shareEditorTitle">
        <div class="editor-head">
          <div>
            <h2 id="shareEditorTitle">${icon('share', 'tone-blue')} <span>${esc(t('clusters.share.title', {name: sharingCluster.name}))}</span></h2>
            <p>${esc(t('clusters.share.desc'))}</p>
          </div>
          <button id="clCloseShare" class="editor-close" type="button" aria-label="Close">×</button>
        </div>
        ${shareableUsers.length ? `<form id="clShareForm" style="display:grid;gap:12px">
          <div class="inline-account-form">
            <label class="field" style="flex:1 1 220px;margin:0">
              <span>${esc(t('clusters.share.user'))}</span>
              <select id="clShareUser" class="pref-select" style="width:100%;height:36px">
                ${shareableUsers.map(u => `<option value="${esc(u.id)}" ${u.id === shareTargetUserId ? 'selected' : ''}>${esc(u.username)}</option>`).join('')}
              </select>
            </label>
          </div>
          <label class="share-acc-check" style="background:var(--surface-alt)">
            <input id="clShareAll" type="checkbox" ${shareAllAccounts ? 'checked' : ''}>
            <strong>${esc(t('clusters.share.allAccounts'))}</strong>
          </label>
          ${shareAllAccounts ? `<label class="share-acc-check" style="background:var(--surface-alt)">
            <input id="clShareRunAll" type="checkbox" ${shareRunAll ? 'checked' : ''}>
            <span>${esc(t('clusters.share.runAllAccounts'))}</span>
          </label>
          ${!shareRunAll && sharingAccs.length ? `<div>
            <small class="tone-muted">${esc(t('clusters.share.pickRunAccounts', {selected: shareRunnableEmails.size, total: sharingAccs.length}))}</small>
            <div class="share-accounts-grid">
              ${sharingAccs.map(a => {
                const emailKey = String(a.email || '').trim().toLowerCase();
                const runChecked = shareRunnableEmails.has(emailKey);
                return `<div class="share-acc-row">
                  <label class="share-acc-check">
                    <input type="checkbox" name="shareRunEmail" value="${esc(emailKey)}" ${runChecked ? 'checked' : ''}>
                    <span title="${esc(maskEmail(a.email))}">${esc(maskEmail(a.email))}</span>
                    <small>${esc(t('clusters.share.allowRun'))}</small>
                  </label>
                </div>`;
              }).join('')}
            </div>
          </div>` : ''}` : `<div>
            <small class="tone-muted">${esc(t('clusters.share.pickAccounts', {selected: shareSelectedEmails.size, total: sharingAccs.length}))}</small>
            <div class="share-accounts-grid">
              ${sharingAccs.map(a => {
                const emailKey = String(a.email || '').trim().toLowerCase();
                const checked = shareSelectedEmails.has(emailKey);
                const runChecked = checked && shareRunnableEmails.has(emailKey);
                return `<div class="share-acc-row">
                  <label class="share-acc-check">
                    <input type="checkbox" name="shareEmail" value="${esc(emailKey)}" ${checked ? 'checked' : ''}>
                    <span title="${esc(maskEmail(a.email))}">${esc(maskEmail(a.email))}</span>
                    <small>${fmtNumber(a.lastPoints, 0)}</small>
                  </label>
                  <label class="share-run-toggle${checked ? '' : ' is-disabled'}">
                    <input type="checkbox" name="shareRunEmail" value="${esc(emailKey)}" ${runChecked ? 'checked' : ''} ${checked ? '' : 'disabled'}>
                    <span>${esc(t('clusters.share.allowRun'))}</span>
                  </label>
                </div>`;
              }).join('')}
            </div>
          </div>`}
          <div class="editor-actions" style="margin-top:4px">
            <button id="clShareSubmit" class="button button-primary" type="submit">${icon('check')}<span>${esc(t('clusters.share.save'))}</span></button>
            <button id="clShareCancel" class="button" type="button">${esc(t('clusters.editor.cancel'))}</button>
          </div>
        </form>` : `<p class="plan-muted">${esc(t('clusters.share.noUsers'))}</p>`}

        ${clusterSharesList.length ? `<div style="margin-top:16px;padding-top:14px;border-top:1px solid var(--border)">
          <strong style="display:block;margin-bottom:8px;font-size:13px">${esc(t('clusters.share.listTitle', {count: clusterSharesList.length}))}</strong>
          <div class="prefs-list">
            ${clusterSharesList.map(s => {
              const runBadge = s.runAll
                ? `<span class="reward-badge is-premium">${esc(t('clusters.share.runAllBadge'))}</span>`
                : (s.runnableEmails?.length
                  ? `<span class="reward-badge is-basic">${esc(t('clusters.share.runSomeBadge', { count: s.runnableEmails.length }))}</span>`
                  : `<span class="tone-muted" style="font-size:11px">· ${esc(t('clusters.share.viewOnlyBadge'))}</span>`);
              return `<div class="pref-row">
              <div class="pref-info">${icon('users', 'tone-green')}<div>
                <strong>${esc(s.targetUsername)} ${runBadge}</strong>
                <small>${s.shareAll
                  ? esc(t('clusters.share.allBadge'))
                  : esc(s.sharedEmails.map(e => maskEmail(e)).join(', '))}</small>
              </div></div>
              <div class="pref-control">
                <button class="button button-small" type="button" data-edit-share="${esc(s.targetUserId)}">${icon('edit')}<span>${esc(t('clusters.share.edit'))}</span></button>
                <button class="button button-small button-danger" type="button" data-revoke-share="${esc(s.targetUserId)}" data-revoke-name="${esc(s.targetUsername)}">${icon('trash')}<span>${esc(t('clusters.share.revoke'))}</span></button>
              </div>
            </div>`;
            }).join('')}
          </div>
        </div>` : ''}
      </section>` : '';

    host.innerHTML = `<div class="page-head">
        <div>
          <h1>${esc(t('clusters.title'))}</h1>
          <p>${esc(t('clusters.subtitle'))}</p>
        </div>
        <div class="page-tools">
          <button id="clRefresh" class="button" type="button">${icon('refresh')}<span>${esc(t('home.refresh'))}</span></button>
          <button id="clRegister" class="button button-primary" type="button">${icon('plus')}<span>${esc(t('clusters.register'))}</span></button>
        </div>
      </div>

      <div class="metrics metrics-4">
        <div class="metric" data-tone="blue">
          <div class="metric-head"><span class="metric-label">${esc(t('clusters.stat.approved'))}</span>${icon('clusters', 'tone-blue')}</div>
          <strong class="metric-value">${fmtNumber(totals.clusters, 0)}</strong>
        </div>
        <div class="metric" data-tone="green">
          <div class="metric-head"><span class="metric-label">${esc(t('clusters.stat.online'))}</span>${icon('check', 'tone-green')}</div>
          <strong class="metric-value tone-green">${fmtNumber(totals.online, 0)}</strong>
        </div>
        <div class="metric" data-tone="${totals.offline > 0 ? 'red' : ''}">
          <div class="metric-head"><span class="metric-label">${esc(t('clusters.stat.offline'))}</span>${icon('alert', totals.offline > 0 ? 'tone-red' : 'tone-muted')}</div>
          <strong class="metric-value ${totals.offline > 0 ? 'tone-red' : ''}">${fmtNumber(totals.offline, 0)}</strong>
        </div>
        <div class="metric" data-tone="${totals.pending > 0 ? 'amber' : ''}">
          <div class="metric-head"><span class="metric-label">${esc(t('clusters.stat.pending'))}</span>${icon('clock', totals.pending > 0 ? 'tone-amber' : 'tone-muted')}</div>
          <strong class="metric-value ${totals.pending > 0 ? 'tone-amber' : ''}">${fmtNumber(totals.pending, 0)}</strong>
        </div>
      </div>

      <section id="clusterEditor" class="editor" ${editorOpen ? '' : 'hidden'}>
        <div class="editor-head">
          <div>
            <h2>${esc(isEdit ? t('clusters.editor.renameTitle') : t('clusters.editor.registerTitle'))}</h2>
            <p>${esc(isEdit ? t('clusters.editor.renameDesc') : t('clusters.editor.registerDesc'))}</p>
          </div>
          <button id="clCloseEditor" class="editor-close" type="button" aria-label="Close">×</button>
        </div>
        <form id="clForm" class="editor-form">
          <label class="field">${esc(t('clusters.editor.name'))}<input id="clName" maxlength="120" required value="${esc(editorCluster?.name || '')}" placeholder="${esc(t('clusters.editor.namePlaceholder'))}"></label>
          <label class="field" ${isEdit ? 'hidden' : ''}>${esc(t('clusters.editor.id'))}<input id="clId" maxlength="120" autocomplete="off" spellcheck="false" placeholder="${esc(t('clusters.editor.idPlaceholder'))}"><small>${esc(t('clusters.editor.idHelp'))}</small></label>
          <div class="editor-actions">
            <button id="clSubmit" class="button button-primary" type="submit">${esc(isEdit ? t('clusters.editor.saveName') : t('clusters.editor.create'))}</button>
            <button id="clCancel" class="button" type="button">${esc(t('clusters.editor.cancel'))}</button>
          </div>
        </form>
        ${editorCreatedId ? `<div class="editor-result"><span>${esc(t('clusters.editor.created'))}</span><code>${esc(maskId(editorCreatedId))}</code><button class="button button-small" type="button" data-copy-id="${esc(editorCreatedId)}">${icon('copy')}<span>${esc(t('clusters.action.copyId'))}</span></button></div>` : ''}
      </section>
      ${shareEditorHtml}

      ${pending.length ? `<section class="section" style="margin-top:0">
        <div class="section-head">
          <h2 class="section-title">${icon('clock', 'tone-amber section-icon')}<span>${esc(t('clusters.pending.title'))}</span></h2>
          <span class="section-count">${esc(t('clusters.pending.count', {count: pending.length}))}</span>
        </div>
        <p class="section-copy">${esc(t('clusters.pending.copy'))}</p>
        <div class="pending-list">${pending.map(c => `<div class="pending-row">
          <div><div class="pending-name">${esc(c.name)}</div><div class="pending-meta">${esc(fmtDate(c.receivedAt))}</div></div>
          <code class="pending-id">ID · ${esc(maskId(c.id))}</code>
          <span class="pending-count">${esc(t('clusters.pending.accountsReported', {count: fmtNumber(c.accountCount, 0)}))}</span>
          <div class="pending-actions">
            <button class="button button-small" type="button" data-copy-id="${esc(c.id)}">${icon('copy')}<span>${esc(t('clusters.action.copyId'))}</span></button>
            <button class="button button-small button-approve" type="button" data-approve="${esc(c.id)}">${icon('check')}<span>${esc(t('clusters.action.approve'))}</span></button>
            <button class="button button-small button-danger" type="button" data-del-pending="${esc(c.id)}" data-name="${esc(c.name)}">${icon('trash')}<span>${esc(t('clusters.action.delete'))}</span></button>
          </div>
        </div>`).join('')}</div>
      </section>` : ''}

      <section class="section">
        <div class="section-head">
          <h2 class="section-title">${icon('clusters', 'tone-blue section-icon')}<span>${esc(t('clusters.approved.title'))}</span></h2>
          <span class="section-count">${esc(t('clusters.approved.count', {count: clusters.length}))}</span>
        </div>
        ${clusters.length ? `<div class="table-wrap"><table>
          <thead><tr>
            <th>${esc(t('clusters.col.name'))}</th>
            <th>${esc(t('clusters.col.status'))}</th>
            <th>${esc(t('clusters.col.accounts'))}</th>
            <th>${esc(t('clusters.col.points'))}</th>
            <th>${esc(t('clusters.col.gains'))}</th>
            <th>${esc(t('clusters.col.lastSeen'))}</th>
            <th style="text-align:right">${esc(t('clusters.col.actions'))}</th>
          </tr></thead>
          <tbody>${clusters.map(c => {
            const accs = Array.isArray(c.payload?.accounts) ? c.payload.accounts : [];
            const pts = accs.reduce((s, a) => s + (Number(a.lastPoints) || 0), 0);
            const gains = accs.reduce((s, a) => s + (Number(a.lastGained) || 0), 0);
            const seen = c.lastSeenMinutes == null ? t('accounts.awaitingSnap') : t('accounts.seenAgo', {mins: fmtNumber(c.lastSeenMinutes, 0)});
            return `<tr>
              <td><strong>${esc(c.name)}${c.shared ? ` <span class="reward-badge is-basic">${esc(t('clusters.sharedBy', {user: c.sharedBy || ''}))}</span>` : ''}</strong><small>ID · ${esc(maskId(c.id))}</small></td>
              <td><span class="online-badge ${c.online ? 'online' : ''}">${esc(c.online ? t('clusters.badge.online') : t('clusters.badge.offline'))}</span></td>
              <td class="mono">${fmtNumber(accs.length, 0)}</td>
              <td class="mono tone-green">${fmtNumber(pts, 0)}</td>
              <td class="mono">+${fmtNumber(gains, 0)}</td>
              <td class="mono">${esc(seen)}<small>${esc(t('accounts.botVersion', {version: c.payload?.status?.version || t('accounts.versionUnknown')}))}</small></td>
              <td><div class="row-actions">
                ${c.shared
                  ? `<span class="tone-muted" style="font-size:12px">${esc(t('clusters.readOnly'))}</span>`
                  : `<button class="button button-small" type="button" data-share-cluster="${esc(c.id)}">${icon('share')}<span>${esc(t('clusters.action.share'))}${c.shareCount ? ` (${c.shareCount})` : ''}</span></button>
                     <button class="button button-small" type="button" data-copy-id="${esc(c.id)}">${icon('copy')}<span>${esc(t('clusters.action.copyId'))}</span></button>
                     <button class="button button-small" type="button" data-rename="${esc(c.id)}" data-name="${esc(c.name)}">${icon('edit')}<span>${esc(t('clusters.action.rename'))}</span></button>
                     <button class="button button-small button-danger" type="button" data-del-cluster="${esc(c.id)}" data-name="${esc(c.name)}">${icon('trash')}<span>${esc(t('clusters.action.delete'))}</span></button>`}
              </div></td>
            </tr>`;
          }).join('')}</tbody>
        </table></div>` : `<div class="empty"><strong>${esc(t('accounts.emptyClusters'))}</strong>${esc(t('clusters.editor.registerDesc'))}</div>`}
      </section>`;

    $('#clRefresh', host).addEventListener('click', loadDashboard);
    $('#clRegister', host).addEventListener('click', () => {
      editorOpen = true; editorCluster = null; editorCreatedId = '';
      renderClustersPage();
      $('#clName', host)?.focus();
    });
    $('#clCloseEditor', host)?.addEventListener('click', () => { editorOpen = false; editorCluster = null; editorCreatedId = ''; renderClustersPage(); });
    $('#clCancel', host)?.addEventListener('click', () => { editorOpen = false; editorCluster = null; editorCreatedId = ''; renderClustersPage(); });
    $('#clForm', host)?.addEventListener('submit', async e => {
      e.preventDefault();
      const btn = $('#clSubmit', host);
      btn.disabled = true;
      try {
        const name = $('#clName', host).value.trim();
        if (editorCluster?.id) {
          const res = await api(`/api/clusters/${encodeURIComponent(editorCluster.id)}`, {method: 'PATCH', body: JSON.stringify({name})});
          editorOpen = false; editorCluster = null;
          showNotice(t('clusters.notice.renamed', {name: res.cluster.name}));
        } else {
          const clusterId = $('#clId', host).value.trim();
          const res = await api('/api/clusters', {method: 'POST', body: JSON.stringify({name, clusterId})});
          editorCreatedId = res.cluster.id;
          showNotice(t('clusters.notice.registered'));
        }
        await loadDashboard();
      } catch (err) { showNotice(err.message, 'error'); }
      finally { btn.disabled = false; }
    });

    host.querySelectorAll('[data-copy-id]').forEach(btn => {
      btn.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(btn.dataset.copyId); showNotice(t('clusters.notice.copied')); }
        catch { showNotice(t('clusters.notice.copyFailed'), 'error'); }
      });
    });
    host.querySelectorAll('[data-approve]').forEach(btn => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await api(`/api/clusters/${encodeURIComponent(btn.dataset.approve)}/approve`, {method: 'POST', body: '{}'});
          showNotice(t('clusters.notice.approved'));
          await loadDashboard();
          await loadPlanner();
        } catch (err) { showNotice(err.message, 'error'); btn.disabled = false; }
      });
    });
    host.querySelectorAll('[data-rename]').forEach(btn => {
      btn.addEventListener('click', () => {
        editorOpen = true; editorCluster = {id: btn.dataset.rename, name: btn.dataset.name}; editorCreatedId = '';
        renderClustersPage();
        $('#clName', host)?.focus();
      });
    });
    host.querySelectorAll('[data-share-cluster]').forEach(btn => {
      btn.addEventListener('click', () => openClusterShareEditor(btn.dataset.shareCluster));
    });
    $('#clCloseShare', host)?.addEventListener('click', () => { shareClusterId = ''; renderClustersPage(); });
    $('#clShareCancel', host)?.addEventListener('click', () => { shareClusterId = ''; renderClustersPage(); });
    $('#clShareUser', host)?.addEventListener('change', e => {
      syncShareDraftForTarget(e.target.value);
      renderClustersPage();
    });
    $('#clShareAll', host)?.addEventListener('change', e => {
      shareAllAccounts = e.target.checked;
      if (!shareAllAccounts) shareRunAll = false;
      renderClustersPage();
    });
    $('#clShareRunAll', host)?.addEventListener('change', e => {
      shareRunAll = e.target.checked;
      renderClustersPage();
    });
    host.querySelectorAll('input[name="shareEmail"]').forEach(inp => {
      inp.addEventListener('change', () => {
        if (inp.checked) shareSelectedEmails.add(inp.value);
        else {
          shareSelectedEmails.delete(inp.value);
          shareRunnableEmails.delete(inp.value);
        }
        renderClustersPage();
      });
    });
    host.querySelectorAll('input[name="shareRunEmail"]').forEach(inp => {
      inp.addEventListener('change', () => {
        if (inp.checked) {
          shareRunnableEmails.add(inp.value);
          if (!shareAllAccounts) shareSelectedEmails.add(inp.value);
        } else {
          shareRunnableEmails.delete(inp.value);
        }
        renderClustersPage();
      });
    });
    $('#clShareForm', host)?.addEventListener('submit', async e => {
      e.preventDefault();
      const btn = $('#clShareSubmit', host);
      btn.disabled = true;
      try {
        const targetUid = $('#clShareUser', host).value;
        const targetObj = shareableUsers.find(u => u.id === targetUid);
        const res = await api(`/api/clusters/${encodeURIComponent(shareClusterId)}/shares`, {
          method: 'PUT',
          body: JSON.stringify({
            targetUserId: targetUid,
            shareAll: shareAllAccounts,
            sharedEmails: [...shareSelectedEmails],
            runAll: shareAllAccounts ? shareRunAll : false,
            runnableEmails: [...shareRunnableEmails],
          }),
        });
        clusterSharesList = res.shares || [];
        showNotice(t('clusters.share.saved', {user: targetObj?.username || targetUid}));
        await loadDashboard();
        renderClustersPage();
      } catch (err) { showNotice(err.message, 'error'); }
      finally { btn.disabled = false; }
    });
    host.querySelectorAll('[data-edit-share]').forEach(btn => {
      btn.addEventListener('click', () => {
        syncShareDraftForTarget(btn.dataset.editShare);
        renderClustersPage();
      });
    });
    host.querySelectorAll('[data-revoke-share]').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!window.confirm(t('clusters.share.confirmRevoke', {user: btn.dataset.revokeName}))) return;
        btn.disabled = true;
        try {
          const res = await api(`/api/clusters/${encodeURIComponent(shareClusterId)}/shares/${encodeURIComponent(btn.dataset.revokeShare)}`, {method: 'DELETE'});
          clusterSharesList = res.shares || [];
          syncShareDraftForTarget(shareTargetUserId);
          showNotice(t('clusters.share.revoked', {user: btn.dataset.revokeName}));
          await loadDashboard();
          renderClustersPage();
        } catch (err) { showNotice(err.message, 'error'); btn.disabled = false; }
      });
    });
    host.querySelectorAll('[data-del-pending]').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!window.confirm(t('clusters.confirm.deletePending', {name: btn.dataset.name}))) return;
        btn.disabled = true;
        try {
          await api(`/api/clusters/${encodeURIComponent(btn.dataset.delPending)}`, {method: 'DELETE'});
          showNotice(t('clusters.notice.pendingDeleted'));
          await loadDashboard();
        } catch (err) { showNotice(err.message, 'error'); btn.disabled = false; }
      });
    });
    host.querySelectorAll('[data-del-cluster]').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!window.confirm(t('clusters.confirm.deleteApproved', {name: btn.dataset.name}))) return;
        btn.disabled = true;
        try {
          await api(`/api/clusters/${encodeURIComponent(btn.dataset.delCluster)}`, {method: 'DELETE'});
          showNotice(t('clusters.notice.deleted'));
          await loadDashboard();
          await loadPlanner();
        } catch (err) { showNotice(err.message, 'error'); btn.disabled = false; }
      });
    });
  }

  // ── 4. SYSTEM SETTINGS & PLANNER CONFIGURATION VIEW ─────────────────────────
  function renderSettings() {
    const host = $('#settingsView');
    const cfg = planState?.config;
    const field = (key, labelKey, iconName, tone, min, max) => `<label class="field plan-field">
      <span class="plan-field-label">${icon(iconName, tone ? `tone-${tone}` : '')}<span>${esc(t(labelKey))}</span></span>
      <input name="${key}" type="number" step="1" min="${min}" max="${max}" value="${cfg[key]}" required>
    </label>`;

    const plannerFormHtml = cfg ? `<form id="planForm">
      <div class="plan-fields">
        ${field('basicRewardCost', 'settings.field.basicCost', 'gift', 'green', 1, 1e9)}
        ${field('premiumRewardCost', 'settings.field.premiumCost', 'crown', 'blue', 1, 1e9)}
        ${field('rewardDurationDays', 'settings.field.duration', 'clock', 'muted', 1, 365)}
        ${field('averageDailyPoints', 'settings.field.dailyPoints', 'trend', 'green', 0, 1e9)}
      </div>
      <label class="field plan-expiry">
        <span class="plan-field-label">${icon('hourglass', 'tone-muted')}<span>${esc(t('settings.field.expiry'))}</span></span>
        <input name="currentRewardExpiresAt" type="datetime-local" value="${localDate(cfg.currentRewardExpiresAt)}">
        <small>${esc(t('settings.field.expiryHelp'))}</small>
      </label>
      <p class="plan-muted plan-note-inline">${icon('wallet', 'tone-muted')}<span>${esc(t('settings.wallets.note'))}</span></p>
      <div class="wallet-groups">${planState.clusters.map(cluster => {
        const eligible = cluster.wallets.filter(w => w.balance !== null && !w.assignedGroupId).length;
        const selected = cluster.wallets.filter(w => w.selected).length;
        return `<div class="wallet-group">
          <div class="wallet-group-head">
            <label>
              <input type="checkbox" data-cluster="${esc(cluster.id)}" aria-label="${esc(t('settings.wallets.selectAllAria', {name: cluster.name}))}" ${eligible ? '' : 'disabled'}>
              ${icon('clusters', 'tone-blue')}
              <strong>${esc(cluster.name)}</strong>
            </label>
            <div class="wallet-group-meta">
              <span class="wallet-count${selected ? ' is-active' : ''}" data-count-for="${esc(cluster.id)}">${esc(t('settings.wallets.count', {selected, total: cluster.wallets.length}))}</span>
              <small>${cluster.updatedAt ? esc(t('settings.wallets.updated', {time: fmtDate(cluster.updatedAt)})) : esc(t('settings.wallets.noSnap'))}</small>
            </div>
          </div>
          <div class="wallet-list">
            ${cluster.wallets.length ? cluster.wallets.map(w => {
              const lockedElsewhere = Boolean(w.assignedGroupId);
              const disabled = lockedElsewhere || (w.balance === null && !w.selected);
              return `<label class="wallet-choice${disabled ? ' is-disabled' : ''}">
              <input type="checkbox" name="wallet" value="${esc(w.id)}" data-parent="${esc(cluster.id)}" ${w.selected ? 'checked' : ''} ${disabled ? 'disabled' : ''}>
              <span class="wallet-email">${esc(maskEmail(w.name))}${lockedElsewhere ? ` <span class="rdm-status">${esc(t('group.assignedElsewhere', {group: w.assignedGroupName}))}</span>` : ''}</span>
              <strong class="wallet-balance${w.balance === null ? ' is-unknown' : ''}">${w.balance === null ? esc(t('settings.wallets.noBalance')) : esc(t('plan.pointsUnit', {points: fmtNumber(w.balance, 0)}))}</strong>
            </label>`;
            }).join('') : `<p class="plan-muted" style="padding:12px 14px;margin:0">${esc(t('settings.wallets.emptyAccounts'))}</p>`}
          </div>
        </div>`;
      }).join('') || `<p class="plan-muted">${esc(t('settings.wallets.emptyClusters'))}</p>`}</div>
    </form>
    <p id="planStatus" class="${planStatusErr ? 'plan-error' : ''}" role="${planStatusErr ? 'alert' : 'status'}" aria-live="polite">${esc(planStatusMsg || t('plan.loading'))}</p>` : `<p class="plan-muted">${esc(t('plan.loading'))}</p>`;

    host.innerHTML = `<div class="page-head">
        <div>
          <h1>${esc(t('settings.title'))}</h1>
          <p>${esc(t('settings.subtitle'))}</p>
        </div>
        <div class="page-tools">
          <a class="button button-primary" href="#rewards">${icon('calendar')}<span>${esc(t('settings.planner.viewReport'))}</span></a>
        </div>
      </div>

      ${renderGroupSwitcherHtml(true)}

      <section class="section" style="margin-top:0">
        <div class="section-head">
          <h2 class="section-title">${icon('settings', 'tone-blue section-icon')}<span>${esc(t('settings.planner.title'))}</span></h2>
        </div>
        ${plannerFormHtml}
      </section>

      <section class="section">
        <div class="section-head">
          <h2 class="section-title">${icon('coins', 'tone-green section-icon')}<span>${esc(t('settings.values.title'))}</span></h2>
        </div>
        <p class="plan-muted" style="margin:-6px 0 14px">${esc(t('settings.values.desc'))}</p>
        <form id="rewardValuesForm" class="values-form">
          <label class="field plan-field">
            <span class="plan-field-label">${icon('gift', 'tone-green')}<span>${esc(t('settings.values.basic'))}</span></span>
            <input id="valBasicVnd" type="number" step="1000" min="0" max="1000000000" value="${esc(planState?.rewardValues?.basicRewardValueVnd ?? 50000)}" required>
          </label>
          <label class="field plan-field">
            <span class="plan-field-label">${icon('crown', 'tone-blue')}<span>${esc(t('settings.values.premium'))}</span></span>
            <input id="valPremiumVnd" type="number" step="1000" min="0" max="1000000000" value="${esc(planState?.rewardValues?.premiumRewardValueVnd ?? 100000)}" required>
          </label>
          <div class="values-actions">
            <button id="saveValuesBtn" class="button button-primary" type="submit">${icon('check')}<span>${esc(t('settings.values.saveBtn'))}</span></button>
          </div>
        </form>
      </section>

      <section class="section">
        <div class="section-head">
          <h2 class="section-title">${icon('globe', 'tone-green section-icon')}<span>${esc(t('settings.system.title'))}</span></h2>
        </div>
        <div class="prefs-list">
          <div class="pref-row">
            <div class="pref-info">${icon('globe', 'tone-blue')}<div><strong>${esc(t('settings.system.language'))}</strong><small>${esc(t('settings.system.languageDesc'))}</small></div></div>
            <div class="pref-control">
              <div class="lang-switch" role="group">
                <button type="button" class="lang-btn pref-lang" data-set-lang="vi" aria-pressed="${getLang() === 'vi'}">Tiếng Việt</button>
                <button type="button" class="lang-btn pref-lang" data-set-lang="en" aria-pressed="${getLang() === 'en'}">English</button>
              </div>
            </div>
          </div>
          <div class="pref-row">
            <div class="pref-info">${icon('eyeOff', prefs.maskSensitive ? 'tone-amber' : 'tone-muted')}<div><strong>${esc(t('settings.system.maskSensitive'))}</strong><small>${esc(t('settings.system.maskSensitiveDesc'))}</small></div></div>
            <div class="pref-control">
              <button id="prefMaskSensitive" class="button button-small ${prefs.maskSensitive ? 'button-approve' : ''}" type="button" aria-pressed="${prefs.maskSensitive}">${esc(prefs.maskSensitive ? t('settings.enabled') : t('settings.disabled'))}</button>
            </div>
          </div>
          <div class="pref-row">
            <div class="pref-info">${icon('refresh', 'tone-green')}<div><strong>${esc(t('settings.system.autoRefresh'))}</strong><small>${esc(t('settings.system.autoRefreshDesc'))}</small></div></div>
            <div class="pref-control">
              <button id="prefAutoRefresh" class="button button-small ${prefs.autoRefresh ? 'button-approve' : ''}" type="button" aria-pressed="${prefs.autoRefresh}">${esc(prefs.autoRefresh ? t('settings.enabled') : t('settings.disabled'))}</button>
            </div>
          </div>
          <div class="pref-row">
            <div class="pref-info">${icon('clock', 'tone-muted')}<div><strong>${esc(t('settings.system.interval'))}</strong><small>${esc(t('settings.system.intervalDesc'))}</small></div></div>
            <div class="pref-control">
              <select id="prefInterval" class="pref-select">
                ${[10, 15, 30, 60].map(sec => `<option value="${sec}" ${prefs.intervalSec === sec ? 'selected' : ''}>${esc(t('settings.seconds', {n: sec}))}</option>`).join('')}
              </select>
            </div>
          </div>
          <div class="pref-row">
            <div class="pref-info">${icon('chart', 'tone-blue')}<div><strong>${esc(t('settings.system.defaultRange'))}</strong><small>${esc(t('settings.system.defaultRangeDesc'))}</small></div></div>
            <div class="pref-control">
              <select id="prefRange" class="pref-select">
                <option value="7" ${prefs.defaultRange === 7 ? 'selected' : ''}>${esc(t('home.history.days7'))}</option>
                <option value="30" ${prefs.defaultRange === 30 ? 'selected' : ''}>${esc(t('home.history.days30'))}</option>
              </select>
            </div>
          </div>
          <div class="pref-row">
            <div class="pref-info">${icon('shield', 'tone-green')}<div><strong>${esc(t('settings.system.session'))}</strong><small>${esc(sessionInfo?.username ? t('settings.system.sessionUser', {user: `${sessionInfo.username} (${sessionInfo.role === 'admin' ? t('settings.users.roleAdmin') : t('settings.users.roleUser')})`}) : t('settings.system.sessionDesc'))}</small></div></div>
            <div class="pref-control">
              <button id="prefLogout" class="button button-small button-danger" type="button">${icon('logout')}<span>${esc(t('topbar.signOut'))}</span></button>
            </div>
          </div>
        </div>
      </section>

      <section class="section">
        <div class="section-head">
          <h2 class="section-title">${icon('shield', 'tone-blue section-icon')}<span>${esc(t('settings.account.title'))}</span></h2>
        </div>
        <div class="prefs-list">
          <div class="pref-row">
            <div class="pref-info">${icon('clusters', 'tone-blue')}<div>
              <strong>${esc(t('settings.account.ingestKey'))}</strong>
              <small>${esc(t('settings.account.ingestDesc'))}</small>
              ${sessionInfo?.ingestToken ? `<code class="token-chip">${esc(revealIngestToken ? sessionInfo.ingestToken : `${sessionInfo.ingestToken.slice(0, 6)}••••••••••••••••••••${sessionInfo.ingestToken.slice(-4)}`)}</code>` : ''}
            </div></div>
            <div class="pref-control">
              <button id="toggleIngestToken" class="button button-small" type="button">${esc(revealIngestToken ? t('settings.account.hide') : t('settings.account.show'))}</button>
              <button id="copyIngestToken" class="button button-small" type="button">${esc(t('settings.account.copy'))}</button>
              <button id="regenIngestToken" class="button button-small button-danger" type="button">${esc(t('settings.account.regen'))}</button>
            </div>
          </div>
          <div class="pref-row">
            <div class="pref-info">Authentik SSO</div>
            <a class="button button-small" href="/runs#admin">Phê duyệt và phân quyền</a>
          </div>
        </div>
      </section>`;

    if (cfg) {
      syncGroupChecks(host);
      const form = $('#planForm', host);
      form.addEventListener('submit', e => e.preventDefault());
      form.addEventListener('input', e => {
        if (e.target.dataset.cluster) {
          host.querySelectorAll('input[name=wallet]').forEach(inp => {
            if (inp.dataset.parent === e.target.dataset.cluster && !inp.disabled) inp.checked = e.target.checked;
          });
        }
        syncGroupChecks(host);
        planEditing = true;
        planGeneration++;
        planReport = null;
        setPlanStatus(t('plan.invalidated'));
        clearTimeout(planSaveTimer);
        planSaveTimer = setTimeout(() => savePlanner(form), 450);
      });
    }

    wireGroupSwitcher(host);
    $('#rewardValuesForm', host)?.addEventListener('submit', async e => {
      e.preventDefault();
      const btn = $('#saveValuesBtn', host);
      btn.disabled = true;
      try {
        planState = await api(`/api/reward-plan/values${groupQuery()}`, {
          method: 'PUT',
          body: JSON.stringify({
            basicRewardValueVnd: Number($('#valBasicVnd', host).value),
            premiumRewardValueVnd: Number($('#valPremiumVnd', host).value),
          }),
        });
        showNotice(t('settings.values.saved'));
        await fetchPlanReport(++planGeneration);
      } catch (err) { showNotice(err.message, 'error'); }
      finally { btn.disabled = false; }
    });
    host.querySelectorAll('.pref-lang').forEach(btn => {
      btn.addEventListener('click', () => setLang(btn.dataset.setLang));
    });
    $('#prefMaskSensitive', host).addEventListener('click', () => {
      prefs.maskSensitive = !prefs.maskSensitive;
      savePrefs();
      renderSettings();
    });
    $('#prefAutoRefresh', host).addEventListener('click', () => {
      prefs.autoRefresh = !prefs.autoRefresh;
      savePrefs();
      resetRefreshTimer();
      renderSettings();
    });
    $('#prefInterval', host).addEventListener('change', e => {
      prefs.intervalSec = Number(e.target.value);
      savePrefs();
      resetRefreshTimer();
    });
    $('#prefRange', host).addEventListener('change', e => {
      prefs.defaultRange = Number(e.target.value);
      selectedHistoryDays = prefs.defaultRange;
      savePrefs();
    });
    $('#prefLogout', host).addEventListener('click', doLogout);

    $('#toggleIngestToken', host)?.addEventListener('click', () => {
      revealIngestToken = !revealIngestToken;
      renderSettings();
    });
    $('#copyIngestToken', host)?.addEventListener('click', async () => {
      if (!sessionInfo?.ingestToken) return;
      try {
        await navigator.clipboard.writeText(sessionInfo.ingestToken);
        showNotice(t('settings.account.copied'));
      } catch {
        revealIngestToken = true;
        renderSettings();
      }
    });
    $('#regenIngestToken', host)?.addEventListener('click', async () => {
      if (!window.confirm(t('settings.account.confirmRegen'))) return;
      try {
        const res = await api('/api/account/ingest-token/regenerate', {method: 'POST', body: '{}'});
        if (sessionInfo) sessionInfo.ingestToken = res.ingestToken;
        revealIngestToken = true;
        showNotice(t('settings.account.regenerated'));
        renderSettings();
      } catch (err) { showNotice(err.message, 'error'); }
    });
  }

  function syncGroupChecks(root) {
    root.querySelectorAll('[data-cluster]').forEach(group => {
      const id = group.dataset.cluster;
      const inputs = [...root.querySelectorAll('input[name=wallet]')].filter(el => el.dataset.parent === id);
      const eligible = inputs.filter(el => !el.disabled);
      const checkedAll = inputs.filter(el => el.checked).length;
      const selected = eligible.filter(el => el.checked).length;
      group.checked = eligible.length > 0 && selected === eligible.length;
      group.indeterminate = selected > 0 && selected < eligible.length;
      const badge = root.querySelector(`[data-count-for="${CSS.escape(id)}"]`);
      if (badge) {
        badge.textContent = t('settings.wallets.count', {selected: checkedAll, total: inputs.length});
        badge.classList.toggle('is-active', checkedAll > 0);
      }
    });
  }

  function setPlanStatus(message, error = false) {
    planStatusMsg = message;
    planStatusErr = error;
    const el = $('#planStatus');
    if (el) {
      el.textContent = message;
      el.setAttribute('role', error ? 'alert' : 'status');
      el.classList.toggle('plan-error', error);
    }
  }

  async function savePlanner(form) {
    if (planBusy) { planRefreshQueued = true; return; }
    planBusy = true;
    const gen = planGeneration;
    try {
      if (!form.reportValidity()) throw new Error(t('settings.error.validate'));
      const data = new FormData(form);
      const config = {};
      for (const k of ['basicRewardCost', 'premiumRewardCost', 'rewardDurationDays', 'averageDailyPoints']) config[k] = Number(data.get(k));
      config.currentRewardExpiresAt = data.get('currentRewardExpiresAt') ? new Date(data.get('currentRewardExpiresAt')).toISOString() : null;
      const body = {version: planState.version, config, selectedWalletIds: data.getAll('wallet')};
      planState = await api(`/api/reward-plan${groupQuery()}`, {method: 'PUT', body: JSON.stringify(body)});
      if (gen === planGeneration) {
        planEditing = false;
        await fetchPlanReport(gen);
        loadAllGroupsSummary();
      }
    } catch (err) {
      setPlanStatus(err.message, true);
    } finally {
      planBusy = false;
      if (gen !== planGeneration && planEditing) savePlanner(form);
      else if (planRefreshQueued && !planEditing) { planRefreshQueued = false; loadPlanner(); }
    }
  }

  async function fetchPlanReport(gen = planGeneration) {
    const result = await api(`/api/reward-plan/report${groupQuery()}`);
    if (gen !== planGeneration) return;
    if (result.version !== planState.version || result.inputRevision !== planState.inputRevision) {
      planRefreshQueued = true;
      setPlanStatus(t('plan.snapshotChanged'));
      return;
    }
    planReport = result;
    setPlanStatus(t('plan.savedStatus', {count: result.selectedCount, time: fmtDate(result.generatedAt)}));
    if (activeRoute === 'accounts' || activeRoute === 'rewards' || activeRoute === 'home') renderCurrentView();
  }

  async function loadAllGroupsSummary() {
    try {
      allGroupsSummary = await api('/api/reward-plan/summary');
      groupsSummaryError = '';
      if (activeRoute === 'home') renderHome();
    } catch (err) {
      groupsSummaryError = err.message || 'Error';
      if (activeRoute === 'home') renderHome();
    }
  }

  async function loadPlanner() {
    if (planBusy || planEditing) return;
    planBusy = true;
    const gen = ++planGeneration;
    try {
      planState = await api(`/api/reward-plan${groupQuery()}`);
      if (planState.groupId && planState.groupId !== activeGroupId) {
        activeGroupId = planState.groupId;
        localStorage.setItem(GROUP_KEY, activeGroupId);
      }
      if (activeRoute === 'settings') renderSettings();
      await fetchPlanReport(gen);
    } catch (err) {
      setPlanStatus(err.message, true);
    } finally {
      planBusy = false;
      if (planRefreshQueued && !planEditing) { planRefreshQueued = false; loadPlanner(); }
    }
  }

  async function loadDashboard() {
    if (dashboardLoading) return;
    dashboardLoading = true;
    try {
      dashboard = await api('/api/dashboard');
      loadAccountTotps({ updateDom: false }).then(() => updateCentralTotpDom());
      dashboardError = '';
      lastUpdatedAt = new Date();
      setConnection(true);
      const pending = dashboard.pendingClusters?.length || 0;
      const badge = $('#navPendingBadge');
      if (badge) {
        badge.textContent = String(pending);
        badge.hidden = pending === 0;
      }
      if (activeRoute !== 'settings') renderCurrentView();
    } catch (err) {
      if (err.message === t('settings.error.session')) return;
      dashboardError = err.message || 'Error';
      setConnection(false, err.message);
      if (!dashboard && activeRoute === 'home') renderHome();
    } finally {
      dashboardLoading = false;
    }
  }

  async function loadSession() {
    try {
      sessionInfo = await api('/api/session');
      if (activeRoute === 'settings') renderSettings();
    } catch {}
  }

  async function doLogout() {
    let target = '/login';
    try {
      const resp = await fetch('/api/logout', { method: 'POST' });
      const data = await resp.json().catch(() => null);
      if (data && data.ssoLogoutUrl) target = data.ssoLogoutUrl;
    } finally {
      location.replace(target);
    }
  }

  function resetRefreshTimer() {
    clearInterval(refreshTimer);
    if (!prefs.autoRefresh) return;
    refreshTimer = setInterval(async () => {
      if (document.hidden || rdmEditorOpen) return;
      await loadDashboard();
      if (!planBusy && !planEditing && planState) {
        try {
          const fresh = await api(`/api/reward-plan${groupQuery()}`);
          const expired = planReport && planReport.dueDay > 0 && Date.parse(planState.effectiveExpiresAt || '') <= Date.now();
          if (fresh.version !== planState.version || fresh.inputRevision !== planState.inputRevision || expired) {
            await loadPlanner();
            loadAllGroupsSummary();
          }
        } catch {}
      }
    }, prefs.intervalSec * 1000);
  }

  // Event wiring
  window.addEventListener('hashchange', () => { navigate(); window.scrollTo(0, 0); });
  document.querySelectorAll('.lang-btn[data-lang]').forEach(btn => {
    btn.addEventListener('click', () => setLang(btn.dataset.lang));
  });
  $('#logout').addEventListener('click', doLogout);
  onLangChange(() => {
    syncStaticI18n();
    if (dashboard) setConnection(true);
    renderCurrentView();
  });

  // Boot
  syncStaticI18n();
  navigate();
  loadSession();
  loadDashboard();
  loadPlanner();
  loadAllGroupsSummary();
  resetRefreshTimer();
  connectCentralEvents();
})();
