"use strict";

(() => {
  const { t, getLang, setLang, onLangChange } = window.PM_I18N;
  const THEME_KEY = "ts_proxy_manager_theme";

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  function esc(str) {
    return String(str ?? "").replace(/[&<>"']/g, (ch) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    })[ch]);
  }

  async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      if (!document.execCommand("copy")) throw new Error("Copy failed");
    } finally {
      document.body.removeChild(ta);
    }
  }

  async function api(method, path, body) {
    const opts = { method, headers: { Accept: "application/json" } };
    if (body !== undefined) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(path, opts);
    const raw = await res.text();
    let data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
    if (!res.ok) {
      const err = new Error(data?.error === "Invalid TS_AUTHKEY format"
        ? t("set.invalidKey") : data?.error || `HTTP ${res.status}`);
      err.status = res.status;
      err.body = data;
      throw err;
    }
    return data ?? {};
  }

  function toast(message, tone = "default") {
    const stack = $("#toastStack");
    if (!stack) return;
    const node = document.createElement("div");
    node.className = `toast${tone !== "default" ? ` is-${tone}` : ""}`;
    const iconName =
      tone === "positive"
        ? "ph-check-circle"
        : tone === "negative"
          ? "ph-x-circle"
          : tone === "amber"
            ? "ph-warning-circle"
            : "ph-info";
    node.innerHTML = `<i class="ph ${iconName}" aria-hidden="true"></i><span>${esc(message)}</span>`;
    stack.appendChild(node);
    setTimeout(() => node.remove(), 4200);
  }

  // ── Theme (Light / Dark persisted in localStorage) ─────────────────────────

  function getTheme() {
    return document.documentElement.dataset.theme === "light" ? "light" : "dark";
  }

  function applyTheme(theme, persist = true) {
    const next = theme === "light" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    const meta = $("#themeColorMeta");
    if (meta) meta.setAttribute("content", next === "light" ? "#f6f8fa" : "#0d1117");
    if (persist) {
      try { localStorage.setItem(THEME_KEY, next); } catch {}
    }
    syncThemeButton();
  }

  function syncThemeButton() {
    const isLight = getTheme() === "light";
    const btn = $("#themeToggleBtn");
    if (!btn) return;
    const label = t(isLight ? "theme.toDark" : "theme.toLight");
    btn.setAttribute("aria-label", label);
    btn.setAttribute("title", label);
  }

  // ── Static i18n Synchronization ────────────────────────────────────────────

  function syncStaticI18n() {
    document.title = t("app.title");
    $$("[data-i18n]").forEach((el) => {
      el.textContent = t(el.dataset.i18n);
    });
    $$("[data-i18n-html]").forEach((el) => {
      el.innerHTML = t(el.dataset.i18nHtml);
    });
    $$("[data-i18n-placeholder]").forEach((el) => {
      el.placeholder = t(el.dataset.i18nPlaceholder);
    });
    $$("[data-i18n-title]").forEach((el) => {
      el.title = t(el.dataset.i18nTitle);
    });
    $$("[data-i18n-aria-label]").forEach((el) => {
      el.setAttribute("aria-label", t(el.dataset.i18nAriaLabel));
    });
    const lang = getLang();
    $$(".lang-btn[data-lang]").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(btn.dataset.lang === lang));
    });
    syncThemeButton();
  }

  const state = {
    activeTab: "nodes",
    data: null,
    discoveredPeers: [],
    testingNodeIds: new Set(),
    armedDeleteNodeId: null,
    armedDeleteAccountIdx: null,
    editingNodeId: null,
    editingAccountIdx: null,
    editingAccountExistingSecrets: { password: "", totpSecret: "" },
    pendingOpen: false,
    restarting: false,
  };

  // ── Navigation ─────────────────────────────────────────────────────────────

  function setTab(tab, pushHash = true) {
    const valid = ["nodes", "settings"].includes(tab) ? tab : "nodes";
    state.activeTab = valid;
    if (pushHash && location.hash !== `#${valid}`) {
      history.replaceState(null, "", `#${valid}`);
    }
    $$(".nav-tab").forEach((btn) => {
      const active = btn.dataset.tab === valid;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", String(active));
    });
    $("#viewNodes").hidden = valid !== "nodes";
    $("#viewAccounts").hidden = valid !== "accounts";
    $("#viewSettings").hidden = valid !== "settings";
  }

  // ── Rendering: Header & Pending Changes ────────────────────────────────────

  function formatPendingItem(c) {
    if (getLang() === "vi") return c.summary;
    if (c.type === "added") return `Add ACCOUNT_${c.index} (${c.email})`;
    if (c.type === "deleted") return `Delete ACCOUNT_${c.index} (${c.email})`;
    return `Update ACCOUNT_${c.index} (${c.email})`;
  }

  function renderTopbar() {
    const d = state.data;
    if (!d) return;

    $("#adminUsername").textContent = d.user?.username || "admin";
    $("#tabCountNodes").textContent = String((d.nodes || []).length);
    $("#tabCountAccounts").textContent = String((d.accounts || []).length);

    const pending = d.pending || { hasChanges: false, count: 0, changes: [] };
    const pill = $("#pendingDetailsBtn");
    pill.hidden = !pending.hasChanges;
    if (pending.hasChanges) {
      $("#pendingLabel").textContent = t("bot.pendingBadge", { count: pending.count });
    } else if ($("#botRunningWarning").hidden) {
      state.pendingOpen = false;
    }

    const restartBtn = $("#globalRestartBotBtn");
    const busy = Boolean(state.restarting || d.restartInFlight);
    restartBtn.disabled = busy || !d.restartHelperConfigured;
    restartBtn.title = t(d.restartHelperConfigured ? "bot.restartTitle" : "bot.restartDisabled");
    $("#globalRestartLabel").textContent = t(busy ? "bot.restarting" : "bot.restart");

    const botStateText = !d.botStatus?.reachable
      ? t("bot.stateOffline")
      : d.botStatus.botRunning
        ? t("bot.stateRunning", { state: d.botStatus.state })
        : t("bot.stateIdle");
    $("#botStateSummary").textContent = botStateText;

    const listEl = $("#pendingChangeList");
    if (pending.changes?.length) {
      listEl.innerHTML = pending.changes.map((c) => `<li>${esc(formatPendingItem(c))}</li>`).join("");
      $("#pendingDrawerTitle").textContent = t("bot.pendingDrawerTitle", { count: pending.count });
    } else {
      listEl.innerHTML = "";
      $("#pendingDrawerTitle").textContent = t("bot.pendingAllSynced");
    }

    const showDrawer = state.pendingOpen || !$("#botRunningWarning").hidden;
    $("#pendingPopover").hidden = !showDrawer;
    pill.setAttribute("aria-expanded", String(showDrawer));
  }

  // ── Rendering: Exit Nodes Tab ──────────────────────────────────────────────

  function nodeStatusBadge(node) {
    const rt = node.runtime || {};
    if (!node.enabled) {
      return { cls: "", label: t("nodes.status.stopped"), detail: "" };
    }
    if (rt.state === "running") {
      if (node.exitNode && rt.exitNodeOnline === false) {
        return { cls: "is-amber", label: t("nodes.status.exitOffline"), detail: rt.exitNodeName || node.exitNode };
      }
      if (node.exitNode && rt.exitNodeActive) {
        return { cls: "is-positive", label: t("nodes.status.active"), detail: rt.exitNodeName || node.exitNode };
      }
      return {
        cls: "is-positive",
        label: t(node.exitNode ? "nodes.status.connected" : "nodes.status.noExit"),
        detail: rt.selfIp || "",
      };
    }
    if (rt.state === "needs_login") {
      return { cls: "is-amber", label: t("nodes.status.needsLogin"), detail: "" };
    }
    if (rt.state === "starting") {
      return { cls: "is-amber", label: t("nodes.status.starting"), detail: "" };
    }
    return { cls: "is-negative", label: t("nodes.status.error"), detail: rt.lastError || "" };
  }

  function renderNodes() {
    const d = state.data;
    if (!d) return;
    const nodes = d.nodes || [];

    const runningCount = nodes.filter((n) => n.enabled && n.runtime?.state === "running").length;
    const issueCount = nodes.filter(
      (n) => n.enabled && (n.runtime?.state === "needs_login" || n.runtime?.state === "error"),
    ).length;

    $("#statTotalNodes").textContent = String(nodes.length);
    $("#statRunningNodes").textContent = String(runningCount);
    $("#statIssueNodes").textContent = String(issueCount);

    const botEl = $("#statBotState");
    botEl.className = "stat-value";
    if (!d.botStatus?.reachable) {
      botEl.textContent = "Offline";
      botEl.classList.add("tone-negative");
    } else if (d.botStatus.botRunning) {
      botEl.textContent = "Running";
      botEl.classList.add("tone-amber");
    } else {
      botEl.textContent = "Idle";
      botEl.classList.add("tone-positive");
    }

    const wrap = $("#nodesTableWrap");
    if (!nodes.length) {
      wrap.innerHTML = `
        <div class="empty-state">
          <i class="ph ph-globe-hemisphere-west" aria-hidden="true"></i>
          <strong>${esc(t("nodes.empty.title"))}</strong>
          <p>${t("nodes.empty.desc")}</p>
          <button type="button" class="btn btn-primary" data-empty-add-node>
            <i class="ph ph-plus" aria-hidden="true"></i>
            <span>${esc(t("nodes.empty.cta"))}</span>
          </button>
        </div>`;
      return;
    }

    const rowsHtml = nodes
      .map((node) => {
        const badge = nodeStatusBadge(node);
        const rt = node.runtime || {};
        const testing = state.testingNodeIds.has(node.id);
        const armed = state.armedDeleteNodeId === node.id;
        const fullProxy = `${node.proxyUrl}:${node.proxyPort}`;

        const loginHtml =
          rt.state === "needs_login" && rt.authUrl
            ? `<a href="${esc(rt.authUrl)}" target="_blank" rel="noopener noreferrer" class="login-url-link">
                <i class="ph ph-arrow-square-out" aria-hidden="true"></i>
                <span>${esc(t("nodes.openLogin"))}</span>
              </a>`
            : "";

        const testHtml = testing
          ? `<span class="muted">${esc(t("nodes.testing"))}</span>`
          : rt.lastTest
            ? `<div class="test-result">
                <strong>${esc(rt.lastTest.ip)}</strong>
                <small>${esc([rt.lastTest.city, rt.lastTest.countryCode].filter(Boolean).join(", "))} · ${rt.lastTest.latencyMs}ms</small>
              </div>`
            : `<span class="muted">${esc(t("nodes.notTested"))}</span>`;

        const deleteBtns = armed
          ? `<button type="button" class="btn btn-sm" data-cancel-del-node>${esc(t("common.cancel"))}</button>
             <button type="button" class="btn btn-sm btn-danger" data-confirm-del-node="${esc(node.id)}">${esc(t("common.confirmDelete"))}</button>`
          : `<button type="button" class="btn btn-sm btn-danger btn-icon" data-arm-del-node="${esc(node.id)}" title="${esc(t("nodes.deleteTitle"))}" aria-label="${esc(t("common.delete"))} ${esc(node.name)}">
              <i class="ph ph-trash" aria-hidden="true"></i>
            </button>`;

        return `
          <tr>
            <td>
              <span class="status-pill ${badge.cls}">
                <span class="status-dot ${badge.cls}" aria-hidden="true"></span>
                <span>${esc(badge.label)}</span>
              </span>
              ${badge.detail ? `<div class="muted" style="font-size:11px;margin-top:4px">${esc(badge.detail)}</div>` : ""}
              ${loginHtml}
            </td>
            <td>
              <div class="cell-primary">
                <strong>${esc(node.name)}</strong>
                <small class="mono">${esc(node.hostname)}${node.notes ? ` · ${esc(node.notes)}` : ""}</small>
              </div>
            </td>
            <td class="mono">${node.exitNode ? esc(node.exitNode) : `<span class="muted">${esc(t("nodes.notSelected"))}</span>`}</td>
            <td>
              <button type="button" class="proxy-copy-btn" data-copy-proxy="${esc(fullProxy)}" title="${esc(t("nodes.copyProxyTitle"))}">
                <span>${esc(fullProxy)}</span>
                <i class="ph ph-copy" aria-hidden="true"></i>
              </button>
            </td>
            <td>${testHtml}</td>
            <td style="text-align:right">
              <div class="row-actions">
                <button type="button" class="btn btn-sm" data-test-node="${esc(node.id)}" ${!node.enabled || testing ? "disabled" : ""} title="${esc(t("nodes.testTitle"))}">
                  <i class="ph ph-pulse" aria-hidden="true"></i>
                  <span>${esc(t("nodes.testBtn"))}</span>
                </button>
                <button type="button" class="btn btn-sm" data-use-node-account="${esc(node.id)}" title="${esc(t("nodes.assignTitle"))}">
                  <i class="ph ph-user-plus" aria-hidden="true"></i>
                  <span>${esc(t("nodes.assignBtn"))}</span>
                </button>
                <button type="button" class="btn btn-sm btn-icon" data-toggle-node="${esc(node.id)}" title="${esc(t(node.enabled ? "nodes.turnOff" : "nodes.turnOn"))}" aria-label="${esc(t(node.enabled ? "nodes.turnOff" : "nodes.turnOn"))} ${esc(node.name)}">
                  <i class="ph ${node.enabled ? "ph-pause" : "ph-play"}" aria-hidden="true"></i>
                </button>
                <button type="button" class="btn btn-sm btn-icon" data-edit-node="${esc(node.id)}" title="${esc(t("nodes.editTitle"))}" aria-label="${esc(t("common.edit"))} ${esc(node.name)}">
                  <i class="ph ph-pencil-simple" aria-hidden="true"></i>
                </button>
                ${deleteBtns}
              </div>
            </td>
          </tr>`;
      })
      .join("");

    wrap.innerHTML = `
      <table>
        <thead>
          <tr>
            <th>${esc(t("nodes.col.status"))}</th>
            <th>${esc(t("nodes.col.name"))}</th>
            <th>${esc(t("nodes.col.exit"))}</th>
            <th>${esc(t("nodes.col.proxy"))}</th>
            <th>${esc(t("nodes.col.test"))}</th>
            <th style="text-align:right">${esc(t("nodes.col.actions"))}</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>`;
  }

  function renderDiscoveredPeers() {
    const strip = $("#discoveredStrip");
    const chips = $("#discoveredChips");
    if (!state.discoveredPeers.length) {
      strip.hidden = true;
      return;
    }
    strip.hidden = false;
    chips.innerHTML = state.discoveredPeers
      .map(
        (p) => `
          <button type="button" class="peer-chip" data-pick-peer-ip="${esc(p.ip)}" data-pick-peer-name="${esc(p.hostName || p.ip)}">
            <span class="status-dot ${p.online ? "is-positive" : ""}" aria-hidden="true"></span>
            <strong>${esc(p.hostName || "Exit Node")}</strong>
            <span class="mono muted">${esc(p.ip)}</span>
          </button>`,
      )
      .join("");
  }

  function openNodeForm(node = null) {
    $("#nodeEditorPanel").hidden = false;
    state.editingNodeId = node ? node.id : null;
    if (node) {
      $("#nodeFormTitle").textContent = t("nodes.form.editTitle", { name: node.name });
      $("#nodeEditId").value = node.id;
      $("#nodeName").value = node.name;
      $("#nodeExitIp").value = node.exitNode || "";
      $("#nodePort").value = node.port;
      $("#nodeHostname").value = node.hostname || "";
      $("#nodeAuthKey").value = "";
      $("#nodeAuthKey").placeholder = t(node.hasCustomAuthKey ? "nodes.form.authKeyKeep" : "nodes.form.authKeyDefault");
      $("#nodeNotes").value = node.notes || "";
      $("#nodeEnabled").checked = Boolean(node.enabled);
    } else {
      $("#nodeFormTitle").textContent = t("nodes.form.addTitle");
      $("#nodeEditId").value = "";
      $("#nodeName").value = "";
      $("#nodeExitIp").value = "";
      $("#nodePort").value = "";
      $("#nodeHostname").value = "";
      $("#nodeAuthKey").value = "";
      $("#nodeAuthKey").placeholder = t("nodes.form.authKeyPh");
      $("#nodeNotes").value = "";
      $("#nodeEnabled").checked = true;
    }
    renderDiscoveredPeers();
    $("#nodeName").focus();
  }

  function closeNodeForm() {
    state.editingNodeId = null;
    $("#nodeEditorPanel").hidden = true;
  }

  // ── Rendering: Accounts .env Configurator ──────────────────────────────────

  function getSelectedProxyMode() {
    const checked = $('input[name="proxyMode"]:checked');
    return checked ? checked.value : "managed";
  }

  function setProxyMode(mode) {
    const target = $(`input[name="proxyMode"][value="${mode}"]`);
    if (target) target.checked = true;
    $("#proxyManagedBox").hidden = mode !== "managed";
    $("#proxyCustomBox").hidden = mode !== "custom";
    updateEnvSnippetPreview();
  }

  function populateManagedNodeDropdown(preserveValue = true) {
    const sel = $("#accManagedNodeSelect");
    const prev = preserveValue ? sel.value : "";
    const nodes = state.data?.nodes || [];
    if (!nodes.length) {
      sel.innerHTML = `<option value="">${esc(t("acc.form.noManagedNodes"))}</option>`;
      return;
    }
    sel.innerHTML = nodes
      .map(
        (n) =>
          `<option value="${esc(n.id)}">${esc(n.name)} — ${esc(n.proxyUrl)}:${esc(n.proxyPort)}${n.exitNode ? ` (${esc(n.exitNode)})` : ""}</option>`,
      )
      .join("");
    if (prev && nodes.some((n) => n.id === prev)) {
      sel.value = prev;
    }
  }

  function collectAccountFormValues() {
    const index = Number($("#accIndex").value) || 1;
    const email = $("#accEmail").value.trim();
    const passwordInput = $("#accPassword").value;
    const totpInput = $("#accTotpSecret").value.trim();
    const password = passwordInput || (state.editingAccountIdx === index ? state.editingAccountExistingSecrets.password : "");
    const totpSecret = totpInput || (state.editingAccountIdx === index ? state.editingAccountExistingSecrets.totpSecret : "");

    const mode = getSelectedProxyMode();
    let proxyUrl = "";
    let proxyPort = "";
    let proxyUsername = "";
    let proxyPassword = "";

    if (mode === "managed") {
      const nodeId = $("#accManagedNodeSelect").value;
      const node = (state.data?.nodes || []).find((n) => n.id === nodeId);
      if (node) {
        proxyUrl = node.proxyUrl;
        proxyPort = node.proxyPort;
      }
    } else if (mode === "custom") {
      proxyUrl = $("#accProxyUrl").value.trim().replace(/\/+$/, "");
      proxyPort = $("#accProxyPort").value.trim();
      proxyUsername = $("#accProxyUser").value.trim();
      proxyPassword = $("#accProxyPass").value;
    }

    return {
      index,
      email,
      password,
      passwordInput,
      totpSecret,
      totpInput,
      proxyUrl,
      proxyPort,
      proxyUsername,
      proxyPassword,
    };
  }

  function formatEnvPreviewLine(key, val) {
    const str = String(val ?? "");
    if (/^\s|\s$/.test(str) || str.includes('"') || str.includes("'")) {
      return `${key}="${str.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
    }
    return `${key}=${str}`;
  }

  function buildPreviewSnippet() {
    const v = collectAccountFormValues();
    const idx = Number.isInteger(v.index) && v.index > 0 ? v.index : 1;
    $("#accSlotBadge").textContent = `ACCOUNT_${idx}`;
    const lines = [];
    lines.push(formatEnvPreviewLine(`ACCOUNT_${idx}_EMAIL`, v.email || "user@example.com"));
    if (v.password) lines.push(formatEnvPreviewLine(`ACCOUNT_${idx}_PASSWORD`, v.password));
    if (v.totpSecret) lines.push(formatEnvPreviewLine(`ACCOUNT_${idx}_TOTP_SECRET`, v.totpSecret));
    if (v.proxyUrl) lines.push(formatEnvPreviewLine(`ACCOUNT_${idx}_PROXY_URL`, v.proxyUrl));
    if (v.proxyPort) lines.push(formatEnvPreviewLine(`ACCOUNT_${idx}_PROXY_PORT`, v.proxyPort));
    if (v.proxyUsername) lines.push(formatEnvPreviewLine(`ACCOUNT_${idx}_PROXY_USERNAME`, v.proxyUsername));
    if (v.proxyPassword) lines.push(formatEnvPreviewLine(`ACCOUNT_${idx}_PROXY_PASSWORD`, v.proxyPassword));
    return lines.join("\n");
  }

  function updateEnvSnippetPreview() {
    $("#envSnippetPreview").textContent = buildPreviewSnippet();
  }

  function syncAccountFormHeaders() {
    if (state.editingAccountIdx != null) {
      $("#accFormHeading").textContent = t("acc.form.editHeading", { index: state.editingAccountIdx });
      $("#accPassHint").textContent = t("acc.form.passHintEdit");
    } else {
      $("#accFormHeading").textContent = t("acc.form.addHeading");
      $("#accPassHint").textContent = t("acc.form.passHintNew");
    }
  }

  function resetAccountForm(preselectNodeId = null) {
    state.editingAccountIdx = null;
    state.editingAccountExistingSecrets = { password: "", totpSecret: "" };
    syncAccountFormHeaders();
    $("#accIndex").value = state.data?.nextAccountIndex || 1;
    $("#accEmail").value = "";
    $("#accPassword").value = "";
    $("#accTotpSecret").value = "";
    $("#accProxyUrl").value = "";
    $("#accProxyPort").value = "";
    $("#accProxyUser").value = "";
    $("#accProxyPass").value = "";
    populateManagedNodeDropdown(false);
    const hasNodes = (state.data?.nodes || []).length > 0;
    if (preselectNodeId && hasNodes) {
      setProxyMode("managed");
      $("#accManagedNodeSelect").value = preselectNodeId;
    } else if (hasNodes) {
      setProxyMode("managed");
    } else {
      setProxyMode("custom");
    }
    updateEnvSnippetPreview();
  }

  function renderAccountsList() {
    const d = state.data;
    if (!d) return;
    const accounts = d.accounts || [];
    const nodes = d.nodes || [];
    const pendingByIndex = new Map((d.pending?.changes || []).map((c) => [c.index, c]));

    $("#accountsTotalLabel").textContent = t("acc.list.count", { count: accounts.length });
    populateManagedNodeDropdown(true);
    syncAccountFormHeaders();

    const wrap = $("#accountsTableWrap");
    if (!d.pending?.available) {
      wrap.innerHTML = `
        <div class="empty-state">
          <i class="ph ph-file-x" aria-hidden="true"></i>
          <strong>${esc(t("acc.list.noEnvTitle"))}</strong>
          <p>${t("acc.list.noEnvDesc")}</p>
        </div>`;
      return;
    }

    if (!accounts.length) {
      wrap.innerHTML = `
        <div class="empty-state">
          <i class="ph ph-users" aria-hidden="true"></i>
          <strong>${esc(t("acc.list.emptyTitle"))}</strong>
          <p>${t("acc.list.emptyDesc")}</p>
        </div>`;
      return;
    }

    const rowsHtml = accounts
      .map((acc) => {
        const matchedNode = nodes.find(
          (n) => n.proxyUrl === acc.proxyUrl && String(n.proxyPort) === String(acc.proxyPort),
        );
        const proxyLabel = matchedNode
          ? `<strong>${esc(matchedNode.name)}</strong><small class="mono">${esc(matchedNode.exitNode || `:${matchedNode.port}`)}</small>`
          : acc.proxyUrl
            ? `<strong class="mono">${esc(acc.proxyUrl)}:${esc(acc.proxyPort)}</strong><small>${esc(t("acc.proxy.external"))}</small>`
            : `<span class="muted">${esc(t("acc.proxy.direct"))}</span>`;

        const pend = pendingByIndex.get(acc.index);
        const syncPill = pend
          ? `<span class="status-pill is-amber">${esc(t("acc.sync.pending"))}</span>`
          : `<span class="status-pill is-positive">${esc(t("acc.sync.applied"))}</span>`;

        const armed = state.armedDeleteAccountIdx === acc.index;
        const delBtns = armed
          ? `<button type="button" class="btn btn-sm" data-cancel-del-acc>${esc(t("common.cancel"))}</button>
             <button type="button" class="btn btn-sm btn-danger" data-confirm-del-acc="${acc.index}">${esc(t("common.delete"))}</button>`
          : `<button type="button" class="btn btn-sm btn-danger btn-icon" data-arm-del-acc="${acc.index}" title="${esc(t("acc.deleteTitle", { index: acc.index }))}" aria-label="${esc(t("common.delete"))} ACCOUNT_${acc.index}">
              <i class="ph ph-trash" aria-hidden="true"></i>
            </button>`;

        return `
          <tr>
            <td class="mono"><strong>ACCOUNT_${acc.index}</strong></td>
            <td>
              <div class="cell-primary">
                <strong>${esc(acc.email)}</strong>
                <small>${esc(t(acc.hasPassword ? "acc.meta.passSet" : "acc.meta.passMissing"))} · ${esc(t(acc.hasTotp ? "acc.meta.totpYes" : "acc.meta.totpNo"))}</small>
              </div>
            </td>
            <td><div class="cell-primary">${proxyLabel}</div></td>
            <td>${syncPill}</td>
            <td style="text-align:right">
              <div class="row-actions">
                <button type="button" class="btn btn-sm btn-icon" data-copy-acc-env="${acc.index}" title="${esc(t("acc.copyEnvTitle", { index: acc.index }))}" aria-label="${esc(t("common.copy"))} ACCOUNT_${acc.index}">
                  <i class="ph ph-copy" aria-hidden="true"></i>
                </button>
                <button type="button" class="btn btn-sm btn-icon" data-edit-acc="${acc.index}" title="${esc(t("acc.editTitle", { index: acc.index }))}" aria-label="${esc(t("common.edit"))} ACCOUNT_${acc.index}">
                  <i class="ph ph-pencil-simple" aria-hidden="true"></i>
                </button>
                ${delBtns}
              </div>
            </td>
          </tr>`;
      })
      .join("");

    wrap.innerHTML = `
      <table>
        <thead>
          <tr>
            <th>${esc(t("acc.col.slot"))}</th>
            <th>${esc(t("acc.col.account"))}</th>
            <th>${esc(t("acc.col.proxy"))}</th>
            <th>${esc(t("acc.col.state"))}</th>
            <th style="text-align:right">${esc(t("acc.col.actions"))}</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>`;
  }

  // ── Rendering: Settings Tab ────────────────────────────────────────────────

  function renderSettings() {
    const s = state.data?.settings;
    if (!s) return;
    const pill = $("#authKeyStatusPill");
    if (s.hasDefaultAuthKey) {
      pill.textContent = t(s.authKeySource === "env" ? "set.statusEnv" : "set.statusUi");
      pill.className = "status-pill is-positive";
      $("#authKeyMasked").textContent = s.maskedAuthKey;
    } else {
      pill.textContent = t("set.statusUnset");
      pill.className = "status-pill is-amber";
      $("#authKeyMasked").textContent = t("set.currentKeyNone");
    }
    $("#clearAuthKeyBtn").disabled = s.authKeySource !== "ui";
  }

  function rerenderAll() {
    syncStaticI18n();
    renderTopbar();
    renderNodes();
    renderAccountsList();
    renderSettings();
    if (!$("#nodeEditorPanel").hidden && state.editingNodeId) {
      const node = (state.data?.nodes || []).find((n) => n.id === state.editingNodeId);
      if (node) {
        $("#nodeFormTitle").textContent = t("nodes.form.editTitle", { name: node.name });
        $("#nodeAuthKey").placeholder = t(node.hasCustomAuthKey ? "nodes.form.authKeyKeep" : "nodes.form.authKeyDefault");
      }
    }
    updateEnvSnippetPreview();
  }

  // ── Data Loading ───────────────────────────────────────────────────────────

  async function loadState({ initForm = false } = {}) {
    try {
      const data = await api("GET", "/api/state");
      state.data = data;
      $("#globalErrorBanner").hidden = true;
      renderTopbar();
      renderNodes();
      renderAccountsList();
      renderSettings();
      if (initForm) {
        resetAccountForm();
      } else {
        updateEnvSnippetPreview();
      }
    } catch (err) {
      const banner = $("#globalErrorBanner");
      banner.textContent = t("common.loadError", { error: err.message });
      banner.hidden = false;
    }
  }

  // ── Actions ────────────────────────────────────────────────────────────────

  async function handleGlobalRestart(force = false) {
    state.restarting = true;
    renderTopbar();
    try {
      await api("POST", "/api/bot/restart", { force });
      $("#botRunningWarning").hidden = true;
      state.pendingOpen = false;
      toast(t("bot.restartedToast"), "positive");
      await loadState();
    } catch (err) {
      if (err.status === 409 && err.body?.botRunning) {
        $("#botRunningWarning").hidden = false;
        state.pendingOpen = true;
        renderTopbar();
        toast(t("bot.runningWarnToast"), "amber");
      } else {
        toast(err.message, "negative");
      }
    } finally {
      state.restarting = false;
      renderTopbar();
    }
  }

  async function loadAccountIntoEditor(index) {
    try {
      const res = await api("GET", `/api/accounts/${index}`);
      const acc = res.account;
      state.editingAccountIdx = acc.index;
      state.editingAccountExistingSecrets = {
        password: acc.password || "",
        totpSecret: acc.totpSecret || "",
      };
      syncAccountFormHeaders();
      $("#accIndex").value = acc.index;
      $("#accEmail").value = acc.email || "";
      $("#accPassword").value = "";
      $("#accTotpSecret").value = acc.totpSecret || "";

      const nodes = state.data?.nodes || [];
      const matched = nodes.find(
        (n) => n.proxyUrl === acc.proxyUrl && String(n.proxyPort) === String(acc.proxyPort),
      );
      populateManagedNodeDropdown(false);
      if (matched) {
        setProxyMode("managed");
        $("#accManagedNodeSelect").value = matched.id;
      } else if (acc.proxyUrl) {
        setProxyMode("custom");
        $("#accProxyUrl").value = acc.proxyUrl;
        $("#accProxyPort").value = acc.proxyPort || "";
        $("#accProxyUser").value = acc.proxyUsername || "";
        $("#accProxyPass").value = acc.proxyPassword || "";
      } else {
        setProxyMode("none");
      }
      updateEnvSnippetPreview();
      $("#accEmail").focus();
    } catch (err) {
      toast(err.message, "negative");
    }
  }

  // ── Event Listeners ────────────────────────────────────────────────────────

  $$(".nav-tab").forEach((btn) => {
    btn.addEventListener("click", () => setTab(btn.dataset.tab));
  });

  $$(".lang-btn[data-lang]").forEach((btn) => {
    btn.addEventListener("click", () => setLang(btn.dataset.lang));
  });

  $("#themeToggleBtn").addEventListener("click", () => {
    applyTheme(getTheme() === "light" ? "dark" : "light", true);
  });

  onLangChange(() => rerenderAll());

  window.addEventListener("hashchange", () => {
    const hash = location.hash.replace(/^#/, "");
    if (hash) setTab(hash, false);
  });

  $("#pendingDetailsBtn").addEventListener("click", () => {
    state.pendingOpen = !state.pendingOpen;
    renderTopbar();
  });

  $("#globalRestartBotBtn").addEventListener("click", () => handleGlobalRestart(false));
  $("#forceRestartBotBtn").addEventListener("click", () => handleGlobalRestart(true));
  $("#cancelForceRestartBtn").addEventListener("click", () => {
    $("#botRunningWarning").hidden = true;
    renderTopbar();
  });

  $("#refreshAllBtn").addEventListener("click", () => loadState());
  $("#openNodeFormBtn").addEventListener("click", () => openNodeForm(null));
  $("#closeNodeFormBtn").addEventListener("click", closeNodeForm);
  $("#cancelNodeFormBtn").addEventListener("click", closeNodeForm);

  $("#discoverExitNodesBtn").addEventListener("click", async () => {
    const btn = $("#discoverExitNodesBtn");
    btn.disabled = true;
    try {
      const res = await api("GET", "/api/tailnet/exit-nodes");
      state.discoveredPeers = res.nodes || [];
      renderDiscoveredPeers();
      if (state.discoveredPeers.length) {
        $("#nodeEditorPanel").hidden = false;
        toast(t("nodes.toast.discovered", { count: state.discoveredPeers.length }), "positive");
      } else {
        toast(t(res.source ? "nodes.toast.discoverNone" : "nodes.toast.noSession"), "amber");
      }
    } catch (err) {
      toast(err.message, "negative");
    } finally {
      btn.disabled = false;
    }
  });

  $("#discoveredChips").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-pick-peer-ip]");
    if (!btn) return;
    $("#nodeExitIp").value = btn.dataset.pickPeerIp;
    if (!$("#nodeName").value.trim()) {
      $("#nodeName").value = btn.dataset.pickPeerName;
    }
  });

  $("#nodeForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const editId = $("#nodeEditId").value.trim();
    const payload = {
      name: $("#nodeName").value.trim(),
      exitNode: $("#nodeExitIp").value.trim(),
      port: $("#nodePort").value.trim() ? Number($("#nodePort").value.trim()) : undefined,
      hostname: $("#nodeHostname").value.trim() || undefined,
      authKey: $("#nodeAuthKey").value.trim() || undefined,
      notes: $("#nodeNotes").value.trim(),
      enabled: $("#nodeEnabled").checked,
    };
    const btn = $("#submitNodeBtn");
    btn.disabled = true;
    try {
      if (editId) {
        await api("PUT", `/api/nodes/${encodeURIComponent(editId)}`, payload);
        toast(t("nodes.toast.updated", { name: payload.name }), "positive");
      } else {
        await api("POST", "/api/nodes", payload);
        toast(t("nodes.toast.created", { name: payload.name }), "positive");
      }
      closeNodeForm();
      await loadState();
      setTimeout(() => void loadState(), 3500);
    } catch (err) {
      toast(err.message, "negative");
    } finally {
      btn.disabled = false;
    }
  });

  $("#nodesTableWrap").addEventListener("click", async (e) => {
    if (e.target.closest("[data-empty-add-node]")) {
      openNodeForm(null);
      return;
    }
    const copyBtn = e.target.closest("[data-copy-proxy]");
    if (copyBtn) {
      try {
        await copyText(copyBtn.dataset.copyProxy);
        toast(t("nodes.toast.copiedProxy", { proxy: copyBtn.dataset.copyProxy }), "positive");
      } catch {
        toast(t("common.copyFailed"), "negative");
      }
      return;
    }
    const testBtn = e.target.closest("[data-test-node]");
    if (testBtn) {
      const id = testBtn.dataset.testNode;
      state.testingNodeIds.add(id);
      renderNodes();
      try {
        const res = await api("POST", `/api/nodes/${encodeURIComponent(id)}/test`);
        toast(
          t("nodes.toast.testOk", { ip: res.ip, country: res.countryCode || "?", ms: res.latencyMs }),
          "positive",
        );
      } catch (err) {
        toast(err.message, "negative");
      } finally {
        state.testingNodeIds.delete(id);
        await loadState();
      }
      return;
    }
    const useBtn = e.target.closest("[data-use-node-account]");
    if (useBtn) {
      resetAccountForm(useBtn.dataset.useNodeAccount);
      setTab("accounts");
      $("#accEmail").focus();
      return;
    }
    const toggleBtn = e.target.closest("[data-toggle-node]");
    if (toggleBtn) {
      const node = (state.data?.nodes || []).find((n) => n.id === toggleBtn.dataset.toggleNode);
      if (!node) return;
      try {
        await api("PUT", `/api/nodes/${encodeURIComponent(node.id)}`, { enabled: !node.enabled });
        toast(t(node.enabled ? "nodes.toast.turnedOff" : "nodes.toast.turningOn", { name: node.name }), "positive");
        await loadState();
      } catch (err) {
        toast(err.message, "negative");
      }
      return;
    }
    const editBtn = e.target.closest("[data-edit-node]");
    if (editBtn) {
      const node = (state.data?.nodes || []).find((n) => n.id === editBtn.dataset.editNode);
      if (node) openNodeForm(node);
      return;
    }
    const armDel = e.target.closest("[data-arm-del-node]");
    if (armDel) {
      state.armedDeleteNodeId = armDel.dataset.armDelNode;
      renderNodes();
      return;
    }
    if (e.target.closest("[data-cancel-del-node]")) {
      state.armedDeleteNodeId = null;
      renderNodes();
      return;
    }
    const confirmDel = e.target.closest("[data-confirm-del-node]");
    if (confirmDel) {
      const id = confirmDel.dataset.confirmDelNode;
      state.armedDeleteNodeId = null;
      try {
        await api("DELETE", `/api/nodes/${encodeURIComponent(id)}`);
        toast(t("nodes.toast.deleted"), "positive");
        await loadState();
      } catch (err) {
        toast(err.message, "negative");
      }
    }
  });

  // Accounts form wiring
  $$('input[name="proxyMode"]').forEach((r) => {
    r.addEventListener("change", () => setProxyMode(r.value));
  });

  ["#accIndex", "#accEmail", "#accPassword", "#accTotpSecret", "#accManagedNodeSelect", "#accProxyUrl", "#accProxyPort", "#accProxyUser", "#accProxyPass"].forEach(
    (sel) => {
      $(sel).addEventListener("input", updateEnvSnippetPreview);
      $(sel).addEventListener("change", updateEnvSnippetPreview);
    },
  );

  $("#toggleAccPasswordBtn").addEventListener("click", () => {
    const inp = $("#accPassword");
    const show = inp.type === "password";
    inp.type = show ? "text" : "password";
    $("#toggleAccPasswordBtn i").className = `ph ${show ? "ph-eye-slash" : "ph-eye"}`;
  });

  $("#resetAccountFormBtn").addEventListener("click", () => resetAccountForm());
  $("#clearAccBtn").addEventListener("click", () => resetAccountForm());

  $("#copySnippetBtn").addEventListener("click", async () => {
    const text = buildPreviewSnippet();
    try {
      await copyText(text);
      toast(t("acc.toast.copied"), "positive");
    } catch {
      toast(t("common.copyFailed"), "negative");
    }
  });

  $("#accountForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const v = collectAccountFormValues();
    if (!v.email) {
      toast(t("acc.toast.needEmail"), "negative");
      $("#accEmail").focus();
      return;
    }
    if (state.editingAccountIdx !== v.index && !v.passwordInput) {
      toast(t("acc.toast.needPassword"), "negative");
      $("#accPassword").focus();
      return;
    }

    const btn = $("#saveAccountEnvBtn");
    btn.disabled = true;
    try {
      await api("POST", "/api/accounts", {
        index: v.index,
        email: v.email,
        password: v.passwordInput,
        totpSecret: v.totpInput,
        clearTotp: state.editingAccountIdx === v.index && !v.totpInput && Boolean(state.editingAccountExistingSecrets.totpSecret),
        proxyUrl: v.proxyUrl,
        proxyPort: v.proxyPort,
        proxyUsername: v.proxyUsername,
        proxyPassword: v.proxyPassword,
      });
      toast(t("acc.toast.saved", { index: v.index }), "positive");
      await loadState();
      resetAccountForm();
    } catch (err) {
      toast(err.message, "negative");
    } finally {
      btn.disabled = false;
    }
  });

  $("#accountsTableWrap").addEventListener("click", async (e) => {
    const copyBtn = e.target.closest("[data-copy-acc-env]");
    if (copyBtn) {
      const idx = Number(copyBtn.dataset.copyAccEnv);
      try {
        const res = await api("GET", `/api/accounts/${idx}`);
        await copyText(res.snippet);
        toast(t("acc.toast.copiedSlot", { index: idx }), "positive");
      } catch (err) {
        toast(err.message, "negative");
      }
      return;
    }
    const editBtn = e.target.closest("[data-edit-acc]");
    if (editBtn) {
      await loadAccountIntoEditor(Number(editBtn.dataset.editAcc));
      return;
    }
    const armDel = e.target.closest("[data-arm-del-acc]");
    if (armDel) {
      state.armedDeleteAccountIdx = Number(armDel.dataset.armDelAcc);
      renderAccountsList();
      return;
    }
    if (e.target.closest("[data-cancel-del-acc]")) {
      state.armedDeleteAccountIdx = null;
      renderAccountsList();
      return;
    }
    const confirmDel = e.target.closest("[data-confirm-del-acc]");
    if (confirmDel) {
      const idx = Number(confirmDel.dataset.confirmDelAcc);
      state.armedDeleteAccountIdx = null;
      try {
        await api("DELETE", `/api/accounts/${idx}`);
        toast(t("acc.toast.deleted", { index: idx }), "amber");
        await loadState();
        if (state.editingAccountIdx === idx) resetAccountForm();
      } catch (err) {
        toast(err.message, "negative");
      }
    }
  });

  // Settings form
  $("#settingsForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const key = $("#defaultAuthKeyInput").value.trim();
    if (!key) {
      toast(t("set.toast.needKey"), "negative");
      return;
    }
    const btn = $("#saveAuthKeyBtn");
    btn.disabled = true;
    try {
      await api("PUT", "/api/settings", { defaultAuthKey: key });
      $("#defaultAuthKeyInput").value = "";
      toast(t("set.toast.saved"), "positive");
      await loadState();
    } catch (err) {
      toast(err.message, "negative");
    } finally {
      btn.disabled = false;
    }
  });

  $("#clearAuthKeyBtn").addEventListener("click", async () => {
    try {
      await api("PUT", "/api/settings", { clearDefaultAuthKey: true });
      toast(t("set.toast.cleared"), "amber");
      await loadState();
    } catch (err) {
      toast(err.message, "negative");
    }
  });

  // Boot
  syncStaticI18n();
  const initialHash = location.hash.replace(/^#/, "");
  if (["nodes", "settings"].includes(initialHash)) {
    setTab(initialHash, false);
  }
  loadState({ initForm: true });

  setInterval(() => {
    if (document.visibilityState === "visible") {
      void loadState({ initForm: false });
    }
  }, 15_000);
})();
