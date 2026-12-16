#!/usr/bin/env node
"use strict";
// Run against a fresh staging directory. Never modify the source deployment.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync, backup } = require("node:sqlite");
const { execFileSync } = require("node:child_process");
const { AccountVault, fields, normalize, check } = require("../rewards-dashboard/lib/accountVault");
const { isValidCron } = require("../rewards-dashboard/lib/cron");
const { parseEnvContent } = require("../rewards-dashboard/lib/envCredentials");

async function copyDatabase(src, dst) {
  const source = new DatabaseSync(src, { readOnly: true });
  try {
    await backup(source, dst);
  } finally {
    source.close();
  }
  const db = new DatabaseSync(dst);
  try {
    check(db.prepare("PRAGMA quick_check").get().quick_check === "ok", "Database check failed");
  } finally {
    db.close();
  }
}

async function migrate({ source, configDir, sessionFile, dest, env, key }) {
  check(/^[0-9a-f]{64}$/i.test(key || ""), "Missing POOL_KEY");
  const accounts = [];
  const seen = new Set();
  for (const name of Object.keys(env)) {
    const m = name.match(/^ACCOUNT_([1-9]\d*)_EMAIL$/);
    if (!m || !env[name].trim()) continue;
    const index = Number(m[1]);
    const prefix = "ACCOUNT_" + index + "_";
    const row = normalize(
      Object.fromEntries(
        fields.filter((k) => Object.hasOwn(env, prefix + k)).map((k) => [k, env[prefix + k]]),
      ),
    );
    check(
      Number.isSafeInteger(index) && !seen.has(row.EMAIL.toLowerCase()),
      "Invalid index or duplicate account",
    );
    seen.add(row.EMAIL.toLowerCase());
    accounts.push({ index, row });
  }
  check(accounts.length, "Empty source roster");
  const config = path.join(configDir, "config.json");
  const parsed = JSON.parse(fs.readFileSync(config, "utf8"));
  check(parsed.workers && parsed.searchSettings, "Not a v4 bot config");
  const scheduleFile = path.join(configDir, "schedule.json");
  const remote = fs.existsSync(scheduleFile) ? JSON.parse(fs.readFileSync(scheduleFile, "utf8")) : null;
  const dashboard = path.join(dest, "dashboard");
  const workers = path.join(dest, "workers");
  fs.mkdirSync(dest, { mode: 0o700 });
  fs.mkdirSync(dashboard, { mode: 0o700 });
  fs.mkdirSync(workers, { mode: 0o700 });
  const file = path.join(dashboard, "dashboard.sqlite");
  await copyDatabase(path.join(source, "dashboard.sqlite"), file);
  const settings = path.join(source, "cluster-export.json");
  if (fs.existsSync(settings)) fs.copyFileSync(settings, path.join(dashboard, "cluster-export.json"));
  await copyDatabase(sessionFile, path.join(workers, "sessions.db"));
  const db = new DatabaseSync(file);
  try {
    check(
      !db.prepare("SELECT 1 FROM sqlite_master WHERE name='pool_vault'").get(),
      "Source already uses pool",
    );
    db.exec("BEGIN IMMEDIATE");
    const vault = new AccountVault(db, key, "", config);
    const insert = db.prepare("INSERT INTO pool_vault(id,data) VALUES(?,?)");
    for (const { index, row } of accounts) {
      insert.run(index, vault.seal(row));
      check(JSON.stringify(row) === JSON.stringify(vault.read(index)), "Credential verification failed");
    }
    const local = JSON.parse(
      db.prepare("SELECT value FROM meta WHERE key='schedule'").get()?.value || "{}",
    );
    if (remote?.enabled) {
      check(!local.enabled && isValidCron(remote.cron), "Resolve conflicting or invalid schedules first");
      const excluded = remote.excludedAccountIndexes || [];
      check(
        excluded.every((n) => accounts.some((a) => a.index === n)),
        "Unknown schedule exclusions",
      );
      const schedule = {
        enabled: true,
        cron: remote.cron,
        excludedAccountIndexes: excluded,
        skipIfRunning: remote.skipIfRunning !== false,
        misfirePolicy: "skip",
      };
      db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('schedule',?)").run(
        JSON.stringify(schedule),
      );
    }
    db.exec("COMMIT");
    return {
      accounts: accounts.length,
      proxies: accounts.filter((a) => a.row.PROXY_URL).length,
      runs: db.prepare("SELECT count(*) n FROM runs").get().n,
      cron: remote?.enabled ? remote.cron : local.cron,
      scheduled: !!(remote?.enabled || local.enabled),
    };
  } finally {
    db.close();
  }
}
if (require.main === module) {
  process.umask(0o077);
  const [source, configDir, sessionFile, dest, bot] = process.argv.slice(2);
  if (!bot)
    throw Error(
      "Usage: node scripts/migrate-pool.cjs DATA_DIR CONFIG_DIR SESSIONS_DB NEW_DEST BOT_CONTAINER_OR_ENV_FILE",
    );
  const env = fs.existsSync(bot)
    ? parseEnvContent(fs.readFileSync(bot, "utf8"))
    : Object.fromEntries(
        JSON.parse(
          execFileSync("docker", ["inspect", "--format", "{{json .Config.Env}}", bot], {
            encoding: "utf8",
          }),
        )
          .filter((v) => v.startsWith("ACCOUNT_"))
          .map((v) => [v.slice(0, v.indexOf("=")), v.slice(v.indexOf("=") + 1)]),
      );
  migrate({ source, configDir, sessionFile, dest, env, key: process.env.POOL_KEY })
    .then((report) => console.log(JSON.stringify(report)))
    .catch((e) => {
      console.error(e.message);
      process.exitCode = 1;
    });
}
module.exports = { migrate };
