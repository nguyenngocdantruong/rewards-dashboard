"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { createManaged } = require("../lib/managed");
function setup(t, send) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,username TEXT);
 INSERT INTO users VALUES('a','Alice'),('b','Bob'),('admin','root')`);
  let ms = Date.parse("2026-12-15T11:45:00+07:00");
  const options = { db, send, key: Buffer.alloc(32, 1), now: () => ms };
  const m = createManaged(options);
  const root = (b) => m.action("admin", b),
    user = (b) => m.action("a", b);
  const c = root({ action: "cluster", name: "server", priority: true });
  const agent = (action, data = {}) => m.agent(c.token, { action, ...data });
  const poll = (extra = {}) =>
    agent("poll", { slots: 2, free: 2, proxies: [{ name: "Home", id: "p1", online: true }], ...extra });
  const grant = (extra = {}) =>
    root({ action: "policy", status: "active", id: "a", direct: [c.id], ...extra });
  poll();
  grant();
  const add = (name, proxy = "direct") =>
    user({ action: "account", email: name + "@example.org", password: "not-exposed", proxy }).id;
  const finish = (outcome = "completed", result = {}) => {
    const { job } = poll();
    assert.ok(job);
    agent("claim", { id: job.id });
    ms += 500;
    agent("report", {
      id: job.id,
      seq: 1,
      rows: [],
      done: true,
      phase: "ended",
      session: true,
      gained: 0,
      balance: 100,
      outcome,
      ...result,
    });
    return job;
  };
  return {
    db,
    m,
    c,
    root,
    user,
    agent,
    poll,
    grant,
    add,
    finish,
    advance: (n) => (ms += n),
    restart: () => createManaged(options),
  };
}
test("one manual Run counts once for 10 accounts, persists across restart, resets at midnight ICT", (t) => {
  const { m, user, add, finish, restart, advance, poll } = setup(t);
  const accounts = Array.from({ length: 10 }, (_, i) => add(i));
  const run = () => user({ action: "start", accounts });
  run();
  assert.throws(run, { statusCode: 409 });
  for (let i = 0; i < 10; i++) finish();
  assert.equal(m.state("a").manual, 1);
  for (let i = 1; i < 4; i++) user({ action: "stop", id: run().id });
  assert.throws(run, { statusCode: 429 });
  assert.equal(restart().state("a").manual, 4);
  advance(12.25 * 3600000);
  poll();
  assert.equal(m.state("a").manual, 0);
  run();
});
test("one daily schedule skips two completed zero-point accounts but retries partial/failed, dedupes restart", (t) => {
  const { m, user, add, finish, advance, restart } = setup(t);
  const accounts = Array.from({ length: 10 }, (_, i) => add(i));
  user({ action: "schedule", enabled: true, time: "11:50", accounts });
  user({ action: "start", accounts: accounts.slice(0, 4) });
  finish();
  finish();
  finish("partial");
  finish("failed", { phase: "failed" });
  advance(300000);
  m.tick();
  m.tick();
  restart().tick();
  const s = m.state("a");
  assert.equal(s.manual, 1);
  assert.equal(s.runs.length, 2);
  assert.deepEqual(
    s.runs[0].tasks.map((t) => t.state),
    ["skipped", "skipped", ...Array(8).fill("waiting")],
  );
  for (let n = 0; n < 8; n++) finish();
  assert.equal(m.state("a").runs[0].state, "completed");
  assert.doesNotMatch(JSON.stringify(m.state("admin")), /not-exposed/);
});
test("enforces VIP and direct rights, shared Tailscale permits concurrent workers and revocation drains", (t) => {
  const { m, c, grant, root, user, add, poll, agent } = setup(t);
  const proxy = "ts:" + c.id + ":p1";
  root({ action: "cluster", id: c.id, vip: true, name: "VIP" });
  grant({ direct: [], grants: [proxy] });
  assert.throws(() => add("a", proxy), { statusCode: 403 });
  grant({ vip: [c.id], direct: [], grants: [proxy] });
  assert.throws(() => add("a"), { statusCode: 403 });
  const accounts = [add("one", proxy), add("two", proxy)];
  root({ action: "policy", id: "b", status: "active", vip: [c.id], grants: [proxy] });
  const b = m.action("b", { action: "account", email: "b@example.org", password: "hidden", proxy });
  user({ action: "start", accounts });
  m.action("b", { action: "start", accounts: [b.id] });
  const a1 = poll().job;
  assert.equal(agent("claim", { id: a1.id }).proxy, proxy);
  const b1 = poll().job;
  assert.equal(agent("claim", { id: b1.id }).proxy, proxy);
  grant({ vip: [c.id], direct: [], grants: [] });
  assert.equal(m.state("a").runs[0].state, "draining");
  assert.equal(m.state("b").runs[0].state, "running");
  assert.equal(
    agent("report", { seq: 1, id: a1.id, done: true, phase: "ended", outcome: "completed" }).cancel,
    false,
  );
  assert.deepEqual(
    m.state("a").runs[0].tasks.map((t) => t.state),
    ["completed", "cancelled"],
  );
});
test("pinned sessions never switch silently and offline first-run requests do not consume quota", (t) => {
  const { m, user, add, root, advance, finish } = setup(t);
  const a = add("a");
  const start = (b) => user({ action: "start", accounts: [a], ...b });
  start();
  finish();
  advance(8000);
  const other = root({ action: "cluster", name: "Other" });
  const poll = () => m.agent(other.token, { action: "poll", slots: 1, free: 1 });
  const old = m.state("a").accounts[0].home;
  root({ action: "policy", id: "a", status: "active", direct: [old, other.id] });
  poll();
  assert.throws(() => start({ cluster: other.id }), { statusCode: 409 });
  user({ action: "stop", id: start().id });
  assert.equal(poll().job, null);
  start({ cluster: other.id, confirmMove: true });
  assert.ok(poll().job);
  assert.equal(m.state("a").manual, 3);
});
test("maintenance, per-user proxy and protected history, idempotent log frames, invalid token", (t) => {
  const { m, user, add, root, poll, agent } = setup(t);
  assert.throws(() => user({ action: "proxy", name: "no", host: "127.0.0.1", port: 80 }));
  const { id } = user({
    action: "proxy",
    name: "HTTP",
    host: "1.2.3.4",
    port: 80,
    username: "user",
    password: "secret-123",
  });
  const a = add("a", id);
  root({ action: "maintenance", enabled: true });
  assert.throws(() => user({ action: "start", accounts: [a] }));
  root({ action: "maintenance", enabled: false });
  user({ action: "start", accounts: [a] });
  const job = poll().job;
  assert.equal(agent("claim", { id: job.id }).account.PROXY_PASSWORD, "secret-123");
  for (let i = 0; i < 2; i++) agent("report", { id: job.id, seq: 5, rows: [{ message: "progress" }] });
  assert.equal(m.state("a").logs.length, 1);
  assert.doesNotMatch(JSON.stringify(m.state("a")), /secret-123/);
  assert.throws(() => m.agent("invalid", { action: "claim", id: job.id }), { statusCode: 401 });
});

test("admin pause drains the current nick, resume dispatches the next, force stop cancels reserved work", (t) => {
  const { root, user, add, agent, poll, m } = setup(t);
  const { id } = user({ action: "start", accounts: [add("a"), add("b")] });
  const task = poll().job;
  agent("claim", { id: task.id });
  root({ action: "pause", id });
  agent("report", { id: task.id, seq: 1, done: true, phase: "ended", outcome: "completed", session: false });
  assert.equal(poll().job, null);
  assert.equal(m.state("a").accounts[0].home, null);
  root({ action: "resume", id });
  const next = poll().job;
  root({ action: "force", id });
  assert.throws(() => agent("claim", { id: next.id }));
  assert.equal(m.state("a").runs[0].state, "cancelled");
  assert.equal(m.state("admin").audit[0].action, "force");
});
test("server-side manual runs require migrated admin ownership and count for auto scheduling", (t) => {
  const { root, agent, poll, finish, m, db, c } = setup(t);
  const emails = ["a@example.org", "b@example.org"];
  const accounts = emails.map(
    (email) => root({ action: "account", email, password: "fake", proxy: "direct" }).id,
  );
  assert.throws(() => agent("local", { emails }));
  db.prepare("UPDATE mc_accounts SET legacy=1,home=?").run(c.id);
  agent("local", { emails: [emails[0]] });
  finish();
  root({ action: "schedule", enabled: true, time: "11:00", accounts });
  m.tick();
  assert.equal(poll().job.email, emails[1]);
});
test("unknown Authentik subject cannot inherit a prior username's approval", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const users = require("../lib/users-store")(db, { adminUsername: "root", adminPassword: "test-only" });
  const provision = (username, subject) => users.findOrProvisionSsoUser({ username, subject });
  const original = provision("test", "subject-a");
  assert.equal(provision("test", "subject-b"), null);
  assert.equal(provision("test", ""), null);
  assert.equal(provision("renamed", "subject-a").id, original.id);
});
test("each account completion notifies only its owner's chat once, with no secret in API responses", async (t) => {
  const calls = [];
  const { m, user, add, finish, agent } = setup(t, async (url, init) => {
    calls.push(JSON.parse(init.body));
    return { ok: true };
  });
  const token = "123456:abcdefghijklmnopqrstuvwxyz";
  user({ action: "telegram", enabled: true, token, chat: "1234" });
  user({ action: "start", accounts: [add("one"), add("two")] });
  const job = finish();
  agent("report", { id: job.id, seq: 1, done: true, outcome: "completed", phase: "ended" });
  finish();
  assert.deepEqual(
    calls.map((c) => c.chat_id),
    ["1234", "1234"],
  );
  assert.ok(!JSON.stringify(m.state("admin")).includes(token));
  assert.ok(!JSON.stringify(m.state("a")).includes(token));
  assert.doesNotMatch(JSON.stringify(calls), /not-exposed|one@example/);
});

test("batch group and proxy changes preserve untouched fields, permission and queue checks are atomic", (t) => {
  const { m, db, add, user, root, grant, poll, agent } = setup(t);
  const accounts = [add("mai"), add("linh")];
  const original = db.prepare("SELECT secret FROM mc_accounts WHERE id=?").get(accounts[0]).secret;
  const proxy = user({ action: "proxy", name: "Office", host: "1.2.3.4", port: 8080 }).id;
  const bulk = (change) => user({ action: "bulk", accounts, ...change });
  assert.throws(() => bulk({}));
  assert.deepEqual(bulk({ group: "Hà Nội" }), { updated: 2 });
  assert.deepEqual(db.prepare("SELECT secret FROM mc_accounts WHERE id=?").get(accounts[0]).secret, original);
  const other = root({ action: "account", email: "admin@example.org", password: "private", proxy: "direct" });
  assert.throws(() => bulk({ accounts: [...accounts, other.id], group: "Other", proxy }), {
    statusCode: 403,
  });
  assert.ok(m.state("a").accounts.every((x) => x.proxy === "direct" && x.grp === "Hà Nội"));
  bulk({ proxy });
  assert.ok(m.state("a").accounts.every((x) => x.proxy === proxy && x.grp === "Hà Nội"));
  grant({ direct: [] });
  assert.throws(() => bulk({ proxy: "direct", group: "X" }), { statusCode: 403 });
  user({ action: "start", accounts: [accounts[1]] });
  assert.throws(() => bulk({ group: "Y" }), { statusCode: 409 });
  assert.ok(m.state("a").accounts.every((x) => x.grp === "Hà Nội"));
  bulk({ accounts: [accounts[0]], group: "" });
  assert.equal(m.state("a").accounts.find((x) => x.id === accounts[0]).grp, "");
  const { job } = poll();
  const assigned = agent("claim", { id: job.id });
  assert.equal(assigned.account.PASSWORD, "not-exposed");
  assert.equal(assigned.account.PROXY_PORT, "8080");
});

test("chart data uses exactly 30 ICT dates, current groups and the viewer's accounts", (t) => {
  const { m, db, user, root, add } = setup(t);
  const x = add("one"),
    y = add("two");
  const other = root({
    action: "account",
    email: "other@example.org",
    password: "private",
    proxy: "direct",
  }).id;
  user({ action: "bulk", accounts: [x], group: "One" });
  const insert = db.prepare("INSERT INTO mc_points VALUES(?,?,?,?)");
  const start = Date.parse("2026-11-16T00:00:00+07:00");
  insert.run(x, start - 1, 1, 999);
  insert.run(x, start, 10, 5);
  const today = Date.parse("2026-12-15T00:00:00+07:00");
  insert.run(x, today, 18, 8);
  insert.run(y, today, 20, 12);
  insert.run(other, today, 100, 100);
  const view = m.state("a");
  assert.deepEqual(view.daily, [
    { day: "2026-12-15", gained: 20 },
    { day: "2026-11-16", gained: 5 },
  ]);
  assert.equal(view.groupDaily.find((g) => g.day === view.day && g.grp === "One").gained, 8);
  assert.equal(m.state("admin").daily[0].gained, 120);
  assert.deepEqual(view.accounts.find((a) => a.id === x).history, { "2026-11-16": 5, "2026-12-15": 8 });
  assert.deepEqual(view.accounts.find((a) => a.id === y).history, { "2026-12-15": 12 });
  assert.ok(!view.accounts.some((a) => a.id === other));
  assert.deepEqual(m.state("admin").accounts.find((a) => a.id === other).history, { "2026-12-15": 100 });
});

test("delay between accounts is sampled from the frozen profile, old and equal delays remain exact", (t) => {
  const { user, db, add, finish, poll, advance } = setup(t);
  const base = { action: "profile", name: "Morning", min: 20, max: 45, daily: true };
  assert.throws(() => user({ ...base, delayMin: 5, delayMax: 2 }));
  assert.throws(() => user({ ...base, delayMin: 0, delayMax: 3601 }));
  assert.throws(() => user({ ...base, delayMin: 5 }));
  const accounts = [add("a1"), add("b1")];
  for (const [limits, lo, hi] of [
    [{ delayMin: 3, delayMax: 7 }, 3, 7],
    [{ delayMin: 4, delayMax: 4 }, 4, 4],
    [{ delay: 60 }, 60, 60],
  ]) {
    const { id } = user({ ...base, ...limits });
    if (limits.delay)
      db.prepare("UPDATE mc_profiles SET config=? WHERE id=?").run(
        JSON.stringify({ ...base, ...limits }),
        id,
      );
    const run = user({ action: "start", accounts, profile: id });
    user({ ...base, id, delayMin: 0, delayMax: 0 });
    finish("completed", { delay: 180 });
    const wait = db
      .prepare("SELECT ready-(SELECT min(ended) FROM mc_tasks WHERE run=?) ms FROM mc_runs WHERE id=?")
      .get(run.id, run.id).ms;
    assert.ok(wait >= lo * 1000 && wait <= hi * 1000);
    advance(wait - 1);
    assert.equal(poll().job, null);
    advance(1);
    finish();
  }
});
