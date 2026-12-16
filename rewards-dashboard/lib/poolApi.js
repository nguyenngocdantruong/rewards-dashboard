"use strict";
const { check } = require("./accountVault");
function merge(base, patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return patch;
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    check(!["__proto__", "constructor", "prototype"].includes(key), "Invalid field");
    out[key] = merge(out[key], value);
  }
  return out;
}
function settings(config, reveal) {
  if (!reveal) {
    for (const section of Object.values(config.webhook || {})) {
      if (!section || typeof section !== "object") continue;
      for (const key of Object.keys(section)) {
        if (/token|url|chatId|topic/i.test(key) && section[key]) section[key] = "***REDACTED***";
      }
    }
  }
  return { config };
}
async function poolApi(pool, path, method, query, body, logs) {
  const vault = pool.vault;
  if (path === "/api/pool" && method === "GET") {
    return { slots: pool.slots, jobs: pool.view(), accounts: vault.publicList() };
  }
  if (path === "/api/pool/accounts" && method === "POST") {
    const result = vault.mutate(await body(), (email) => pool.locked.has(email.toLowerCase()));
    if (!result.backup) pool.change(true);
    return result;
  }
  if (path === "/api/pool/cancel" && method === "POST") {
    pool.cancel((await body()).id);
    return { ok: true };
  }
  if (path === "/api/control/start" && method === "POST") return pool.local(await body());
  if (path.startsWith("/api/control/")) check(false, "Use Accounts to stop a specific worker", 409);
  if (path === "/api/config") {
    if (method === "GET") return settings(vault.read(0), query.get("reveal") === "1");
    if (method === "PATCH" || method === "PUT") {
      const value = merge(method === "PATCH" ? vault.read(0) : {}, await body());
      check(
        value?.workers &&
          value.searchSettings &&
          Number.isInteger(value.clusters) &&
          !JSON.stringify(value).includes("***REDACTED***"),
        "Invalid or redacted configuration",
      );
      vault.update(0, value);
      return { ok: true };
    }
  }
  if (path === "/api/config/diff") return { upToDate: true };
  if (path === "/api/logs") return { logs };
  if (/^\/api\/(diagnostics|sessions|config\/sync)(\/|$)/.test(path))
    check(false, "Unavailable in worker mode", 409);
}
module.exports = { poolApi };
