"use strict";

const crypto = require("node:crypto");

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const BASE32_LOOKUP = new Map(
  Array.from(BASE32_ALPHABET, (ch, idx) => [ch, idx]),
);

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

function isValidTotpSecret(secret) {
  return Boolean(decodeBase32(secret));
}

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

/**
 * Strip raw `password` and `totpSecret` from a cluster snapshot payload before
 * sending it in /api/dashboard or /api/cluster/:name, replacing them with safe
 * boolean indicators. Legacy snapshots without these fields stay untouched.
 */
function sanitizePayloadForClient(payload) {
  if (!payload || typeof payload !== "object") return {};
  if (!Array.isArray(payload.accounts)) return payload;
  const accounts = payload.accounts.map((acc) => {
    if (!acc || typeof acc !== "object") return acc;
    const { password, totpSecret, ...rest } = acc;
    return {
      ...rest,
      hasPassword: typeof password === "string" && password.length > 0,
      hasTotpSecret: typeof totpSecret === "string" && isValidTotpSecret(totpSecret),
    };
  });
  return { ...payload, accounts };
}

module.exports = {
  decodeBase32,
  isValidTotpSecret,
  generateTotp,
  sanitizePayloadForClient,
};
