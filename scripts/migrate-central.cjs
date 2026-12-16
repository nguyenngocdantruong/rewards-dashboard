"use strict";
// Offline cutover. The default validates the source against an in-memory database.
const { DatabaseSync, backup } = require("node:sqlite");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { AccountVault, check } = require("../rewards-dashboard/lib/accountVault");
const { createManaged, vaultKey } = require("../reward-dashboard-back/lib/managed");
async function migrate({
  pool,
  central,
  proxy,
  apply = false,
  key = process.env.POOL_KEY,
  token = process.env.MANAGED_TOKEN,
  name = "Server chính",
  expected = 9,
}) {
  const read = (file) => new DatabaseSync(file, { readOnly: true });
  const source = read(path.join(pool, "dashboard", "dashboard.sqlite"));
  const sessions = read(path.join(pool, "workers", "sessions.db"));
  const inventory = read(proxy);
  const target = path.join(central, "aggregator.sqlite");
  const origin = read(target);
  let db;
  try {
    check(/^[a-f0-9]{64}$/i.test(key || ""), "Missing pool key");
    check(!source.prepare("SELECT 1 FROM pool_jobs").get(), "Wait for pool jobs and reports to finish");
    const vault = Object.assign(Object.create(AccountVault.prototype), {
      db: source,
      key: Buffer.from(key, "hex"),
    });
    const accounts = vault.list();
    check(accounts.length === expected, "Unexpected account count");
    check(origin.prepare("SELECT 1 FROM users WHERE id='admin' AND role='admin'").get(), "Missing admin");
    const old = JSON.parse(
      source.prepare("SELECT value FROM meta WHERE key='schedule'").get()?.value || "{}",
    );
    const match = old.cron?.match(/^(\d+) (\d+) \* \* \*$/);
    check(!old.enabled || (match && +match[1] < 60 && +match[2] < 24), "Expected one daily schedule");
    if (apply) {
      check(/^[a-f0-9]{64}$/.test(token || ""), "Missing managed cluster token");
      const dest = path.join(central, "backups");
      fs.mkdirSync(dest, { mode: 0o700, recursive: true });
      await backup(origin, path.join(dest, "before-managed-" + Date.now() + ".sqlite"));
    }
    db = new DatabaseSync(apply ? target : ":memory:");
    const m = createManaged({ db, key: apply ? vaultKey(central) : crypto.randomBytes(32) });
    const cid = crypto.randomUUID();
    const report = { apply, accounts: 0, withSession: 0, tailscale: 0, direct: 0, history: 0, scheduled: 0 };
    m.transaction(() => {
      check(!db.prepare("SELECT 1 FROM mc_meta WHERE k='imported'").get(), "Already imported");
      check(
        !db.prepare("SELECT 1 FROM mc_policy WHERE uid='admin' AND schedule IS NOT NULL").get(),
        "Admin schedule exists",
      );
      db.prepare("INSERT INTO mc_clusters VALUES(?,?,?,0,1,0)").run(
        cid,
        name,
        crypto
          .createHash("sha256")
          .update(token || cid)
          .digest("hex"),
      );
      const scheduled = [];
      for (const item of accounts) {
        const { index, ...credentials } = item;
        const email = credentials.EMAIL.toLowerCase();
        const aid = crypto.randomUUID();
        const has = !!sessions
          .prepare("SELECT 1 FROM sessions WHERE email=? COLLATE NOCASE AND length(storage_state)>2")
          .get(email);
        const recent = source
          .prepare(
            "SELECT last_points,last_end_at,last_outcome,last_gained FROM accounts WHERE email=? COLLATE NOCASE",
          )
          .get(email);
        let connection = "direct";
        if (credentials.PROXY_URL) {
          check(
            !credentials.PROXY_USERNAME && !credentials.PROXY_PASSWORD,
            "Authenticated proxy needs explicit mapping",
          );
          check(
            /^(http:\/\/)?ts-proxy-manager\/?$/.test(credentials.PROXY_URL),
            "Unknown legacy proxy, explicit mapping required",
          );
          const node = inventory
            .prepare("SELECT id FROM proxy_nodes WHERE port=?")
            .get(Number(credentials.PROXY_PORT));
          check(node, "Unknown legacy Tailscale port");
          connection = "ts:" + cid + ":" + node.id;
          report.tailscale++;
        } else report.direct++;
        for (const k of Object.keys(credentials))
          if (k.startsWith("PROXY_") && k !== "PROXY_HTTP") delete credentials[k];
        db.prepare("INSERT INTO mc_accounts VALUES(?,'admin',?,?,?,'',?,1,?)").run(
          aid,
          email,
          m.seal(aid, credentials),
          connection,
          has ? cid : null,
          recent?.last_points ?? null,
        );
        report.accounts++;
        if (has) report.withSession++;
        if (!(old.excludedAccountIndexes || []).includes(index)) scheduled.push(aid);
        const points = db.prepare("INSERT OR IGNORE INTO mc_points VALUES(?,?,?,?)");
        for (const row of source
          .prepare("SELECT ts,points,gained FROM account_history WHERE email=? COLLATE NOCASE")
          .all(email)) {
          const t = Date.parse(row.ts);
          if (!Number.isFinite(t)) continue;
          if (
            t >= Date.parse(new Date(Date.now() + 25200000).toISOString().slice(0, 10) + "T00:00:00+07:00") &&
            (recent?.last_outcome !== "completed" || t !== Date.parse(recent.last_end_at))
          )
            continue;
          report.history += points.run(aid, t, row.points, row.gained).changes;
        }
        if (recent?.last_outcome === "completed" && recent.last_end_at)
          points.run(aid, Date.parse(recent.last_end_at), recent.last_points, recent.last_gained);
      }
      if (old.enabled && scheduled.length) {
        const time = match[2].padStart(2, "0") + ":" + match[1].padStart(2, "0");
        const schedule = { accounts: scheduled, time, profile: "" };
        const local = new Date(Date.now() + 25200000).toISOString();
        // Never catch up a pre-cutover schedule on the day of the move.
        db.prepare(
          "INSERT INTO mc_policy(uid,schedule,lastDay) VALUES('admin',?,?) ON CONFLICT(uid) DO UPDATE SET schedule=excluded.schedule,lastDay=excluded.lastDay",
        ).run(JSON.stringify(schedule), local.slice(11, 16) >= time ? local.slice(0, 10) : null);
        report.scheduled = scheduled.length;
      }
      db.prepare("INSERT INTO mc_meta(k) VALUES('imported')").run();
      db.prepare("INSERT INTO mc_audit VALUES(?,'admin','import',?)").run(Date.now(), cid);
    });
    return report;
  } finally {
    for (const d of [db, source, sessions, inventory, origin]) d?.close();
  }
}
if (require.main === module) {
  process.umask(0o077);
  const [pool, central, proxy, flag] = process.argv.slice(2);
  if (!pool || !central || !proxy || (flag && flag !== "--apply"))
    throw Error("Usage: node scripts/migrate-central.cjs POOL_ROOT CENTRAL_DIR PROXIES_SQLITE [--apply]");
  migrate({ pool, central, proxy, apply: flag === "--apply" })
    .then((result) => console.log(result))
    .catch((e) => {
      console.error(e.statusCode ? e.message : e.code || "Migration failed");
      process.exitCode = 1;
    });
}
module.exports = { migrate };
