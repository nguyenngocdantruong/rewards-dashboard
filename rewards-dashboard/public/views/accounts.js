import {mountPool,updatePool} from "./pool.js";
import * as U from "../util.js";
import { cached } from "../api.js";
import {
  renderActivity,
  summaryChips,
  migrationChip,
  renderMigration,
  renderLoading,
  renderLoadError,
  pickDay,
} from "./activityTable.js";

let accountsPayload = null;
let rootEl = null;
let mounted = false;
let context = null;

const launching = new Set();
const selectedForBatch = new Set();
const expandedAccounts = new Set();
const expandedFeatures = new Set();
const expandedActivity = new Set(); // "email|day|group" rows opened in the points table
const selectedActivityDay = new Map(); // lower-cased email -> chosen Rewards day
let activityPayload = null; // GET /api/activity-days
let activityError = null; // last failure fetching it, if any
let batchRunning = false;

let totpPayload = null; // GET /api/accounts/totp
let totpClockOffsetMs = 0;
let totpFetching = false;
let totpTicker = null;
const copiedTotpTimers = new Map();

const revealedPasswords = new Map(); // account.key -> plaintext password
const visiblePasswords = new Set(); // account.key currently unmasked
const loadingPasswords = new Set(); // account.key currently fetching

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
    const ok = document.execCommand("copy");
    if (!ok) throw new Error("Copy failed");
  } finally {
    document.body.removeChild(ta);
  }
}

function formatTotpCode(code) {
  const str = String(code || "");
  if (str.length === 6) return `${str.slice(0, 3)} ${str.slice(3)}`;
  return str;
}

const BASE32_ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function decodeBase32Bytes(secret) {
  let clean = String(secret || "").trim();
  if (/^otpauth:\/\//i.test(clean)) {
    try {
      clean = (new URL(clean).searchParams.get("secret") || "").trim();
    } catch {
      return null;
    }
  }
  clean = clean.toUpperCase().replace(/[\s-]+/g, "").replace(/=+$/g, "");
  if (!clean) return null;
  let bits = 0;
  let value = 0;
  const out = [];
  for (let i = 0; i < clean.length; i += 1) {
    const idx = BASE32_ALPHA.indexOf(clean[i]);
    if (idx === -1) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 0xff);
    }
  }
  return out.length ? new Uint8Array(out) : null;
}

function sha1Bytes(msg) {
  const len = msg.length;
  const bitLen = len * 8;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(msg);
  buf[len] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const w = new Uint32Array(80);

  for (let i = 0; i < paddedLen; i += 64) {
    for (let j = 0; j < 16; j += 1) w[j] = view.getUint32(i + j * 4, false);
    for (let j = 16; j < 80; j += 1) {
      const n = w[j - 3] ^ w[j - 8] ^ w[j - 14] ^ w[j - 16];
      w[j] = ((n << 1) | (n >>> 31)) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4;
    for (let j = 0; j < 80; j += 1) {
      let f, k;
      if (j < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
      else if (j < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
      else if (j < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
      else { f = b ^ c ^ d; k = 0xca62c1d6; }
      const temp = ((((a << 5) | (a >>> 27)) >>> 0) + f + e + k + w[j]) >>> 0;
      e = d; d = c; c = ((b << 30) | (b >>> 2)) >>> 0; b = a; a = temp;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }

  const out = new Uint8Array(20);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  return out;
}

function hmacSha1(keyBytes, msgBytes) {
  let key = keyBytes.length > 64 ? sha1Bytes(keyBytes) : keyBytes;
  const oPad = new Uint8Array(64 + 20);
  const iPad = new Uint8Array(64 + msgBytes.length);
  for (let i = 0; i < 64; i += 1) {
    const k = i < key.length ? key[i] : 0;
    oPad[i] = k ^ 0x5c;
    iPad[i] = k ^ 0x36;
  }
  iPad.set(msgBytes, 64);
  oPad.set(sha1Bytes(iPad), 64);
  return sha1Bytes(oPad);
}

function computeClientTotp(secret, nowMs, period = 30, digits = 6) {
  const key = decodeBase32Bytes(secret);
  if (!key) return null;
  const epochSec = Math.floor(nowMs / 1000);
  const counter = Math.floor(epochSec / period);
  const counterBytes = new Uint8Array(8);
  const view = new DataView(counterBytes.buffer);
  view.setUint32(0, Math.floor(counter / 0x100000000), false);
  view.setUint32(4, counter >>> 0, false);
  const hmac = hmacSha1(key, counterBytes);
  const offset = hmac[19] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  const code = String(binary % (10 ** digits)).padStart(digits, "0");
  const remainingSec = period - (epochSec % period);
  return { code, remainingSec, period, expiresAt: (counter + 1) * period * 1000 };
}

function liveTotpForAccount(account) {
  const entry = getAccountTotp(account);
  if (!entry) return null;
  const period = entry.period || 30;
  const nowMs = Date.now() + totpClockOffsetMs;
  if (entry.secret) {
    const local = computeClientTotp(entry.secret, nowMs, period, 6);
    if (local) return { ...entry, ...local, clientComputed: true };
  }
  return {
    ...entry,
    remainingSec: computeRemainingSec(entry),
    period,
    clientComputed: false,
  };
}

function getAccountTotp(account) {
  if (!totpPayload?.available) return null;
  const emailKey = account.email?.trim().toLowerCase();
  if (emailKey && totpPayload.accounts?.[emailKey]) {
    return totpPayload.accounts[emailKey];
  }
  if (Number.isInteger(account.index) && totpPayload.byIndex?.[account.index]) {
    return totpPayload.byIndex[account.index];
  }
  return null;
}

function computeRemainingSec(entry) {
  if (!entry) return 0;
  const period = entry.period || 30;
  const nowMs = Date.now() + totpClockOffsetMs;
  if (entry.expiresAt) {
    return Math.max(0, Math.ceil((entry.expiresAt - nowMs) / 1000));
  }
  const elapsed = Math.floor(nowMs / 1000) % period;
  return period - elapsed;
}

async function fetchTotps({ updateDom = true } = {}) {
  if (!context || totpFetching) return;
  totpFetching = true;
  try {
    const data = await context.api.accountTotps();
    totpPayload = data;
    if (typeof data?.serverTime === "number") {
      totpClockOffsetMs = data.serverTime - Date.now();
    }
    if (updateDom && mounted && rootEl) {
      updateTotpDom();
    }
  } catch {
    // Keep existing UI state; next tick or refresh will retry.
  } finally {
    totpFetching = false;
  }
}

function updateTotpDom() {
  if (!rootEl || !accountsPayload) return;
  const accounts = accountsPayload.accounts || [];
  const byKey = new Map(accounts.map((acc) => [acc.key, acc]));
  let needsRefetch = false;

  rootEl.querySelectorAll("[data-totp-chip]").forEach((chip) => {
    const acc = byKey.get(chip.dataset.totpChip);
    if (!acc) return;
    const entry = liveTotpForAccount(acc);
    if (!entry) return;
    const remaining = entry.remainingSec;
    const period = entry.period || 30;
    if (!entry.clientComputed && remaining <= 0) needsRefetch = true;

    const pct = Math.max(0, Math.min(100, (remaining / period) * 100));
    const urgent = remaining <= 5;
    const formatted = formatTotpCode(entry.code);

    chip.dataset.totpRaw = entry.code;
    chip.classList.toggle("is-urgent", urgent);
    const codeEl = chip.querySelector("[data-totp-code]");
    if (codeEl && codeEl.textContent !== formatted) {
      codeEl.textContent = formatted;
    }
    const remEl = chip.querySelector("[data-totp-remaining]");
    const remText = `${remaining}s`;
    if (remEl && remEl.textContent !== remText) {
      remEl.textContent = remText;
      const barEl = chip.querySelector("[data-totp-progress]");
      if (barEl) barEl.style.width = `${pct}%`;
    }
  });

  if (needsRefetch && !totpFetching) {
    fetchTotps({ updateDom: true });
  }
}

function startTotpTicker() {
  if (totpTicker) return;
  totpTicker = setInterval(() => {
    if (!mounted || !rootEl || rootEl.hidden || document.visibilityState === "hidden") {
      return;
    }
    if (!totpPayload?.available) return;
    updateTotpDom();
  }, 250);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && mounted && rootEl && !rootEl.hidden) {
      updateTotpDom();
    }
  });
}

async function copyTotpForAccount(account, triggerEl) {
  const entry = liveTotpForAccount(account);
  if (!entry?.code) return;
  try {
    await copyText(entry.code);
    context?.toast(`Copied TOTP ${entry.code} (${account.email}).`, "success");
    if (triggerEl) {
      triggerEl.classList.add("is-copied");
      const icon = triggerEl.querySelector(".acc-totp-copy-icon");
      if (icon) {
        icon.classList.remove("ph-copy");
        icon.classList.add("ph-check");
      }
      const prevTimer = copiedTotpTimers.get(account.key);
      if (prevTimer) clearTimeout(prevTimer);
      copiedTotpTimers.set(
        account.key,
        setTimeout(() => {
          triggerEl.classList.remove("is-copied");
          if (icon) {
            icon.classList.remove("ph-check");
            icon.classList.add("ph-copy");
          }
          copiedTotpTimers.delete(account.key);
        }, 1500),
      );
    }
  } catch {
    context?.toast("Could not copy TOTP to clipboard.", "error");
  }
}

async function ensureAccountPassword(account) {
  if (revealedPasswords.has(account.key)) {
    return revealedPasswords.get(account.key);
  }
  if (!context || loadingPasswords.has(account.key)) return null;
  loadingPasswords.add(account.key);
  render(rootEl);
  try {
    const res = await context.api.accountPassword({
      email: account.email,
      index: account.index,
    });
    if (typeof res?.password === "string") {
      revealedPasswords.set(account.key, res.password);
      return res.password;
    }
    return null;
  } catch (error) {
    context.toast(error.message || "Could not load password.", "error");
    return null;
  } finally {
    loadingPasswords.delete(account.key);
    render(rootEl);
  }
}

async function toggleAccountPassword(account) {
  if (visiblePasswords.has(account.key)) {
    visiblePasswords.delete(account.key);
    render(rootEl);
    return;
  }
  const pw = await ensureAccountPassword(account);
  if (pw != null) {
    visiblePasswords.add(account.key);
    render(rootEl);
  }
}

async function copyAccountPassword(account) {
  const pw = await ensureAccountPassword(account);
  if (pw == null) return;
  try {
    await copyText(pw);
    context?.toast(`Copied password for ${account.email}.`, "success");
  } catch {
    context?.toast("Could not copy password to clipboard.", "error");
  }
}

// Two-step delete: a key must be "armed" by a first click before a second
// click on the confirm button actually deletes anything, so there's no way
// to remove an account's dashboard data with a single accidental click.
const deleteArmed = new Set();
const deleting = new Set();

function controlState() {
  const status = context?.status;
  const usable = Boolean(status?.reachable && status?.authOk !== false);
  const running = Boolean(status?.botRunning && !status.workerPool);
  return { usable, running };
}

function selectableAccounts() {
  return (accountsPayload?.accounts || []).filter(
    (account) => account.configured && Number.isInteger(account.index),
  );
}

async function runAccount(account) {
  if (!context || !account.configured || !Number.isInteger(account.index)) return;

  launching.add(account.index);
  render(rootEl);
  try {
    await context.api.control("start", { accountIndex: account.index });
    context.toast(
      `Started ACCOUNT_${account.index} only (${account.email}).`,
      "success",
    );
    context.invalidate();
    await context.refresh();
  } catch (error) {
    context.toast(error.message, error.status === 409 ? "warn" : "error");
  } finally {
    launching.delete(account.index);
    render(rootEl);
  }
}

async function deleteAccount(account) {
  if (!context) return;

  deleteArmed.delete(account.key);
  expandedFeatures.delete(account.key);
  deleting.add(account.key);
  render(rootEl);
  try {
    await context.api.deleteDashboardAccount(account.email);
    context.toast(`Removed ${account.email} from the dashboard.`, "success");
    context.invalidate();
    await context.refresh();
  } catch (error) {
    context.toast(error.message, error.status === 409 ? "warn" : "error");
  } finally {
    deleting.delete(account.key);
    render(rootEl);
  }
}

async function runSelectedAccounts() {
  if (!context) return;
  const configured = selectableAccounts();
  const selectedIndexes = configured
    .filter((a) => selectedForBatch.has(a.index))
    .map((a) => a.index);
  if (!selectedIndexes.length) return;

  // The control API only accepts an exclusion list, so a "run these x of y"
  // request is expressed as "exclude everyone else".
  const excludedAccountIndexes = configured
    .filter((a) => !selectedForBatch.has(a.index))
    .map((a) => a.index);
  const startBody = context.status?.workerPool ? {selectedIndexes} : excludedAccountIndexes.length ? { excludedAccountIndexes } : {};

  batchRunning = true;
  render(rootEl);
  try {
    await context.api.control("start", startBody);
    context.toast(
      `Started ${selectedIndexes.length}/${configured.length} selected accounts.`,
      "success",
    );
    context.invalidate();
    await context.refresh();
  } catch (error) {
    context.toast(error.message, error.status === 409 ? "warn" : "error");
  } finally {
    batchRunning = false;
    render(rootEl);
  }
}

function renderBatchToolbar(root) {
  const configured = selectableAccounts();
  const configuredIndexes = new Set(configured.map((a) => a.index));
  // Drop selections for accounts that disappeared (e.g. .env edited).
  for (const index of [...selectedForBatch]) {
    if (!configuredIndexes.has(index)) selectedForBatch.delete(index);
  }

  const { usable, running } = controlState();
  const count = selectedForBatch.size;
  const total = configured.length;

  U.$("#accountsSelectedCountValue", root).textContent = `${count}/${total}`;

  const allBtn = U.$("#accountsSelectAll", root);
  allBtn.checked = total > 0 && count === total;
  allBtn.indeterminate = count > 0 && count < total;
  allBtn.disabled = total === 0;

  const runBtn = U.$("#accountsRunSelected", root);
  runBtn.disabled = !usable || running || batchRunning || count === 0;
  U.$(".accounts-run-selected-label", runBtn).textContent = batchRunning ? "Starting\u2026" : "Run selected";
}

function protectionPresentation(account) {
  if (account.streakProtectionEnabled == null) return null;

  const remaining = account.streakProtectionRemainingDays;
  const days =
    remaining == null
      ? "days unavailable"
      : `${remaining} protection day${remaining === 1 ? "" : "s"} left`;
  const state = account.streakProtectionEnabled ? "On" : "Off";
  const streak =
    account.streakCounter == null
      ? "streak unavailable"
      : `${U.fmtNumber(account.streakCounter)} day${account.streakCounter === 1 ? "" : "s"} current streak`;

  return {
    state,
    days,
    streak,
    pillClass:
      account.streakProtectionEnabled && remaining !== 0
        ? "pill-success"
        : remaining === 0
          ? "pill-warn"
          : "pill-idle",
  };
}

function kv(items) {
  return `<dl class="kv">${items
    .map(([k, v, opts]) => {
      const content = opts?.raw ? String(v) : U.escapeHtml(String(v));
      return `<div><dt>${U.escapeHtml(k)}</dt><dd>${content}</dd></div>`;
    })
    .join("")}</dl>`;
}

function renderTotpChip(a) {
  const entry = liveTotpForAccount(a);
  if (!entry) return "";
  const remaining = entry.remainingSec;
  const period = entry.period || 30;
  const pct = Math.max(0, Math.min(100, (remaining / period) * 100));
  const urgent = remaining <= 5;
  return `
    <button
      type="button"
      class="acc-totp-chip${urgent ? " is-urgent" : ""}"
      data-totp-chip="${U.escapeAttr(a.key)}"
      data-totp-raw="${U.escapeAttr(entry.code)}"
      title="Click to copy live TOTP code for ${U.escapeAttr(a.email)}"
      aria-label="Copy TOTP code ${U.escapeAttr(entry.code)} (${remaining}s remaining)"
    >
      <span class="acc-totp-main">
        <i class="ph ph-key acc-totp-key-icon" aria-hidden="true"></i>
        <span class="acc-totp-code" data-totp-code>${U.escapeHtml(formatTotpCode(entry.code))}</span>
        <span class="acc-totp-timer" data-totp-remaining>${remaining}s</span>
        <i class="ph ph-copy acc-totp-copy-icon" aria-hidden="true"></i>
      </span>
      <span class="acc-totp-bar-track" aria-hidden="true">
        <span class="acc-totp-bar-fill" data-totp-progress style="width:${pct}%"></span>
      </span>
    </button>`;
}

function renderPasswordField(a) {
  if (!a.envPasswordAvailable) {
    if (accountsPayload?.envCredentialsAvailable === false) {
      return ["Password (.env)", "Unavailable (mount .env)"];
    }
    return ["Password (.env)", "Not set"];
  }
  const isVisible = visiblePasswords.has(a.key);
  const isLoading = loadingPasswords.has(a.key);
  const pw = revealedPasswords.get(a.key);
  const valueHtml = isVisible && pw != null
    ? `<span class="acc-secret-value">${U.escapeHtml(pw)}</span>`
    : `<span class="acc-secret-value acc-secret-masked">&bull;&bull;&bull;&bull;&bull;&bull;&bull;&bull;&bull;&bull;&bull;&bull;</span>`;

  return [
    "Password (.env)",
    `<span class="acc-secret-row">
      ${valueHtml}
      <span class="acc-secret-actions">
        <button type="button" class="btn btn-icon btn-small" data-toggle-password="${U.escapeAttr(a.key)}" ${isLoading ? "disabled" : ""} aria-label="${isVisible ? "Hide password" : "Show password"}" title="${isVisible ? "Hide password" : "Show password"}">
          <i class="ph ${isVisible ? "ph-eye-slash" : "ph-eye"}" aria-hidden="true"></i>
        </button>
        <button type="button" class="btn btn-icon btn-small" data-copy-password="${U.escapeAttr(a.key)}" ${isLoading ? "disabled" : ""} aria-label="Copy password" title="Copy password">
          <i class="ph ph-copy" aria-hidden="true"></i>
        </button>
      </span>
    </span>`,
    { raw: true },
  ];
}

function detailGroups(a, protection) {
  const groups = [];
  const totpStatus = a.envTotpAvailable
    ? "Set (live code in header)"
    : a.hasTotp
      ? accountsPayload?.envCredentialsAvailable === false
        ? "Set (mount .env for live code)"
        : "Set"
      : "Not set";

  groups.push([
    "Configuration",
    [
      [context?.status?.workerPool ? "In roster" : "Configured in .env", a.configured ? "Yes" : "No \u2014 seen in logs only"],
      renderPasswordField(a),
      ...(a.hasTotp != null || a.envTotpAvailable
        ? [["TOTP secret", totpStatus]]
        : []),
      ...(a.geoLocale ? [["Geo locale", a.geoLocale]] : []),
      ...(a.langCode ? [["Language", a.langCode]] : []),
      ...(a.hasRecoveryEmail != null
        ? [["Recovery email", a.hasRecoveryEmail ? "Set" : "Not set"]]
        : []),
      [
        "Proxy",
        a.proxy
          ? `${a.proxy.url}${a.proxy.port ? `:${a.proxy.port}` : ""}${a.proxy.hasCredentials ? " (authenticated)" : ""}`
          : "None",
      ],
    ],
  ]);

  groups.push([
    "Run history",
    [
      ["Success streak", `${a.successStreak} run${a.successStreak === 1 ? "" : "s"}`],
      ["Runs recorded by the API", U.fmtNumber(a.apiRuns)],
      ["Points collected (API history)", U.fmtSigned(a.apiTotalCollected)],
      ["Last duration", U.fmtDuration(a.lastDurationSec)],
      ["History points loaded", U.fmtNumber(a.historyCount)],
    ],
  ]);

  return `<div class="acc-detail-groups">${groups
    .map(
      ([title, items]) => `
        <div class="acc-detail-group">
            <h3 class="acc-detail-group-title">${title}</h3>
            ${kv(items)}
        </div>`,
    )
    .join("")}</div>`;
}

function renderAccountPanel(a, live) {
  const protection = protectionPresentation(a);
  const { usable, running } = controlState();
  const displayStatus = U.accountDisplayStatus(
    a,
    live,
    Boolean(context?.status?.botRunning),
  );

  // Accounts now start one at a time (accountDelay), so mid-run there can be
  // several accounts that already finished this run while another is still
  // going - `live` just means "has a record in this run", true for both.
  // The stored account status remains the outcome source. A pending account
  // in the active Control API run can override only the watchdog's synthetic
  // stalled error for display, so finished account outcomes stay intact.
  // Mirrors overview.js: while waiting between accounts, the one named by
  // pendingDelay.nextEmail is up next, so it reads as "pending" rather than
  // whatever its last-observed status happened to be.
  const nextAccountEmail = context?.status?.pendingDelay?.nextEmail || null;
  const statusKey = launching.has(a.index)
    ? "starting"
    : U.sleepRemainingSec(context?.status) != null && a.configured
      ? "sleeping"
      : displayStatus !== "running" && nextAccountEmail && a.email === nextAccountEmail
      ? "pending"
      : displayStatus;

  const locked = context?.status?.workerPool?.jobs.some(job=>job.emails.includes(a.email.toLowerCase()));
  const edit = context?.status?.workerPool && a.configured
    ? `<button class="btn btn-small" type="button" data-edit-account="${a.index}" ${locked?"disabled":""}>Edit</button>` : "";
  const runButton =
    a.configured && Number.isInteger(a.index)
      ? `<button type="button" class="btn btn-primary btn-small acc-run-button" data-run-account="${a.index}" aria-label="Run only ACCOUNT_${a.index}" ${!usable || running || locked || launching.has(a.index) ? "disabled" : ""
      } title="Run only ACCOUNT_${a.index}"><i class="ph ph-play acc-run-icon" aria-hidden="true"></i><span class="acc-run-label">${launching.has(a.index) ? "Starting\u2026" : "Run only"}</span></button>`
      : "";

  const selectCheckbox =
    a.configured && Number.isInteger(a.index)
      ? `<label class="check acc-batch-select" title="Include ACCOUNT_${a.index} in a batch run">
          <input type="checkbox" data-select-account="${a.index}" aria-label="Select ACCOUNT_${a.index} for a batch run" ${selectedForBatch.has(a.index) ? "checked" : ""}>
          <span>Select</span>
        </label>`
      : "";

  const isExpanded = expandedAccounts.has(a.key);
  const detailsId = `acc-details-${U.escapeAttr(a.key)}`;

  const isDeleting = deleting.has(a.key);
  const deleteBlocked = displayStatus === "running" || launching.has(a.index);
  const deleteButton = deleteArmed.has(a.key)
    ? `<span class="acc-delete-confirm">
        <button type="button" class="btn btn-icon btn-small" data-cancel-delete="${U.escapeAttr(a.key)}" aria-label="Cancel delete" ${isDeleting ? "disabled" : ""} title="Cancel delete"><i class="ph ph-x" aria-hidden="true"></i></button>
        <button type="button" class="btn btn-danger btn-icon btn-small" data-confirm-delete="${U.escapeAttr(a.key)}" aria-label="Confirm delete account" ${isDeleting ? "disabled" : ""} title="Permanently remove this account and its history from the dashboard">
          <i class="ph ph-trash" aria-hidden="true"></i>
        </button>
      </span>`
    : `<button type="button" class="btn btn-danger btn-icon btn-small" data-arm-delete="${U.escapeAttr(a.key)}" aria-label="Delete account" ${deleteBlocked ? "disabled" : ""} title="${deleteBlocked ? "The account must be idle to delete it" : "Remove this account and its history from the dashboard"}"><i class="ph ph-trash" aria-hidden="true"></i></button>`;

  const protectionChip = protection
    ? `<span class="account-rail-icon ${protection.pillClass}" role="img" aria-label="Streak protection ${protection.state.toLowerCase()}" title="Streak protection is ${protection.state.toLowerCase()}; ${U.escapeAttr(protection.days)}"><i class="ph ${a.streakProtectionEnabled ? "ph-shield-check" : "ph-shield"}" aria-hidden="true"></i></span>`
    : "";
  const status = U.pillParts(statusKey);
  const statusIcons = {
    full: "ph-check-circle",
    success: "ph-check-circle",
    partial: "ph-warning-circle",
    skipped: "ph-skip-forward-circle",
    done: "ph-check-circle",
    error: "ph-x-circle",
    crashed: "ph-x-circle",
    interrupted: "ph-pause-circle",
    stopped: "ph-pause-circle",
    running: "ph-circle-notch",
    starting: "ph-circle-notch",
    stopping: "ph-stop-circle",
    pending: "ph-clock",
    sleeping: "ph-moon",
    stalled: "ph-pause-circle",
    idle: "ph-minus-circle",
  };
  const statusRail = `
    <aside class="account-status-rail" aria-label="Account status">
      <span class="account-rail-icon ${status.cls}" role="img" aria-label="${U.escapeAttr(status.label)}" title="${U.escapeAttr(status.label)}"><i class="ph ${statusIcons[statusKey] || statusIcons.idle}" aria-hidden="true"></i></span>
    </aside>`;
  const featuresOpen = expandedFeatures.has(a.key);
  // Per-activity accounting from the stored run history. An account with no
  // data yet (a script upgraded from before v5) shows a migration notice until
  // its first full v5 run; an account the script skipped (for example for a
  // high bot score) shows that instead of an empty table.
  const emailKey = a.email.trim().toLowerCase();
  const actDays = activityPayload?.accounts?.[emailKey] || null;
  let activityBody;
  let activitySummary = "";
  if (actDays?.length) {
    activityBody = renderActivity(actDays, {
      email: emailKey,
      selectedDay: selectedActivityDay.get(emailKey),
      expanded: expandedActivity,
    });
    activitySummary = summaryChips(pickDay(actDays, selectedActivityDay.get(emailKey)));
  } else if (activityPayload?.synced) {
    activityBody = renderMigration(activityPayload.scriptMajor);
    activitySummary = migrationChip(activityPayload.scriptMajor);
  } else if (activityPayload?.syncError || activityError) {
    activityBody = renderLoadError(activityPayload?.syncError || activityError);
  } else {
    activityBody = renderLoading(activityPayload ? "Syncing run history\u2026" : undefined);
  }
  const featureDetails = `<details class="account-feature-details" data-feature-details="${U.escapeAttr(a.key)}" ${featuresOpen ? "open" : ""}>
      <summary><span class="acc-detail-toggle account-feature-caret" aria-hidden="true"><i class="ph ph-caret-right"></i></span><span>Activity Status</span>${activitySummary ? `<span class="act-summary-verdict">${activitySummary}</span>` : ""}</summary>
      ${activityBody}
    </details>`;

  return `
    <div class="panel account-detail-panel">
      <div class="account-primary-row">
        ${statusRail}
        <div class="account-card-main">
          <div class="panel-head">
            <h2>
                <button type="button" class="acc-detail-toggle" data-toggle-details="${U.escapeAttr(a.key)}" aria-expanded="${isExpanded}" aria-controls="${detailsId}" title="${isExpanded ? "Collapse details" : "Expand details"}"><i class="ph ph-caret-right" aria-hidden="true"></i></button>
              ${U.escapeHtml(a.email)}
            </h2>
            ${a.index != null ? `<span class="tag-mini acc-tag-account-id">ACCOUNT_${a.index}</span>` : ""}
            ${a.configured ? "" : '<span class="tag-mini">unconfigured</span>'}
            ${renderTotpChip(a)}
          </div>
        </div>
        <span class="acc-detail-actions">${edit}${selectCheckbox}${runButton}</span>
      </div>
      <div class="panel-body account-detail-body" id="${detailsId}" ${isExpanded ? "" : "hidden"}>
        ${detailGroups(a, protection)}
      </div>
      <div class="account-secondary-row">
        <aside class="account-protection-rail" aria-label="Streak protection">${protectionChip}</aside>
        ${featureDetails}
        <div class="acc-feature-actions">${deleteButton}</div>
      </div>
    </div>`;
}

function render(root) {
  const container = U.$("#accountsContainer", root);
  const accounts = accountsPayload?.accounts || [];

  const liveByEmail = U.runAccountMap(context?.status);
  const errEl = U.$("#accountsError", root);
  if (errEl) {
    errEl.hidden = !accountsPayload?.apiError;
    if (accountsPayload?.apiError) errEl.textContent = accountsPayload.apiError;
  }

  if (!accounts.length) {
    container.innerHTML = '<p class="empty-note" style="padding:1.25rem">No accounts configured or observed yet.</p>';
    renderBatchToolbar(root);
    return;
  }

  container.innerHTML = accounts.map(a => {
    const live = liveByEmail.get(a.email.trim().toLowerCase()) || null;
    return renderAccountPanel(a, live);
  }).join("");

  container.querySelectorAll("button[data-run-account]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const index = Number(btn.dataset.runAccount);
      const account = accounts.find((a) => a.index === index);
      if (account) runAccount(account);
    }),
  );

  container.querySelectorAll("input[data-select-account]").forEach((input) =>
    input.addEventListener("change", () => {
      const index = Number(input.dataset.selectAccount);
      if (input.checked) selectedForBatch.add(index);
      else selectedForBatch.delete(index);
      renderBatchToolbar(root);
    }),
  );

  container.querySelectorAll("details[data-feature-details]").forEach((details) =>
    details.addEventListener("toggle", () => {
      const key = details.dataset.featureDetails;
      if (details.open) expandedFeatures.add(key);
      else expandedFeatures.delete(key);
    }),
  );

  container.querySelectorAll("select[data-act-day-select]").forEach((sel) =>
    sel.addEventListener("change", () => {
      const email = sel.dataset.actDaySelect;
      selectedActivityDay.set(email, sel.value);
      render(root);
      container
        .querySelector(`select[data-act-day-select="${CSS.escape(email)}"]`)
        ?.focus();
    }),
  );

  container.querySelectorAll("button[data-act-toggle]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const key = btn.dataset.actToggle;
      if (expandedActivity.has(key)) expandedActivity.delete(key);
      else expandedActivity.add(key);
      render(root);
      container
        .querySelector(`button[data-act-toggle="${CSS.escape(key)}"]`)
        ?.focus();
    }),
  );

  container.querySelectorAll("button[data-toggle-details]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const key = btn.dataset.toggleDetails;
      if (expandedAccounts.has(key)) expandedAccounts.delete(key);
      else expandedAccounts.add(key);
      render(root);
    }),
  );

  container.querySelectorAll("button[data-totp-chip]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const key = btn.dataset.totpChip;
      const account = accounts.find((a) => a.key === key);
      if (account) copyTotpForAccount(account, btn);
    }),
  );

  container.querySelectorAll("button[data-toggle-password]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const key = btn.dataset.togglePassword;
      const account = accounts.find((a) => a.key === key);
      if (account) toggleAccountPassword(account);
    }),
  );

  container.querySelectorAll("button[data-copy-password]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const key = btn.dataset.copyPassword;
      const account = accounts.find((a) => a.key === key);
      if (account) copyAccountPassword(account);
    }),
  );

  container.querySelectorAll("button[data-arm-delete]").forEach((btn) =>
    btn.addEventListener("click", () => {
      deleteArmed.add(btn.dataset.armDelete);
      render(root);
    }),
  );

  container.querySelectorAll("button[data-cancel-delete]").forEach((btn) =>
    btn.addEventListener("click", () => {
      deleteArmed.delete(btn.dataset.cancelDelete);
      render(root);
    }),
  );

  container.querySelectorAll("button[data-confirm-delete]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const key = btn.dataset.confirmDelete;
      const account = accounts.find((a) => a.key === key);
      if (account) deleteAccount(account);
    }),
  );

  renderBatchToolbar(root);
}

export default {
  id: "accounts",
  label: "Accounts",
  interval: 10000,

  mount(root, ctx) {
    rootEl = root;
    context = ctx;
    root.innerHTML = `
      <p class="notice notice--warn" id="accountsError" hidden></p>
      <section class="panel" id="pool" hidden></section>
      <div class="panel batch-select-box" id="accountsBatchToolbar">
          <div class="batch-select-header">
              <h2 class="batch-select-title">Batch run</h2>
              <div class="batch-select-controls">
                  <label class="check">
                      <input type="checkbox" id="accountsSelectAll">
                      <span>Select all</span>
                  </label>
                  <span class="hint" id="accountsSelectedCount"><span id="accountsSelectedCountValue">0/0</span><span class="accounts-selected-label"> selected</span></span>
                  <button type="button" class="btn btn-primary btn-small accounts-run-selected" id="accountsRunSelected" aria-label="Run selected accounts" title="Run selected accounts" disabled><i class="ph ph-play accounts-run-selected-icon" aria-hidden="true"></i><span class="accounts-run-selected-label">Run selected</span></button>
              </div>
          </div>
      </div>
      <div id="accountsContainer">
          <p class="empty-note" style="padding:1.25rem">Loading accounts configuration details&hellip;</p>
      </div>
      <p id="envNote" class="hint" style="margin-top: 1.5rem;">Accounts are configured in the bot&rsquo;s <code>.env</code> (<code>ACCOUNT_N_*</code>).
      When <code>BOT_ENV_FILE</code> is mounted read-only into the cluster dashboard, live TOTP codes and on-demand password reveal/copy are available here and synced to Rewards Central.</p>
    `;
    mountPool(root,ctx,async()=>{
      revealedPasswords.clear();
      visiblePasswords.clear();
      selectedForBatch.clear();
      ctx.invalidate();
      await this.refresh(ctx);
    });
    updatePool(root,ctx.status?.workerPool);
    mounted = true;
    startTotpTicker();

    U.$("#accountsSelectAll", root).addEventListener("change", (e) => {
      const configured = selectableAccounts();
      if (e.target.checked) configured.forEach((a) => selectedForBatch.add(a.index));
      else selectedForBatch.clear();
      render(root);
    });

    U.$("#accountsRunSelected", root).addEventListener("click", () => {
      runSelectedAccounts();
    });
  },

  onState(status) {
    if (!mounted) return;
    const before = rootEl.querySelector("#poolJobs")?.dataset.key;
    updatePool(rootEl,status.workerPool);
    if (before!==rootEl.querySelector("#poolJobs")?.dataset.key && accountsPayload) {
      render(rootEl);
      context.refresh();
    }
  },

  async refresh(ctx) {
    updatePool(rootEl,ctx.status?.workerPool);
    context = ctx;
    // Don't rebuild the DOM underneath an open day picker.
    if (document.activeElement?.matches?.("select[data-act-day-select]")) return;
    const [accounts, activity, totps] = await Promise.all([
      cached("accounts", ctx.api.accounts, 5000),
      cached("activityDays", () => ctx.api.activityDays(), 5000).catch((e) => {
        activityError = e?.message || "request failed";
        return null;
      }),
      ctx.api.accountTotps().catch(() => null),
    ]);
    accountsPayload = accounts;
    if (activity) {
      activityPayload = activity;
      activityError = null;
    }
    if (totps) {
      totpPayload = totps;
      if (typeof totps.serverTime === "number") {
        totpClockOffsetMs = totps.serverTime - Date.now();
      }
    }
    this.redraw(ctx);
  },

  redraw(ctx) {
    context = ctx || context;
    if (!mounted || !accountsPayload) return;
    render(rootEl);
  }
};