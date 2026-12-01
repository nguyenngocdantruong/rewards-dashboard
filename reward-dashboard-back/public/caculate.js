'use strict';
(() => {
  const {t, translateBackend, getLang, setLang, onLangChange, fmtNumber, fmtDate, fmtTime} = window.I18N;
  const {icon} = window.ICONS;
  const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[ch]));
  const $ = (sel, root = document) => root.querySelector(sel);

  const STORAGE_KEY = 'rewards_public_calc_v1';
  const PASS_KEY = 'rewards_public_calc_pass';
  const SAMPLE_WALLETS = [
    {name: 'Account 1', balance: 4261},
    {name: 'Account 2', balance: 3932},
    {name: 'Account 3', balance: 2376},
    {name: 'Account 4', balance: 458},
    {name: 'Account 5', balance: 1605},
    {name: 'Account 6', balance: 1104},
    {name: 'Account 7', balance: 1069},
    {name: 'Account 8', balance: 975},
  ];
  const DEFAULT_CONFIG = {
    basicRewardCost: 3000,
    premiumRewardCost: 5400,
    rewardDurationDays: 3,
    averageDailyPoints: 150,
  };

  function loadSaved() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
      if (raw && raw.config && Array.isArray(raw.wallets)) {
        return {
          config: {...DEFAULT_CONFIG, ...raw.config},
          wallets: raw.wallets.map((w, i) => ({name: String(w.name ?? `Account ${i + 1}`), balance: w.balance ?? ''})),
        };
      }
    } catch {}
    return {
      config: {...DEFAULT_CONFIG},
      wallets: [
        {name: 'Account 1', balance: 3500},
        {name: 'Account 2', balance: 2200},
        {name: 'Account 3', balance: 1500},
      ],
    };
  }

  let state = loadSaved();
  let report = null;
  let statusMsg = '';
  let statusErr = false;
  let calcTimer = null;
  let calcGen = 0;

  let passToken = '';
  let passExpiresAt = 0;
  let challenge = null;
  let verifyErr = '';

  try {
    const savedPass = JSON.parse(sessionStorage.getItem(PASS_KEY) || 'null');
    if (savedPass?.passToken && savedPass.expiresAt > Date.now() + 5000) {
      passToken = savedPass.passToken;
      passExpiresAt = savedPass.expiresAt;
    }
  } catch {}

  function hasValidPass() {
    return Boolean(passToken && passExpiresAt > Date.now() + 5000);
  }
  function savePass(token, exp) {
    passToken = token;
    passExpiresAt = exp;
    try { sessionStorage.setItem(PASS_KEY, JSON.stringify({passToken: token, expiresAt: exp})); } catch {}
  }
  function clearPass() {
    passToken = '';
    passExpiresAt = 0;
    try { sessionStorage.removeItem(PASS_KEY); } catch {}
  }

  function persist() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch {}
  }

  function formatWhen(item) {
    if (item?.day == null) return t('plan.when.unknown');
    const rel = item.day < 1e-7 ? t('plan.when.today') : t('plan.when.afterDays', {days: fmtNumber(item.day)});
    return `${rel} · ${fmtDate(item.at)}`;
  }

  function syncTopbarI18n() {
    document.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = t(el.dataset.i18n); });
    document.querySelectorAll('.lang-btn').forEach(btn => {
      btn.setAttribute('aria-pressed', String(btn.dataset.lang === getLang()));
    });
    document.title = `${t('calc.title')} · Rewards Calculator`;
  }

  function renderResultsHtml() {
    if (!hasValidPass()) return `<p class="plan-muted">${esc(t('calc.verify.needed'))}</p>`;
    if (!report) return `<p class="plan-muted">${esc(t('plan.loading'))}</p>`;
    if (report.error) {
      return `<div class="plan-alert"><div class="plan-alert-body">${icon('alert', 'tone-amber')}<p>${esc(translateBackend(report.error))}</p></div></div>`;
    }
    const r = report;
    const supportStr = t('plan.pointsUnit', {points: fmtNumber(r.support.points)});
    const supportTone = r.support.points > 0 ? 'amber' : 'green';
    const supportNote = r.support.events.length
      ? `${r.support.events.map(e => `${t('plan.pointsUnit', {points: fmtNumber(e.points)})} → ${esc(e.account)}, ${esc(fmtDate(e.at))}`).join('<br>')}${r.support.infinite ? '' : `<br>${esc(t('plan.metric.supportMore', {cycles: r.support.horizonCycles}))}`}`
      : esc(t('plan.metric.supportNone'));
    const premiumTone = r.premiumStart.day !== null ? 'blue' : 'muted';
    const premiumNote = r.premiumStart.day !== null
      ? t('plan.metric.premiumStartNote', {account: r.premiumStart.account, cluster: ''})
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
        ${item(t('plan.metric.supportNow'), esc(supportStr), supportNote, r.support.points > 0 ? 'alert' : 'shield', supportTone)}
        ${item(t('plan.metric.autonomy'), esc(r.autonomy.permanent ? formatWhen(r.autonomy) : t('plan.metric.autonomyNever')), esc(r.autonomy.permanent ? t('plan.metric.autonomyPermanent') : translateBackend(r.autonomy.reason)), r.autonomy.permanent ? 'infinity' : 'alert', autonomyTone)}
        ${item(t('plan.metric.sustainable'), esc(ratioVal), esc(translateBackend(r.sustainablePremium.reason)), 'percent', ratioTone)}
        ${item(t('plan.metric.next'), `${esc(r.next.account)} <span class="reward-badge ${nextIsPrem ? 'is-premium' : 'is-basic'}">${icon(nextIsPrem ? 'crown' : 'gift')}<span>${esc(nextLabel)}</span></span>`, esc(`${fmtDate(r.next.at)} · ${fmtNumber(r.next.before)} → ${fmtNumber(r.next.after)}${r.next.support ? t('plan.metric.nextSupport', {points: fmtNumber(r.next.support)}) : ''}`), 'arrowRight', nextIsPrem ? 'blue' : 'green')}
      </dl>
      <p class="plan-muted plan-footnote">${esc(t('plan.footnote', {when: t('plan.footnote.today')}))}</p>`;
  }

  function renderScheduleHtml() {
    if (!report || report.error || !report.transactions?.length) {
      return `<p class="plan-muted">${esc(t('plan.noSchedule'))}</p>`;
    }
    const r = report;
    return `<p class="plan-muted">${esc(t('plan.scheduleDesc', {date: fmtDate(r.dueAt)}))}</p>
      <div class="table-wrap" tabindex="0">
        <table>
          <thead><tr>
            <th>${esc(t('plan.col.date'))}</th>
            <th>${esc(t('calc.col.name'))}</th>
            <th>${esc(t('plan.col.reward'))}</th>
            <th>${esc(t('plan.col.before'))}</th>
            <th>${esc(t('plan.col.support'))}</th>
            <th>${esc(t('plan.col.cost'))}</th>
            <th>${esc(t('plan.col.after'))}</th>
          </tr></thead>
          <tbody>${r.transactions.map((tx, idx) => {
            const isPrem = tx.rewardId === 'premium';
            const label = isPrem ? t('plan.reward.premium') : t('plan.reward.basic');
            const rel = tx.day < 1e-7 ? t('plan.when.today') : t('plan.when.afterDays', {days: fmtNumber(tx.day)});
            return `<tr class="${idx === 0 ? 'is-next' : ''}${isPrem ? ' is-premium-row' : ''}">
              <td class="mono">${esc(fmtDate(tx.at))}<small>${esc(rel)}</small></td>
              <td><strong>${esc(tx.account)}</strong></td>
              <td><span class="reward-badge ${isPrem ? 'is-premium' : 'is-basic'}">${icon(isPrem ? 'crown' : 'gift')}<span>${esc(label)}</span></span></td>
              <td class="mono">${fmtNumber(tx.before)}</td>
              <td class="mono">${tx.support ? `<span class="support-badge">+${fmtNumber(tx.support)}</span>` : '<span class="tone-muted">—</span>'}</td>
              <td class="mono">${fmtNumber(tx.cost)}</td>
              <td class="mono">${fmtNumber(tx.after)}</td>
            </tr>`;
          }).join('')}</tbody>
        </table>
      </div>`;
  }

  function renderWalletRows() {
    const list = $('#walletRows');
    const countEl = $('#walletCountBadge');
    if (countEl) countEl.textContent = t('calc.walletCount', {count: state.wallets.length});
    if (!list) return;
    if (!state.wallets.length) {
      list.innerHTML = `<div class="empty">${esc(t('calc.emptyWallets'))}</div>`;
      return;
    }
    list.innerHTML = `<div class="manual-wallet-list">${state.wallets.map((w, idx) => `<div class="manual-wallet-row" data-idx="${idx}">
      <span class="manual-idx">${idx + 1}</span>
      <input type="text" class="manual-input" data-field="name" value="${esc(w.name)}" maxlength="80" placeholder="${esc(t('calc.placeholder.name', {n: idx + 1}))}" aria-label="${esc(t('calc.col.name'))} ${idx + 1}">
      <input type="number" class="manual-input manual-points" data-field="balance" value="${esc(w.balance)}" min="0" step="1" placeholder="${esc(t('calc.placeholder.points'))}" aria-label="${esc(t('calc.col.points'))} ${idx + 1}">
      <button type="button" class="button button-small button-danger manual-remove" data-remove="${idx}" aria-label="${esc(t('calc.removeAria'))}">${icon('trash')}</button>
    </div>`).join('')}</div>`;
  }

  function renderVerifyBar() {
    const host = $('#verifyHost');
    if (!host) return;
    if (hasValidPass()) {
      host.innerHTML = `<div class="verify-bar is-verified"><span class="verify-prompt">${icon('shield', 'tone-green')}<span>${esc(t('calc.verify.verified'))}</span></span></div>`;
      return;
    }
    const q = challenge ? challenge.question : '…';
    host.innerHTML = `<div class="verify-bar">
      <span class="verify-prompt">${icon('shield', 'tone-blue')}<span>${esc(t('calc.verify.prompt'))}</span></span>
      <form id="verifyForm" class="verify-form">
        <span class="verify-question">${esc(q)}</span>
        <input id="verifyAnswer" class="verify-input" type="number" inputmode="numeric" required placeholder="${esc(t('calc.verify.placeholder'))}" aria-label="${esc(t('calc.verify.placeholder'))}">
        <button id="verifySubmit" class="button button-primary button-small" type="submit">${esc(t('calc.verify.submit'))}</button>
        <button id="verifyRefresh" class="button button-small" type="button" title="${esc(t('calc.verify.refresh'))}" aria-label="${esc(t('calc.verify.refresh'))}">${icon('refresh')}</button>
      </form>
      ${verifyErr ? `<p class="verify-error" role="alert">${esc(verifyErr)}</p>` : ''}
    </div>`;

    $('#verifyRefresh', host).addEventListener('click', () => loadChallenge());
    $('#verifyForm', host).addEventListener('submit', async e => {
      e.preventDefault();
      if (!challenge) return;
      const ans = $('#verifyAnswer', host).value;
      const btn = $('#verifySubmit', host);
      btn.disabled = true;
      verifyErr = '';
      try {
        const res = await fetch('/api/public/verify', {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({token: challenge.token, answer: ans}),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          verifyErr = translateBackend(data.error) || `HTTP ${res.status}`;
          renderVerifyBar();
          if (res.status === 400 && /hết hạn|sử dụng|expired|used/i.test(data.error || '')) loadChallenge();
          return;
        }
        savePass(data.passToken, data.expiresAt);
        challenge = null;
        renderVerifyBar();
        runCalc();
      } catch (err) {
        verifyErr = err.message;
        renderVerifyBar();
      }
    });
  }

  async function loadChallenge() {
    try {
      const res = await fetch('/api/public/challenge', {cache: 'no-store'});
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        verifyErr = translateBackend(data.error) || `HTTP ${res.status}`;
      } else {
        challenge = data;
        verifyErr = '';
      }
    } catch (err) {
      verifyErr = err.message;
    }
    renderVerifyBar();
  }

  function updateResultsDom() {
    const resEl = $('#calcResults');
    const schEl = $('#calcSchedule');
    const stEl = $('#calcStatus');
    if (resEl) resEl.innerHTML = renderResultsHtml();
    if (schEl) schEl.innerHTML = renderScheduleHtml();
    if (stEl) {
      stEl.textContent = statusMsg;
      stEl.classList.toggle('plan-error', statusErr);
      stEl.setAttribute('role', statusErr ? 'alert' : 'status');
    }
  }

  function renderShell() {
    const root = $('#calcApp');
    const c = state.config;
    const field = (key, labelKey, iconName, tone, min, max) => `<label class="field plan-field">
      <span class="plan-field-label">${icon(iconName, tone ? `tone-${tone}` : '')}<span>${esc(t(labelKey))}</span></span>
      <input name="${key}" type="number" step="1" min="${min}" max="${max}" value="${esc(c[key])}" required>
    </label>`;

    root.innerHTML = `<div class="page-head">
        <div>
          <h1>${esc(t('calc.title'))}</h1>
          <p>${esc(t('calc.subtitle'))}</p>
        </div>
        <div class="page-tools">
          <button id="calcRunBtn" class="button button-primary" type="button">${icon('refresh')}<span>${esc(t('calc.run'))}</span></button>
        </div>
      </div>

      <section class="section" style="margin-top:0">
        <div class="section-head">
          <h2 class="section-title">${icon('settings', 'tone-blue section-icon')}<span>${esc(t('calc.configTitle'))}</span></h2>
        </div>
        <form id="calcConfigForm" class="plan-fields">
          ${field('basicRewardCost', 'settings.field.basicCost', 'gift', 'green', 1, 1e9)}
          ${field('premiumRewardCost', 'settings.field.premiumCost', 'crown', 'blue', 1, 1e9)}
          ${field('rewardDurationDays', 'calc.field.duration', 'clock', 'muted', 1, 365)}
          ${field('averageDailyPoints', 'calc.field.dailyPoints', 'trend', 'green', 0, 1e9)}
        </form>
      </section>

      <section class="section">
        <div class="section-head">
          <h2 class="section-title">${icon('wallet', 'tone-green section-icon')}<span>${esc(t('calc.walletsTitle'))}</span></h2>
          <span id="walletCountBadge" class="section-count"></span>
        </div>
        <p class="plan-muted" style="margin:-4px 0 12px">${esc(t('calc.walletsNote'))}</p>
        <div class="manual-toolbar">
          <button id="addWalletBtn" class="button button-primary" type="button">${icon('plus')}<span>${esc(t('calc.addWallet'))}</span></button>
          <button id="loadSampleBtn" class="button" type="button">${icon('coins', 'tone-blue')}<span>${esc(t('calc.loadSample'))}</span></button>
          <button id="clearWalletsBtn" class="button button-danger" type="button">${icon('trash')}<span>${esc(t('calc.clearAll'))}</span></button>
        </div>
        <div id="walletRows"></div>
        <div id="verifyHost"></div>
        <p id="calcStatus" class="calc-status" role="status" aria-live="polite"></p>
      </section>

      <section class="section">
        <div class="section-head">
          <h2 class="section-title">${icon('chart', 'tone-green section-icon')}<span>${esc(t('accounts.planSummary.title'))}</span></h2>
        </div>
        <div id="calcResults"></div>
      </section>

      <section class="section">
        <div class="section-head">
          <h2 class="section-title">${icon('calendar', 'tone-blue section-icon')}<span>${esc(t('accounts.schedule.title'))}</span></h2>
        </div>
        <div id="calcSchedule"></div>
      </section>`;

    renderWalletRows();
    renderVerifyBar();
    updateResultsDom();

    const cfgForm = $('#calcConfigForm', root);
    cfgForm.addEventListener('submit', e => e.preventDefault());
    cfgForm.addEventListener('input', e => {
      const {name, value} = e.target;
      if (name in state.config) {
        state.config[name] = value === '' ? '' : Number(value);
        persist();
        scheduleCalc();
      }
    });

    const rowsHost = $('#walletRows', root);
    rowsHost.addEventListener('input', e => {
      const row = e.target.closest('.manual-wallet-row');
      if (!row) return;
      const idx = Number(row.dataset.idx);
      const f = e.target.dataset.field;
      if (!state.wallets[idx]) return;
      state.wallets[idx][f] = f === 'balance' ? (e.target.value === '' ? '' : Number(e.target.value)) : e.target.value;
      persist();
      scheduleCalc();
    });
    rowsHost.addEventListener('keydown', e => {
      if (e.key === 'Enter' && e.target.matches('.manual-points')) {
        e.preventDefault();
        addWallet(true);
      }
    });
    rowsHost.addEventListener('click', e => {
      const btn = e.target.closest('[data-remove]');
      if (!btn) return;
      const idx = Number(btn.dataset.remove);
      state.wallets.splice(idx, 1);
      persist();
      renderWalletRows();
      scheduleCalc(50);
    });

    $('#addWalletBtn', root).addEventListener('click', () => addWallet(true));
    $('#loadSampleBtn', root).addEventListener('click', () => {
      state.config = {...DEFAULT_CONFIG};
      state.wallets = SAMPLE_WALLETS.map(w => ({...w}));
      persist();
      renderShell();
      runCalc();
    });
    $('#clearWalletsBtn', root).addEventListener('click', () => {
      state.wallets = [];
      persist();
      renderWalletRows();
      runCalc();
    });
    $('#calcRunBtn', root).addEventListener('click', runCalc);
  }

  function addWallet(focusNew = false) {
    if (state.wallets.length >= 200) return;
    state.wallets.push({name: `Account ${state.wallets.length + 1}`, balance: 0});
    persist();
    renderWalletRows();
    if (focusNew) {
      const inputs = document.querySelectorAll('.manual-wallet-row .manual-points');
      const last = inputs[inputs.length - 1];
      if (last) { last.focus(); last.select(); }
    }
    scheduleCalc(100);
  }

  function scheduleCalc(delay = 280) {
    if (!hasValidPass()) return;
    clearTimeout(calcTimer);
    statusMsg = t('plan.loading');
    statusErr = false;
    const stEl = $('#calcStatus');
    if (stEl) { stEl.textContent = statusMsg; stEl.classList.remove('plan-error'); }
    calcTimer = setTimeout(runCalc, delay);
  }

  async function runCalc() {
    if (!hasValidPass()) {
      renderVerifyBar();
      if (!challenge) loadChallenge();
      updateResultsDom();
      return;
    }
    const gen = ++calcGen;
    try {
      const res = await fetch('/api/public/calculate', {
        method: 'POST',
        cache: 'no-store',
        headers: {'Content-Type': 'application/json', 'X-Calc-Pass': passToken},
        body: JSON.stringify({config: state.config, wallets: state.wallets, passToken}),
      });
      const data = await res.json().catch(() => ({}));
      if (gen !== calcGen) return;
      if (res.status === 403 && data.requireVerify) {
        clearPass();
        report = null;
        statusMsg = translateBackend(data.error);
        statusErr = true;
        loadChallenge();
      } else if (!res.ok) {
        report = {error: data.error || `HTTP ${res.status}`};
        statusMsg = translateBackend(report.error);
        statusErr = true;
      } else {
        report = data;
        if (data.error) {
          statusMsg = translateBackend(data.error);
          statusErr = true;
        } else {
          statusMsg = t('calc.statusReady', {count: data.selectedCount, time: fmtTime()});
          statusErr = false;
        }
      }
    } catch (err) {
      if (gen !== calcGen) return;
      report = {error: err.message};
      statusMsg = err.message;
      statusErr = true;
    }
    updateResultsDom();
  }

  document.querySelectorAll('.lang-btn[data-lang]').forEach(btn => {
    btn.addEventListener('click', () => setLang(btn.dataset.lang));
  });
  onLangChange(() => {
    syncTopbarI18n();
    renderShell();
  });

  syncTopbarI18n();
  renderShell();
  runCalc();
})();
