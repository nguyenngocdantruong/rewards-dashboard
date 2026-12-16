"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const net = require("node:net");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");

async function start(t, folder, extra, preload = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-test-"));
  const listener = net.createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  listener.close();
  const proc = spawn(process.execPath, [...preload, path.resolve(__dirname, "../..", folder, "server.js")], {
    env: {
      PATH: "",
      PORT: String(port),
      DATA_DIR: dir,
      DASHBOARD_USERNAME: "operator",
      DASHBOARD_PASSWORD: "mock-pass",
      ...extra,
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(async () => {
    if (proc.exitCode === null) {
      proc.kill("SIGKILL");
      await once(proc, "close");
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const url = "http://127.0.0.1:" + port;
  for (let i = 0; i < 80; i++) {
    try {
      if (await fetch(url + "/api/health")) return url;
    } catch {}
    await delay(50);
  }
  throw Error("Server failed to start");
}
function api(base, auth) {
  let cookie;
  return async (route, data, method = data ? "POST" : "GET", expected) => {
    const response = await fetch(base + "/api/" + route, {
      method,
      headers: {
        Origin: base,
        "Content-Type": "application/json",
        ...(typeof auth === "object" ? auth : auth ? { Authorization: auth } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: data ? JSON.stringify(data) : undefined,
    });
    if (response.headers.has("set-cookie")) cookie = response.headers.get("set-cookie").split(";")[0];
    if (route === "events") return response;
    const value = await response.json();
    assert.ok(expected ? response.status === expected : response.ok, route + " " + JSON.stringify(value));
    return value;
  };
}
async function collect(client) {
  const response = await client("events");
  const events = [],
    observed = [];
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  const done = (async () => {
    let buffer = "";
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += chunk.value;
      const frames = buffer.split("\n\n");
      buffer = frames.pop();
      for (const frame of frames) {
        if (frame.startsWith("event: account-progress")) observed.push(JSON.parse(frame.split("data: ")[1]));
        if (!frame.startsWith("event: run-logs")) continue;
        const packet = JSON.parse(frame.split("data: ")[1]);
        events.push({ ...packet, time: Date.now() });
        if (packet.status === "ended") {
          await reader.cancel();
          return;
        }
      }
    }
  })();
  return { events, done, observed };
}
test(
  "legacy cluster admin via Authentik, FIFO, history, replay and cancellation",
  { timeout: 25000 },
  async (t) => {
    const central = await start(t, "reward-dashboard-back", { AGGREGATOR_API_TOKEN: "test-token" });
    const cluster = await start(
      t,
      "rewards-dashboard",
      {
        WORKER_POOL: "1",
        POOL_SLOTS: "2",
        POOL_KEY: "ab".repeat(32),
        POOL_CONFIG_FILE: path.join(__dirname, "fixtures/config.json"),
      },
      ["--require", path.join(__dirname, "fixtures/fakeWorker.cjs")],
    );
    const local = api(cluster, "Basic " + Buffer.from("operator:mock-pass").toString("base64"));
    const alice = api(central, {
      "x-authentik-username": "operator",
      "x-authentik-groups": "authentik Admins",
    });
    const bob = api(central, { "x-authentik-username": "guest" });
    const emails = ["alice@example.org", "bob@example.org", "carol@example.org"];
    await alice("login", { username: "operator", password: "mock-pass" }, "POST", 403);
    const user = await bob("session");
    assert.equal(user.ingestToken, undefined);
    for (const EMAIL of emails)
      await local("pool/accounts", { action: "add", values: { EMAIL, PASSWORD: "hidden-value" } });
    const id = "test_pool_01";
    await local(
      "cluster-export",
      { enabled: true, endpoint: central, clusterId: id, clusterName: "Lab", apiToken: "test-token" },
      "PUT",
    );
    const prefix = "clusters/" + id + "/";
    await alice(prefix + "approve", {});
    await local("cluster-export/send", {});
    await alice(
      prefix + "shares",
      { targetUserId: user.userId, sharedEmails: [emails[1]], runnableEmails: [emails[1]] },
      "PUT",
    );
    const run = (client, i, expected) =>
      client(prefix + "commands", { mode: "single", email: emails[i], streamLogs: true }, "POST", expected);
    await run(bob, 0, 403);
    const a = await collect(alice);
    const [one, two] = await Promise.all([run(alice, 0), run(alice, 1)]);
    await run(alice, 0, 409);
    await run(alice, 2);
    let jobs;
    for (let n = 0; n < 120; n++) {
      jobs = (await local("pool")).jobs;
      if (jobs.length === 3) break;
      await delay(75);
    }
    assert.equal(jobs.filter((j) => j.phase === "running").length, 2, JSON.stringify(jobs));
    assert.equal(jobs.filter((j) => j.phase === "queued").length, 1);
    await local("pool/accounts", { action: "delete", index: 1 }, "POST", 409);
    await a.done;
    assert.ok(a.observed.every((packet) => !packet.rows && !packet.id));
    for (const [client, stream, cmd] of [[alice, a, one]]) {
      const events = stream.events.filter((e) => e.id === cmd.command.id);
      assert.equal(events.at(-1).progress.gained, 12);
      assert.ok(!JSON.stringify(stream.events).includes("hidden-value"));
      assert.ok(events.flatMap((e) => e.rows).length >= 10);
      const times = events.filter((e) => e.progress.phase === "running").map((e) => e.time);
      assert.ok(times.length >= 3);
      const maxGap = Math.max(...times.slice(1).map((v, i) => v - times[i]));
      const latency = Math.max(...events.flatMap((e) => e.rows.map((row) => e.time - row.time)));
      t.diagnostic("max heartbeat gap " + maxGap + "ms, max row delay " + latency + "ms");
      assert.ok(maxGap < 1000 && latency < 1000);
      const replay = await collect(client);
      await replay.done;
      assert.ok(replay.events.some((e) => e.id === cmd.command.id && e.rows.length));
    }
    await bob("dashboard", undefined, "GET", 403);
    for (let n = 0; n < 70 && (await local("pool")).jobs.length; n++) await delay(100);
    assert.equal((await local("runs")).runs.length, 3);
    assert.equal((await local("accounts")).accounts.filter((a) => a.lastGained === 12).length, 3);
    const stopped = await run(alice, 1);
    const other = await run(alice, 0);
    await delay(600);
    const route = "commands/" + stopped.command.id + "/cancel";
    await bob(route, {}, "POST", 403);
    await alice(route, {});
    for (let n = 0; n < 30 && (await local("pool")).jobs.length === 2; n++) await delay(100);
    assert.deepEqual(
      (await local("pool")).jobs.map((j) => j.id),
      [other.command.id],
    );
    assert.equal((await local("runs")).runs.find((j) => j.id === stopped.command.id).status, "cancelled");
    await alice(prefix + "shares/" + user.userId, null, "DELETE");
    await run(bob, 1, 403);
  },
);
test(
  "managed SSO, concurrent private streams, revoke and targeted admin force stop",
  { timeout: 20000 },
  async (t) => {
    const central = await start(t, "reward-dashboard-back", { AGGREGATOR_API_TOKEN: "mock-secret" });
    const client = (name) =>
      api(central, {
        "x-authentik-username": name,
        "x-authentik-groups": name === "root" ? "authentik Admins" : "",
      });
    const root = client("root"),
      alice = client("alice"),
      bob = client("bob");
    await api(central)("managed", null, "GET", 401);
    const node = await root("managed", { action: "cluster", name: "Lab" });
    const cluster = await start(
      t,
      "rewards-dashboard",
      {
        WORKER_POOL: "1",
        POOL_SLOTS: "2",
        POOL_KEY: "ab".repeat(32),
        POOL_CONFIG_FILE: path.join(__dirname, "fixtures/config.json"),
        CENTRAL_URL: central,
        MANAGED_TOKEN: node.token,
      },
      ["--require", path.join(__dirname, "fixtures/fakeWorker.cjs")],
    );
    await api(cluster)("pool", null, "GET", 403);
    const ids = [];
    const wait = async (fn) => {
      for (let n = 0; n < 70; n++) {
        if (await fn()) return;
        await delay(100);
      }
      throw Error("Timeout");
    };
    await wait(async () => (await root("managed")).clusters[0].online);
    for (const [name, user] of [
      ["alice", alice],
      ["bob", bob],
    ]) {
      const { policy } = await user("managed");
      assert.equal(policy.status, "pending");
      await user("managed", { action: "start", accounts: [] }, "POST", 403);
      await user("reward-plan", null, "GET", 403);
      await user("public/calculate", {}, "POST", 403);
      await root("managed", { action: "policy", id: policy.uid, status: "active", direct: [node.id] });
      const accounts = [];
      for (const suffix of ["", "2"])
        accounts.push(
          (
            await user("managed", {
              action: "account",
              email: name + suffix + "@example.org",
              password: "secret-demo",
              proxy: "direct",
            })
          ).id,
        );
      ids.push({ uid: policy.uid, accounts });
    }
    const stream = await fetch(central + "/api/managed/events", {
      headers: { "x-authentik-username": "alice" },
    });
    assert.equal(stream.status, 200);
    const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
    await reader.read();
    const began = Date.now();
    for (const [i, user] of [alice, bob].entries())
      ids[i].run = (await user("managed", { action: "start", accounts: ids[i].accounts })).id;
    const update = await reader.read();
    assert.match(update.value, /event: refresh/);
    assert.doesNotMatch(update.value, /bob@example/);
    const firstLog = (await alice("managed")).logs;
    assert.ok(firstLog.length > 0);
    t.diagnostic("Managed start to first SSE log " + (Date.now() - began) + " ms");
    await reader.cancel();
    await wait(
      async () => (await alice("managed")).logs.length > 0 && (await bob("managed")).logs.length > 0,
    );
    assert.doesNotMatch(JSON.stringify(await alice("managed")), /bob@example|secret-demo/);
    assert.doesNotMatch(JSON.stringify(await bob("managed")), /alice@example|secret-demo/);
    await alice("managed", { action: "force", id: ids[1].run }, "POST", 403);
    await alice("managed", { action: "stop", id: ids[1].run }, "POST", 403);
    const stoppedAt = Date.now();
    await root("managed", { action: "force", id: ids[0].run });
    await root("managed", { action: "policy", id: ids[1].uid, status: "suspended" });
    await wait(
      async () => (await root("managed")).runs.find((r) => r.id === ids[0].run)?.state === "cancelled",
    );
    t.diagnostic("Managed force stop confirmed after " + (Date.now() - stoppedAt) + " ms");
    await wait(async () => (await root("managed")).runs.every((r) => r.state === "cancelled"));
    const runs = (await root("managed")).runs;
    assert.deepEqual(
      runs.find((r) => r.uid === ids[0].uid).tasks.map((t) => t.state),
      ["cancelled", "cancelled"],
    );
    assert.deepEqual(
      runs.find((r) => r.uid === ids[1].uid).tasks.map((t) => t.state),
      ["completed", "cancelled"],
    );
    assert.equal((await bob("managed")).runs, undefined);
  },
);
