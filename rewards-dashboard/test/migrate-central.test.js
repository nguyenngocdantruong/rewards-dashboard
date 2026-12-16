"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { DatabaseSync } = require("node:sqlite");
const { Store } = require("../lib/store");
const { AccountVault } = require("../lib/accountVault");
const { copySessions } = require("../lib/dockerWorker");
const { migrate } = require("../../scripts/migrate-central.cjs");
const { createManaged, vaultKey } = require("../../reward-dashboard-back/lib/managed");

test("offline import validates all nine, pins only confirmed sessions and never touches source", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "central-import-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "dashboard"));
  const store = new Store({ dbFile: path.join(dir, "dashboard", "dashboard.sqlite") });
  const key = "aa".repeat(32);
  const token = "bb".repeat(32);
  const proxy = path.join(dir, "proxies.sqlite");
  const vault = new AccountVault(store.db, key, "", path.join(__dirname, "fixtures/config.json"));
  store.db.exec("CREATE TABLE pool_jobs(id TEXT PRIMARY KEY,state TEXT)");
  for (let i = 1; i <= 9; i++)
    vault.mutate({
      action: "add",
      values: {
        EMAIL: i + "@example.org",
        PASSWORD: "test-only",
        ...(i <= 6 ? { PROXY_URL: "http://ts-proxy-manager", PROXY_PORT: "3456" } : {}),
      },
    });
  store.setSchedule({ enabled: true, cron: "50 11 * * *", excludedAccountIndexes: [4, 5, 6, 7] });
  store.close();
  const file = path.join(dir, "workers", "sessions.db");
  copySessions(path.join(dir, "empty"), file, []);
  const sessions = new DatabaseSync(file);
  sessions.exec("INSERT INTO sessions VALUES ('1@example.org','desktop','sample',null,0)");
  sessions.close();
  const inventory = new DatabaseSync(proxy);
  inventory.exec(
    "CREATE TABLE proxy_nodes(id TEXT,port INTEGER);INSERT INTO proxy_nodes VALUES('proxy',3456)",
  );
  inventory.close();
  const central = path.join(dir, "aggregator.sqlite");
  const seed = new DatabaseSync(central);
  seed.exec(
    "CREATE TABLE users(id TEXT, username TEXT,role TEXT); INSERT INTO users VALUES ('admin','root','admin')",
  );
  seed.close();
  const params = { pool: dir, central: dir, proxy, key, token };
  const dry = await migrate(params);
  assert.equal(dry.withSession, 1);
  assert.equal(dry.scheduled, 5);
  assert.equal(dry.tailscale, 6);
  assert.ok(!fs.existsSync(path.join(dir, "managed.key")));
  await migrate({ ...params, apply: true });
  assert.ok(fs.readdirSync(path.join(dir, "backups")).length);
  await assert.rejects(migrate({ ...params, apply: true }), /Already imported/);
  const db = new DatabaseSync(central);
  const control = createManaged({ db, key: vaultKey(dir) });
  const state = control.state("admin");
  assert.equal(state.accounts.length, 9);
  assert.equal(state.accounts.filter((x) => x.home).length, 1);
  assert.equal(state.schedule.time, "11:50");
  assert.equal(state.schedule.accounts.length, 5);
  assert.doesNotMatch(JSON.stringify(state), /test-only/);
  assert.ok(control.agent(token, { action: "poll", slots: 1, free: 1 }));
  db.close();
});
