"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { setImmediate: next } = require("node:timers/promises");
const { Store } = require("../lib/store");
const { AccountVault } = require("../lib/accountVault");
const { workerSpec, copySessions } = require("../lib/dockerWorker");
const { WorkerPool } = require("../lib/workerPool");
const { poolApi } = require("../lib/poolApi");

function setup(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pool-unit-"));
  const store = new Store({ dbFile: ":memory:" });
  const db = store.db;
  t.after(() => {
    store.close();
    fs.rmSync(temp, { recursive: true, force: true });
  });
  const env = path.join(temp, "accounts.env");
  fs.writeFileSync(
    env,
    "ACCOUNT_4_EMAIL=A@example.org\nACCOUNT_4_PASSWORD=sample-secret\nACCOUNT_4_TOTP_SECRET=JBSWY3DPEHPK3PXP\nACCOUNT_4_PROXY_URL=proxy.example.org\nACCOUNT_4_PROXY_PORT=8080\nACCOUNT_4_PROXY_USERNAME=testuser\nACCOUNT_4_PROXY_PASSWORD=proxy-private\nACCOUNT_7_EMAIL=b@example.org\nUNRELATED=not-for-workers\n",
  );
  const key = "dc".repeat(32);
  const config = path.join(__dirname, "fixtures/config.json");
  const vault = new AccountVault(db, key, env, config);
  assert.equal(vault.mutate({ action: "import" }).imported, 2);
  return { vault, db, key, env, config, temp };
}
test("AES-GCM vault, idempotent import, stable IDs, proxy, edits and worker isolation", async (t) => {
  const { vault, db, key, env, config, temp } = setup(t);
  assert.equal(vault.mutate({ action: "import" }).imported, 0);
  assert.throws(() => new AccountVault(db, "21".repeat(32), env, config));
  const publicRows = JSON.stringify(vault.publicList());
  for (const secret of ["sample-secret", "JBSWY3DPEHPK3PXP", "proxy-private"]) {
    assert.ok(!publicRows.includes(secret));
    for (const row of db.prepare("SELECT data FROM pool_vault").all())
      assert.ok(!Buffer.from(row.data).includes(secret));
  }
  assert.throws(() => vault.mutate({ action: "add", values: { EMAIL: "a@example.org" } }));
  vault.mutate({ action: "edit", index: 1, values: { GEO_LOCALE: "vn" } }, () => false);
  assert.equal(new AccountVault(db, key, env, config).read(1).PASSWORD, "sample-secret");
  const { args, input } = workerSpec({ id: "test-worker" }, [vault.read(1)], vault.read(0), temp);
  assert.ok(args.includes("--rm") && !args.join(" ").includes("sample-secret"));
  assert.equal(JSON.parse(input).env.ACCOUNT_1_PROXY_PASSWORD, "proxy-private");
  assert.ok(!input.includes("b@example.org") && !input.includes("UNRELATED"));
  await poolApi({ vault }, "/api/config", "PATCH", null, async () => ({ workers: { doDailySet: true } }));
  assert.equal(vault.read(0).workers.doDailySet, true);
  const { backup } = vault.mutate({ action: "backup" });
  assert.throws(() => vault.mutate({ action: "restore", values: backup.slice(0, -8) }));
  vault.mutate({ action: "delete", index: 1 }, () => false);
  vault.mutate({ action: "add", values: { EMAIL: "c@example.org" } });
  assert.deepEqual(
    vault.list().map((a) => a.index),
    [2, 3],
  );
  assert.equal(vault.mutate({ action: "restore", values: backup }).imported, 1);
  assert.equal(vault.read(4).PASSWORD, "sample-secret");
});

test("two concurrent workers see only assigned sessions and merge independently", (t) => {
  const { temp } = setup(t);
  const [master, a, b] = ["master", "a", "b"].map((name) => path.join(temp, name + ".db"));
  copySessions(path.join(temp, "empty"), master, []);
  const db = new DatabaseSync(master);
  for (const email of ["a", "b"]) {
    db.prepare("INSERT INTO sessions VALUES(?, 'mobile', 'old', null, 1)").run(email);
    db.prepare("INSERT INTO account_metadata VALUES(?, 'eu', 1)").run(email);
  }
  db.close();
  for (const [file, user] of [
    [a, "a"],
    [b, "b"],
  ]) {
    copySessions(master, file, [user]);
    const tmp = new DatabaseSync(file);
    assert.deepEqual(
      tmp
        .prepare("SELECT email FROM sessions")
        .all()
        .map((r) => r.email),
      [user],
    );
    assert.equal(tmp.prepare("SELECT count(*) n FROM account_metadata").get().n, 1);
    tmp.prepare("UPDATE sessions SET storage_state=?").run(user + "-new");
    tmp.close();
  }
  copySessions(b, master, ["b"]);
  copySessions(a, master, ["a"]);
  const output = new DatabaseSync(master);
  assert.deepEqual(
    output
      .prepare("SELECT storage_state FROM sessions ORDER BY email")
      .all()
      .map((r) => r.storage_state),
    ["a-new", "b-new"],
  );
  output.close();
});

test("restart interrupts old worker, retries cleanup before releasing locks and resumes FIFO", async (t) => {
  const { vault, db } = setup(t);
  const calls = [];
  let fail = true;
  const runner = {
    run: async (job) => {
      calls.push(job.id);
      return new Promise(() => {});
    },
    cleanup: async () => {
      if (fail) throw Error("unavailable");
    },
  };
  const options = { vault, db, runner, slots: 1, change() {}, ingest() {} };
  const previous = new WorkerPool(options);
  previous.init();
  const a = previous.local({ accountIndex: 1 }),
    b = previous.local({ accountIndex: 2 });
  previous.close();
  const pool = new WorkerPool(options);
  t.after(() => pool.close());
  pool.init();
  await next();
  assert.deepEqual(calls, [a.id]);
  assert.throws(() => pool.local({ accountIndex: 1 }));
  fail = false;
  pool.jobs.get(a.id).retry = 0;
  pool.tick();
  await next();
  assert.deepEqual(calls, [a.id, b.id]);
  assert.equal(pool.locked.size, 1);
  assert.equal(db.prepare("SELECT status FROM runs").get().status, "interrupted");
});

test("failed transport retries the batch, a different account cannot be edited into it", async (t) => {
  const { vault, db } = setup(t);
  const packets = [];
  const runner = {
    async run(job, accounts, config, line) {
      line("[09:00] [A] [INFO] MAIN [ACCOUNT-START] Starting account: A@example.org | geoLocale: auto");
      line("[09:00] [A] [INFO] MAIN [SEARCH] query in progress");
      line("[09:00] [A] [INFO] MAIN [LOGIN] OTP 123456");
      return new Promise(() => {});
    },
  };
  const pool = new WorkerPool({
    vault,
    db,
    runner,
    slots: 1,
    change() {},
    ingest() {},
    async publish(job, packet) {
      packets.push(packet);
      if (packets.length === 1) throw Error("offline");
    },
  });
  t.after(() => pool.close());
  const { id } = pool.enqueue({ remote: {}, emails: ["a@example.org"], streamLogs: true });
  const job = pool.jobs.get(id);
  await pool.report(job);
  await pool.report(job);
  assert.deepEqual(packets[0], packets[1]);
  assert.equal(packets[1].rows.length, 2);
  assert.equal(job.rows.length, 0);
  assert.throws(() =>
    vault.mutate({ action: "edit", index: 1, values: { EMAIL: "other@example.org" } }, () => false),
  );
});

test("Unix broker sends stdin-only worker data, streams lines, validates paths and supports stop", async (t) => {
  const { createBroker, SocketRunner } = require("../lib/runnerSocket");
  const { once } = require("node:events");
  const { temp, vault } = setup(t);
  const sock = path.join(temp, "mock.sock");
  let cleaned = false,
    aborted = false;
  const broker = createBroker(
    {
      async run(job, accounts, cfg, emit, signal) {
        assert.equal(accounts[0].PASSWORD, "sample-secret");
        emit("first line");
        if (job.id === "cancelled-job") {
          await once(signal, "abort");
          aborted = true;
        }
        return true;
      },
      async cleanup() {
        cleaned = true;
      },
    },
    1,
  );
  broker.listen(sock);
  await once(broker, "listening");
  t.after(() => broker.close());
  const runner = new SocketRunner(sock);
  const job = { id: "valid-test", emails: ["a@example.org"] };
  const lines = [];
  assert.ok(await runner.run(job, [vault.read(1)], {}, (l) => lines.push(l)));
  assert.deepEqual(lines, ["first line"]);
  await assert.rejects(runner.cleanup({ ...job, id: "../unsafe/path" }));
  assert.equal(cleaned, false);
  await runner.cleanup(job);
  assert.ok(cleaned);
  const controller = new AbortController();
  await assert.rejects(
    runner.run(
      { ...job, id: "cancelled-job" },
      [vault.read(1)],
      {},
      () => controller.abort(),
      controller.signal,
    ),
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(aborted);
});

test("worker bootstrap runs a stub script with its selected account and isolated config", (t) => {
  const { temp, vault } = setup(t);
  const { args, input } = workerSpec({ id: "job-stub" }, [vault.read(2)], { sessionPath: "unsafe" }, temp);
  fs.mkdirSync(path.join(temp, "dist"));
  fs.writeFileSync(
    path.join(temp, "dist/index.js"),
    `
    const assert = require("node:assert/strict");
    assert.equal(process.env.ACCOUNT_1_EMAIL,"b@example.org");
    assert.equal(process.env.ACCOUNT_2_EMAIL,undefined);
    assert.equal(require("../config.json").sessionPath,"sessions");
    process.stdout.write("stub-ok");
  `,
  );
  const proc = require("node:child_process").spawnSync(process.execPath, ["-e", args.at(-1)], {
    cwd: temp,
    env: {},
    input,
    encoding: "utf8",
    timeout: 3000,
  });
  assert.equal(proc.status, 0, proc.stderr);
  assert.equal(proc.stdout, "stub-ok");
});

test("managed worker disables cluster webhooks without losing required v4.3.2 fields", async () => {
  const { agent } = require("../lib/managedAgent");
  const endpoint = "http://reward-dashboard-back:8084";
  const webhook = {
    telegram: { enabled: true, botToken: "private-token", chatId: "private-chat" },
    ntfy: { enabled: true, url: "private-url", token: "private-ntfy" },
    discord: { enabled: true, url: "private-discord" },
  };
  const cluster = agent({
    pool: { vault: { read: () => ({ webhook: structuredClone(webhook) }) } },
    endpoint,
    token: "ab".repeat(32),
    request: async () =>
      Response.json({ account: { EMAIL: "demo@example.org" }, proxy: "direct", profile: {} }),
  });
  const { config } = await cluster.authorize({ remote: { endpoint }, emails: ["demo@example.org"] });
  assert.deepEqual(config.webhook, {
    webhookLogFilter: {
      enabled: false,
      mode: "whitelist",
      levels: ["warn", "error"],
      keywords: [],
      regexPatterns: [],
    },
    discord: { enabled: false, url: "" },
    ntfy: { enabled: false, url: "" },
    telegram: { enabled: false, botToken: "", chatId: "" },
  });
  assert.ok(!JSON.stringify(config).includes("private-"));
});

test("early config failures produce one safe managed log even without an account event", () => {
  const job = { remote: { managed: true }, streamLogs: true, rows: [] };
  WorkerPool.prototype.line(job, "[Config] still invalid after applying defaults: private-value");
  WorkerPool.prototype.line(job, "Error: Config validation failed");
  assert.equal(job.rows.length, 1);
  assert.equal(job.rows[0].level, "error");
  assert.match(job.rows[0].message, /cấu hình không hợp lệ/);
  assert.ok(!JSON.stringify(job.rows).includes("private-value"));
});
