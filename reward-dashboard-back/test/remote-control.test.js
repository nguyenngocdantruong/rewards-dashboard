"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");

const createClusterShares = require("../lib/cluster-shares");
const createClusterCommands = require("../lib/cluster-commands");

function createTestDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL
    ) STRICT;
    CREATE TABLE clusters (
      owner_user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      received_at TEXT NOT NULL,
      last_seen_at TEXT,
      payload TEXT NOT NULL,
      cluster_id TEXT NOT NULL,
      source_name TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'approved',
      account_count INTEGER NOT NULL DEFAULT 0,
      legacy_identity INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (owner_user_id, name)
    ) STRICT;
  `);
  db.prepare("INSERT INTO users (id, username) VALUES (?, ?)").run("owner", "admin");
  db.prepare("INSERT INTO users (id, username) VALUES (?, ?)").run("userA", "alice");
  db.prepare("INSERT INTO users (id, username) VALUES (?, ?)").run("userB", "bob");
  db.prepare(
    `INSERT INTO clusters (owner_user_id, name, received_at, last_seen_at, payload, cluster_id, status, account_count)
     VALUES (?, ?, ?, ?, ?, ?, 'approved', 2)`,
  ).run(
    "owner",
    "cluster-1",
    "2026-12-15T00:00:00.000Z",
    "2026-12-15T00:00:00.000Z",
    JSON.stringify({
      accounts: [
        { email: "a@example.com", index: 1, configured: true, lastPoints: 1000 },
        { email: "b@example.com", index: 2, configured: true, lastPoints: 2000 },
      ],
    }),
    "cl_12345678",
  );
  return db;
}

describe("cluster-shares run permissions & legacy migration", () => {
  it("migrates legacy cluster_shares table and defaults run permissions to false", () => {
    const db = createTestDb();
    // Simulate legacy schema without run_all / runnable_emails_json
    db.exec(`CREATE TABLE cluster_shares (
      id TEXT PRIMARY KEY,
      cluster_id TEXT NOT NULL,
      owner_user_id TEXT NOT NULL,
      target_user_id TEXT NOT NULL,
      share_all INTEGER NOT NULL DEFAULT 0,
      shared_emails_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(cluster_id, target_user_id)
    ) STRICT`);
    db.prepare(
      `INSERT INTO cluster_shares (id, cluster_id, owner_user_id, target_user_id, share_all, shared_emails_json, created_at, updated_at)
       VALUES ('shr_legacy', 'cl_12345678', 'owner', 'userA', 1, '[]', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    ).run();

    const shares = createClusterShares(db);
    const list = shares.listSharesForCluster("cl_12345678", "owner");
    assert.equal(list.length, 1);
    assert.equal(list[0].shareAll, true);
    assert.equal(list[0].runAll, false);
    assert.deepEqual(list[0].runnableEmails, []);

    const sharedForAlice = shares.getSharedApprovedClustersForUser("userA");
    assert.equal(sharedForAlice.length, 1);
    assert.equal(sharedForAlice[0].runAll, false);
    assert.deepEqual(sharedForAlice[0].runnableEmails, []);
    db.close();
  });

  it("enforces per-account run permission intersection with shared accounts", () => {
    const db = createTestDb();
    const shares = createClusterShares(db);
    const updated = shares.upsertShare({
      clusterId: "cl_12345678",
      ownerUserId: "owner",
      targetUserId: "userA",
      shareAll: false,
      sharedEmails: ["a@example.com"],
      runAll: true, // ignored because shareAll is false
      runnableEmails: ["a@example.com", "b@example.com"], // b is NOT shared so must be filtered out
    });
    assert.equal(updated[0].runAll, false);
    assert.deepEqual(updated[0].runnableEmails, ["a@example.com"]);
    db.close();
  });
});

describe("cluster-commands (Option A: 409 busy & privacy)", () => {
  it("rejects concurrent commands with 409 and wakes waiting pollers immediately", async () => {
    const db = createTestDb();
    const commands = createClusterCommands(db);

    const waitPromise = commands.waitForCommand("cl_12345678", "owner", { timeoutMs: 2000 });
    const first = commands.enqueueCommand({
      clusterId: "cl_12345678",
      ownerUserId: "owner",
      requestedByUserId: "userA",
      action: "start",
      payload: { accountIndex: 1 },
      targetEmails: ["a@example.com"],
    });
    assert.equal(first.ok, true);
    assert.equal(first.status, 202);

    const claimed = await waitPromise;
    assert.ok(claimed);
    assert.equal(claimed.id, first.command.id);
    assert.equal(claimed.status, "running");

    // Second concurrent command must be rejected with 409 (Option A)
    const second = commands.enqueueCommand({
      clusterId: "cl_12345678",
      ownerUserId: "owner",
      requestedByUserId: "userB",
      action: "start",
      payload: { accountIndex: 2 },
      targetEmails: ["b@example.com"],
    });
    assert.equal(second.ok, false);
    assert.equal(second.status, 409);

    // Privacy check: userB cannot see userA's targetEmails
    const viewForBob = commands.summarizeForViewer(claimed, {
      viewerUserId: "userB",
      isOwner: false,
    });
    assert.deepEqual(viewForBob, { busy: true, status: "running", otherUser: true });

    // Owner sees full details
    const viewForOwner = commands.summarizeForViewer(claimed, {
      viewerUserId: "owner",
      isOwner: true,
    });
    assert.deepEqual(viewForOwner.targetEmails, ["a@example.com"]);

    // Ack frees cluster for next command
    const acked = commands.ackCommand({
      commandId: claimed.id,
      clusterId: "cl_12345678",
      ownerUserId: "owner",
      status: "succeeded",
    });
    assert.equal(acked.status, "succeeded");

    const third = commands.enqueueCommand({
      clusterId: "cl_12345678",
      ownerUserId: "owner",
      requestedByUserId: "userB",
      action: "start",
      payload: { accountIndex: 2 },
      targetEmails: ["b@example.com"],
    });
    assert.equal(third.ok, true);
    db.close();
  });
});
