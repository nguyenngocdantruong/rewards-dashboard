"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const ACCOUNT_FIELDS = [
  "EMAIL",
  "PASSWORD",
  "TOTP_SECRET",
  "PROXY_URL",
  "PROXY_PORT",
  "PROXY_USERNAME",
  "PROXY_PASSWORD",
];

const ACCOUNT_KEY_RE = /^ACCOUNT_(\d+)_(EMAIL|PASSWORD|TOTP_SECRET|PROXY_URL|PROXY_PORT|PROXY_USERNAME|PROXY_PASSWORD)$/;

function normalizeEmail(email) {
  return typeof email === "string" ? email.trim().toLowerCase() : "";
}

function unquoteEnvValue(raw) {
  const trimmed = String(raw ?? "").trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if (first === '"' && last === '"') {
      return trimmed
        .slice(1, -1)
        .replace(/\\n/g, "\n")
        .replace(/\\r/g, "\r")
        .replace(/\\t/g, "\t")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\");
    }
    if (first === "'" && last === "'") {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function formatEnvValue(value) {
  const str = String(value ?? "");
  if (/[\r\n]/.test(str)) {
    throw new Error("Giá trị cấu hình không được chứa ký tự xuống dòng.");
  }
  if (/^\s|\s$/.test(str) || str.includes('"') || str.includes("'")) {
    return `"${str.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  return str;
}

function parseAccountEntries(content) {
  const byIndex = new Map();
  const lines = String(content || "").split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const withoutExport = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eq = withoutExport.indexOf("=");
    if (eq <= 0) continue;
    const key = withoutExport.slice(0, eq).trim();
    const match = ACCOUNT_KEY_RE.exec(key);
    if (!match) continue;
    const index = Number(match[1]);
    if (!Number.isInteger(index) || index < 1) continue;
    const field = match[2];
    const value = unquoteEnvValue(withoutExport.slice(eq + 1));

    let entry = byIndex.get(index);
    if (!entry) {
      entry = {
        index,
        email: "",
        password: "",
        totpSecret: "",
        proxyUrl: "",
        proxyPort: "",
        proxyUsername: "",
        proxyPassword: "",
      };
      byIndex.set(index, entry);
    }
    if (field === "EMAIL") entry.email = value.trim();
    else if (field === "PASSWORD") entry.password = value;
    else if (field === "TOTP_SECRET") entry.totpSecret = value.trim();
    else if (field === "PROXY_URL") entry.proxyUrl = value.trim();
    else if (field === "PROXY_PORT") entry.proxyPort = value.trim();
    else if (field === "PROXY_USERNAME") entry.proxyUsername = value.trim();
    else if (field === "PROXY_PASSWORD") entry.proxyPassword = value;
  }

  return [...byIndex.values()].sort((a, b) => a.index - b.index);
}

function buildAccountLines(entry) {
  const idx = entry.index;
  const lines = [];
  if (entry.email) lines.push(`ACCOUNT_${idx}_EMAIL=${formatEnvValue(entry.email)}`);
  if (entry.password) lines.push(`ACCOUNT_${idx}_PASSWORD=${formatEnvValue(entry.password)}`);
  if (entry.totpSecret) lines.push(`ACCOUNT_${idx}_TOTP_SECRET=${formatEnvValue(entry.totpSecret)}`);
  if (entry.proxyUrl) lines.push(`ACCOUNT_${idx}_PROXY_URL=${formatEnvValue(entry.proxyUrl)}`);
  if (entry.proxyPort) lines.push(`ACCOUNT_${idx}_PROXY_PORT=${formatEnvValue(entry.proxyPort)}`);
  if (entry.proxyUsername) lines.push(`ACCOUNT_${idx}_PROXY_USERNAME=${formatEnvValue(entry.proxyUsername)}`);
  if (entry.proxyPassword) lines.push(`ACCOUNT_${idx}_PROXY_PASSWORD=${formatEnvValue(entry.proxyPassword)}`);
  return lines;
}

function buildEnvSnippet(entry) {
  return buildAccountLines(entry).join("\n");
}

function rewriteAccountBlock(content, index, newEntryOrNull) {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const rawLines = content ? content.split(/\r?\n/) : [];
  const prefix = `ACCOUNT_${index}_`;
  const kept = [];
  let firstMatchIdx = -1;

  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i];
    const trimmed = raw.trim();
    const withoutExport = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eq = withoutExport.indexOf("=");
    const key = eq > 0 ? withoutExport.slice(0, eq).trim() : "";
    const isTarget = key.startsWith(prefix) && ACCOUNT_KEY_RE.test(key);
    if (isTarget) {
      if (firstMatchIdx === -1) firstMatchIdx = kept.length;
      continue;
    }
    kept.push(raw);
  }

  if (newEntryOrNull) {
    const blockLines = buildAccountLines({ ...newEntryOrNull, index });
    if (firstMatchIdx !== -1) {
      kept.splice(firstMatchIdx, 0, ...blockLines);
    } else {
      // Trim trailing blank lines before appending cleanly
      while (kept.length && kept[kept.length - 1] === "") kept.pop();
      if (kept.length) kept.push("");
      kept.push(...blockLines);
    }
  }

  // Collapse excess trailing blank lines to single trailing newline
  while (kept.length && kept[kept.length - 1] === "") kept.pop();
  return kept.length ? kept.join(eol) + eol : "";
}

function hashAccountEntry(entry) {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify([
      entry.email || "",
      entry.password || "",
      entry.totpSecret || "",
      entry.proxyUrl || "",
      entry.proxyPort || "",
      entry.proxyUsername || "",
      entry.proxyPassword || "",
    ]))
    .digest("hex")
    .slice(0, 16);
}

function snapshotAccountsState(entries) {
  const snap = {};
  for (const acc of entries) {
    snap[String(acc.index)] = {
      index: acc.index,
      email: acc.email,
      proxyUrl: acc.proxyUrl || "",
      proxyPort: acc.proxyPort || "",
      hash: hashAccountEntry(acc),
    };
  }
  return snap;
}

function computePendingDiff(appliedSnap, currentEntries) {
  if (!appliedSnap || typeof appliedSnap !== "object") {
    return { hasChanges: false, count: 0, changes: [] };
  }
  const currentMap = new Map(currentEntries.map((e) => [String(e.index), e]));
  const changes = [];

  for (const [key, curr] of currentMap) {
    const prev = appliedSnap[key];
    const currHash = hashAccountEntry(curr);
    if (!prev) {
      changes.push({
        type: "added",
        index: curr.index,
        email: curr.email,
        summary: `Thêm ACCOUNT_${curr.index} (${curr.email})`,
      });
    } else if (prev.hash !== currHash) {
      const proxyChanged = prev.proxyUrl !== (curr.proxyUrl || "") || prev.proxyPort !== (curr.proxyPort || "");
      const emailChanged = prev.email !== curr.email;
      const detail = emailChanged
        ? `Cập nhật ACCOUNT_${curr.index} (${curr.email})`
        : proxyChanged
          ? `Đổi proxy ACCOUNT_${curr.index} (${curr.email})`
          : `Cập nhật ACCOUNT_${curr.index} (${curr.email})`;
      changes.push({
        type: "updated",
        index: curr.index,
        email: curr.email,
        summary: detail,
      });
    }
  }

  for (const [key, prev] of Object.entries(appliedSnap)) {
    if (!currentMap.has(key)) {
      changes.push({
        type: "deleted",
        index: prev.index,
        email: prev.email,
        summary: `Xóa ACCOUNT_${prev.index} (${prev.email})`,
      });
    }
  }

  changes.sort((a, b) => a.index - b.index);
  return {
    hasChanges: changes.length > 0,
    count: changes.length,
    changes,
  };
}

class EnvAccountsStore {
  constructor({ envFilePath = "", backupsDir = "", getSetting, setSetting }) {
    this.envFilePath = String(envFilePath || "").trim();
    this.backupsDir = String(backupsDir || "").trim();
    this.getSetting = getSetting;
    this.setSetting = setSetting;
    if (this.backupsDir) {
      fs.mkdirSync(this.backupsDir, { recursive: true });
    }
  }

  isAvailable() {
    if (!this.envFilePath) return false;
    try {
      fs.accessSync(this.envFilePath, fs.constants.R_OK | fs.constants.W_OK);
      return true;
    } catch {
      return false;
    }
  }

  _readRaw() {
    if (!this.envFilePath) throw new Error("BOT_ENV_FILE chưa được cấu hình.");
    return fs.readFileSync(this.envFilePath, "utf8");
  }

  _writeRaw(nextContent) {
    if (this.backupsDir) {
      try {
        const current = fs.readFileSync(this.envFilePath, "utf8");
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        fs.writeFileSync(path.join(this.backupsDir, `bot.env.${stamp}.bak`), current, { mode: 0o600 });
        // Keep last 15 backups
        const files = fs
          .readdirSync(this.backupsDir)
          .filter((f) => f.startsWith("bot.env.") && f.endsWith(".bak"))
          .sort();
        while (files.length > 15) {
          const oldest = files.shift();
          try { fs.unlinkSync(path.join(this.backupsDir, oldest)); } catch {}
        }
      } catch {}
    }
    // Single-file bind mounts in Docker cannot use cross-device rename; write in place.
    fs.writeFileSync(this.envFilePath, nextContent, "utf8");
  }

  ensureBaseline() {
    if (!this.isAvailable() || !this.getSetting || !this.setSetting) return null;
    const raw = this.getSetting("bot_env_applied_snapshot");
    if (raw) {
      try { return JSON.parse(raw); } catch {}
    }
    const snap = snapshotAccountsState(this.listRaw());
    this.setSetting("bot_env_applied_snapshot", JSON.stringify(snap));
    this.setSetting("bot_env_applied_at", new Date().toISOString());
    return snap;
  }

  markApplied() {
    const snap = snapshotAccountsState(this.listRaw());
    const nowIso = new Date().toISOString();
    if (this.setSetting) {
      this.setSetting("bot_env_applied_snapshot", JSON.stringify(snap));
      this.setSetting("bot_env_applied_at", nowIso);
    }
    return { appliedAt: nowIso, count: Object.keys(snap).length };
  }

  getPendingStatus() {
    if (!this.isAvailable()) {
      return { available: false, hasChanges: false, count: 0, changes: [], appliedAt: null };
    }
    const baseline = this.ensureBaseline();
    const diff = computePendingDiff(baseline, this.listRaw());
    return {
      available: true,
      ...diff,
      appliedAt: this.getSetting ? this.getSetting("bot_env_applied_at") || null : null,
    };
  }

  listRaw() {
    if (!this.isAvailable()) return [];
    return parseAccountEntries(this._readRaw());
  }

  nextFreeIndex() {
    const entries = this.listRaw();
    const used = new Set(entries.map((e) => e.index));
    let n = 1;
    while (used.has(n)) n += 1;
    return n;
  }

  listPublic() {
    const entries = this.listRaw();
    return entries.map((e) => ({
      index: e.index,
      email: e.email,
      hasPassword: Boolean(e.password),
      hasTotp: Boolean(e.totpSecret),
      proxyUrl: e.proxyUrl,
      proxyPort: e.proxyPort,
      proxyUsername: e.proxyUsername,
      hasProxyPassword: Boolean(e.proxyPassword),
    }));
  }

  getDetailed(index) {
    const idx = Number(index);
    const found = this.listRaw().find((e) => e.index === idx);
    return found || null;
  }

  saveAccount(input) {
    if (!this.isAvailable()) {
      throw new Error("File .env của bot chưa được mount đọc-ghi vào proxy manager.");
    }
    const index = Number(input.index);
    if (!Number.isInteger(index) || index < 1 || index > 999) {
      throw new Error("Số thứ tự ACCOUNT_N phải là số nguyên từ 1 đến 999.");
    }
    const email = String(input.email || "").trim();
    if (!email || !email.includes("@")) {
      throw new Error("Vui lòng nhập email tài khoản hợp lệ.");
    }

    const existingAll = this.listRaw();
    const existingSelf = existingAll.find((e) => e.index === index) || null;
    const duplicate = existingAll.find(
      (e) => e.index !== index && normalizeEmail(e.email) === normalizeEmail(email),
    );
    if (duplicate && !input.allowDuplicateEmail) {
      const err = new Error(
        `Email ${email} đã tồn tại ở ACCOUNT_${duplicate.index}. Hãy chọn sửa ACCOUNT_${duplicate.index} hoặc đổi email khác.`,
      );
      err.statusCode = 409;
      throw err;
    }

    // Preserve existing secrets if editing and the user left password/totp blank
    const password =
      input.password !== undefined && input.password !== ""
        ? String(input.password)
        : (existingSelf?.password || "");
    const totpSecret =
      input.totpSecret !== undefined
        ? (String(input.totpSecret).trim() || (input.clearTotp ? "" : existingSelf?.totpSecret || ""))
        : (existingSelf?.totpSecret || "");

    const proxyUrl = String(input.proxyUrl ?? "").trim().replace(/\/+$/, "");
    const proxyPort = String(input.proxyPort ?? "").trim();
    if (proxyUrl && !/^https?:\/\/|^socks5h?:\/\//i.test(proxyUrl)) {
      throw new Error("PROXY_URL phải bắt đầu bằng http://, https:// hoặc socks5://.");
    }
    if (proxyPort && (!/^\d{1,5}$/.test(proxyPort) || Number(proxyPort) < 1 || Number(proxyPort) > 65535)) {
      throw new Error("PROXY_PORT phải nằm trong khoảng 1–65535.");
    }
    if (proxyUrl && !proxyPort) {
      throw new Error("Đã nhập PROXY_URL thì cần nhập thêm PROXY_PORT.");
    }

    const proxyUsername = String(input.proxyUsername ?? "").trim();
    const proxyPassword =
      input.proxyPassword !== undefined && input.proxyPassword !== ""
        ? String(input.proxyPassword)
        : (proxyUsername && existingSelf?.proxyUsername === proxyUsername ? existingSelf?.proxyPassword || "" : "");

    const entry = {
      index,
      email,
      password,
      totpSecret,
      proxyUrl,
      proxyPort,
      proxyUsername,
      proxyPassword,
    };

    // Ensure baseline is captured BEFORE first write so diff works cleanly
    this.ensureBaseline();
    const currentRaw = this._readRaw();
    const nextRaw = rewriteAccountBlock(currentRaw, index, entry);
    this._writeRaw(nextRaw);

    return {
      account: {
        index: entry.index,
        email: entry.email,
        hasPassword: Boolean(entry.password),
        hasTotp: Boolean(entry.totpSecret),
        proxyUrl: entry.proxyUrl,
        proxyPort: entry.proxyPort,
        proxyUsername: entry.proxyUsername,
        hasProxyPassword: Boolean(entry.proxyPassword),
      },
      snippet: buildEnvSnippet(entry),
      pending: this.getPendingStatus(),
    };
  }

  deleteAccount(index) {
    if (!this.isAvailable()) {
      throw new Error("File .env của bot chưa được mount đọc-ghi vào proxy manager.");
    }
    const idx = Number(index);
    if (!Number.isInteger(idx) || idx < 1) {
      throw new Error("Số thứ tự ACCOUNT_N không hợp lệ.");
    }
    this.ensureBaseline();
    const currentRaw = this._readRaw();
    const nextRaw = rewriteAccountBlock(currentRaw, idx, null);
    this._writeRaw(nextRaw);
    return {
      deleted: true,
      index: idx,
      pending: this.getPendingStatus(),
    };
  }
}

module.exports = {
  ACCOUNT_FIELDS,
  parseAccountEntries,
  buildEnvSnippet,
  rewriteAccountBlock,
  snapshotAccountsState,
  computePendingDiff,
  EnvAccountsStore,
};
