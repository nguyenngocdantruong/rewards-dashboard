"use strict";

const fs = require("node:fs");
const crypto = require("node:crypto");

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const BASE32_LOOKUP = new Map(
  Array.from(BASE32_ALPHABET, (ch, idx) => [ch, idx]),
);

function normalizeEmail(email) {
  return typeof email === "string" ? email.trim().toLowerCase() : "";
}

/**
 * Strip optional surrounding matching single/double quotes from a .env value.
 * Does not strip `#` inside values so passwords containing `#` stay intact.
 */
function parseEnvValue(raw) {
  const trimmed = raw.trim();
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

/**
 * Parse a Docker Compose / dotenv file into a plain key -> value object.
 */
function parseEnvContent(content) {
  const vars = {};
  const lines = String(content || "").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const withoutExport = line.startsWith("export ")
      ? line.slice(7).trim()
      : line;
    const eqIdx = withoutExport.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = withoutExport.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    const val = parseEnvValue(withoutExport.slice(eqIdx + 1));
    vars[key] = val;
  }
  return vars;
}

/**
 * Extract ACCOUNT_<N>_EMAIL / PASSWORD / TOTP_SECRET entries from parsed env vars.
 */
function extractAccountCredentials(vars) {
  const byIndex = new Map();
  const keyPattern = /^ACCOUNT_(\d+)_(EMAIL|PASSWORD|TOTP_SECRET)$/;

  for (const [key, value] of Object.entries(vars || {})) {
    const match = keyPattern.exec(key);
    if (!match) continue;
    const index = Number(match[1]);
    if (!Number.isInteger(index) || index < 1) continue;
    const field = match[2];

    let entry = byIndex.get(index);
    if (!entry) {
      entry = { index, email: "", password: "", totpSecret: "" };
      byIndex.set(index, entry);
    }
    if (field === "EMAIL") entry.email = value.trim();
    else if (field === "PASSWORD") entry.password = value;
    else if (field === "TOTP_SECRET") entry.totpSecret = value.trim();
  }

  const byEmail = new Map();
  for (const entry of byIndex.values()) {
    const emailKey = normalizeEmail(entry.email);
    if (emailKey && !byEmail.has(emailKey)) {
      byEmail.set(emailKey, entry);
    }
  }

  return { byIndex, byEmail };
}

/**
 * Extract raw Base32 secret from either a plain secret string or an otpauth:// URI.
 */
function extractTotpSecret(input) {
  if (typeof input !== "string") return "";
  const trimmed = input.trim();
  if (!trimmed) return "";
  if (/^otpauth:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return (parsed.searchParams.get("secret") || "").trim();
    } catch {
      return "";
    }
  }
  return trimmed;
}

/**
 * Decode RFC 4648 Base32 string (ignoring spaces, dashes, padding, case).
 */
function decodeBase32(secret) {
  const cleaned = extractTotpSecret(secret)
    .toUpperCase()
    .replace(/[\s-]+/g, "")
    .replace(/=+$/g, "");
  if (!cleaned) return null;

  let bits = 0;
  let value = 0;
  const bytes = [];

  for (let i = 0; i < cleaned.length; i += 1) {
    const digit = BASE32_LOOKUP.get(cleaned[i]);
    if (digit === undefined) return null;
    value = (value << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }

  if (!bytes.length) return null;
  return Buffer.from(bytes);
}

/**
 * Generate an RFC 6238 TOTP code (HMAC-SHA1, 30s step, 6 digits by default).
 */
function generateTotp(secret, nowMs = Date.now(), opts = {}) {
  const period = Number(opts.period) > 0 ? Number(opts.period) : 30;
  const digits = Number(opts.digits) > 0 ? Number(opts.digits) : 6;
  const key = decodeBase32(secret);
  if (!key) return null;

  const epochSec = Math.floor(nowMs / 1000);
  const counter = Math.floor(epochSec / period);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter));

  const hmac = crypto.createHmac("sha1", key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  const mod = 10 ** digits;
  const code = String(binary % mod).padStart(digits, "0");
  const elapsedSec = epochSec % period;
  const remainingSec = period - elapsedSec;
  const expiresAt = (counter + 1) * period * 1000;

  return { code, period, remainingSec, expiresAt };
}

class EnvCredentialsStore {
  constructor(filePath = "") {
    this.filePath = typeof filePath === "string" ? filePath.trim() : "";
    this._cachedStatKey = null;
    this._cachedData = { byIndex: new Map(), byEmail: new Map() };
    this._available = false;
  }

  _load() {
    if (!this.filePath) {
      this._available = false;
      return this._cachedData;
    }

    let stat;
    try {
      stat = fs.statSync(this.filePath);
    } catch {
      this._available = false;
      this._cachedStatKey = null;
      this._cachedData = { byIndex: new Map(), byEmail: new Map() };
      return this._cachedData;
    }

    const statKey = `${stat.mtimeMs}:${stat.size}`;
    if (this._cachedStatKey === statKey && this._available) {
      return this._cachedData;
    }

    try {
      const content = fs.readFileSync(this.filePath, "utf8");
      const vars = parseEnvContent(content);
      this._cachedData = extractAccountCredentials(vars);
      this._cachedStatKey = statKey;
      this._available = true;
    } catch {
      this._available = false;
      this._cachedStatKey = null;
      this._cachedData = { byIndex: new Map(), byEmail: new Map() };
    }

    return this._cachedData;
  }

  isAvailable() {
    this._load();
    return this._available;
  }

  find({ email, index } = {}) {
    const data = this._load();
    const emailKey = normalizeEmail(email);
    if (emailKey && data.byEmail.has(emailKey)) {
      return data.byEmail.get(emailKey);
    }
    const idx = Number(index);
    if (Number.isInteger(idx) && data.byIndex.has(idx)) {
      return data.byIndex.get(idx);
    }
    return null;
  }

  hasTotp(query) {
    const entry = this.find(query);
    return Boolean(entry && entry.totpSecret && decodeBase32(entry.totpSecret));
  }

  hasPassword(query) {
    const entry = this.find(query);
    return Boolean(entry && entry.password);
  }

  getPassword(query) {
    const entry = this.find(query);
    if (!entry || !entry.password) return null;
    return {
      index: entry.index,
      email: entry.email,
      password: entry.password,
    };
  }

  getSnapshotCredentials(query) {
    const entry = this.find(query);
    if (!entry) return null;
    const creds = {};
    if (entry.password) creds.password = entry.password;
    if (entry.totpSecret) creds.totpSecret = entry.totpSecret;
    return Object.keys(creds).length ? creds : null;
  }

  allTotpCodes(nowMs = Date.now()) {
    const data = this._load();
    const accounts = {};
    const byIndex = {};

    for (const entry of data.byIndex.values()) {
      if (!entry.totpSecret) continue;
      const totp = generateTotp(entry.totpSecret, nowMs);
      if (!totp) continue;
      const payload = {
        index: entry.index,
        email: entry.email,
        secret: extractTotpSecret(entry.totpSecret),
        ...totp,
      };
      byIndex[entry.index] = payload;
      const emailKey = normalizeEmail(entry.email);
      if (emailKey) accounts[emailKey] = payload;
    }

    return {
      available: this._available,
      serverTime: nowMs,
      period: 30,
      accounts,
      byIndex,
    };
  }
}

module.exports = {
  parseEnvContent,
  extractAccountCredentials,
  decodeBase32,
  generateTotp,
  EnvCredentialsStore,
};
