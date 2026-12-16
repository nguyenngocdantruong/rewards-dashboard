"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { migrate } = require("../../scripts/migrate-pool.cjs");
const { AccountVault } = require("../lib/accountVault");

test("offline migration preserves sparse indexes, history, schedule and sessions without modifying sources", async (t) => {
  const source = fs.mkdtempSync(path.join(os.tmpdir(), "pool-migration-"));
  t.after(() => fs.rmSync(source, { recursive: true, force: true }));
  const dest = path.join(source, "new"),
    sessionFile = path.join(source, "sessions.db");
  const db = new DatabaseSync(path.join(source, "dashboard.sqlite"));
  db.exec(
    "CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT); CREATE TABLE runs(id TEXT); INSERT INTO runs VALUES('old')",
  );
  db.close();
  const sessions = new DatabaseSync(sessionFile);
  sessions.exec("CREATE TABLE sessions(email TEXT); INSERT INTO sessions VALUES('a@example.org')");
  sessions.close();
  for (const [file, data] of Object.entries({
    config: { clusters: 1, workers: {}, searchSettings: {} },
    schedule: { enabled: true, cron: "50 11 * * *", excludedAccountIndexes: [7] },
    "cluster-export": { clusterId: "legacy-01" },
  }))
    fs.writeFileSync(path.join(source, file + ".json"), JSON.stringify(data));
  const args = {
    source,
    configDir: source,
    sessionFile,
    dest,
    key: "be".repeat(32),
    env: {
      ACCOUNT_7_EMAIL: "a@example.org",
      ACCOUNT_7_PASSWORD: "mock-secret",
      ACCOUNT_2_EMAIL: "b@example.org",
    },
  };
  const report = await migrate(args);
  assert.equal(report.runs, 1);
  const next = new DatabaseSync(path.join(dest, "dashboard/dashboard.sqlite"));
  const vault = new AccountVault(next, args.key);
  assert.equal(vault.read(7).PASSWORD, "mock-secret");
  assert.deepEqual(
    JSON.parse(next.prepare("SELECT value FROM meta WHERE key='schedule'").get().value)
      .excludedAccountIndexes,
    [7],
  );
  next.close();
  const old = new DatabaseSync(path.join(source, "dashboard.sqlite"));
  assert.equal(old.prepare("SELECT count(*) n FROM meta").get().n, 0);
  old.close();
  const migrated = new DatabaseSync(path.join(dest, "workers/sessions.db"));
  assert.equal(migrated.prepare("SELECT count(*) n FROM sessions").get().n, 1);
  migrated.close();
  await assert.rejects(migrate(args), { code: "EEXIST" });
});
