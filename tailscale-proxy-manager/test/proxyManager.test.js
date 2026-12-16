"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const { ProxyManager } = require("../lib/proxyManager");

describe("ProxyManager CRUD & port allocation", () => {
  it("creates, updates, prevents duplicate ports, and deletes nodes cleanly", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "px-mgr-test-"));
    const db = new DatabaseSync(":memory:");
    try {
      const mgr = new ProxyManager(db, {
        dataDir: dir,
        proxyHost: "ts-proxy-manager",
        dryRun: true,
      });

      const n1 = await mgr.createNode({
        name: "Nhà Hà Nội",
        exitNode: "100.64.0.10",
      });
      assert.equal(n1.port, 10551);
      assert.equal(n1.proxyUrl, "http://ts-proxy-manager");

      const n2 = await mgr.createNode({
        name: "VPS Sing",
        exitNode: "100.64.0.20",
      });
      assert.equal(n2.port, 10552);

      // Duplicate port rejected with 409
      await assert.rejects(
        () => mgr.createNode({ name: "Dup", port: 10551 }),
        (err) => err.statusCode === 409,
      );

      // Live edit exit node IP
      const updated = await mgr.updateNode(n1.id, { exitNode: "100.64.0.99" });
      assert.equal(updated.exitNode, "100.64.0.99");

      // Auth key masking
      mgr.setDefaultAuthKey("tskey-auth-k1234567890-abcdef123456");
      const settings = mgr.getSettingsPublic();
      assert.equal(settings.hasDefaultAuthKey, true);
      assert.equal(settings.authKeySource, "ui");
      assert.ok(!settings.maskedAuthKey.includes("abcdef123456"));

      await mgr.deleteNode(n1.id);
      assert.equal(mgr.listNodes().length, 1);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

it("includes the host and peers, merges duplicate IPs and distinguishes unavailable scans", async () => {
  const { exitNodesFromStatus } = require("../lib/exitNodes");
  const self = { ExitNodeOption: true, Online: true, TailscaleIPs: ["::1", "100.64.0.1"] };
  const nodes = exitNodesFromStatus({
    BackendState: "Running", Self: self,
    Peer: {
      other: { ...self, Online: false, TailscaleIPs: ["100.64.0.2"] },
      duplicate: self,
      ordinary: { TailscaleIPs: ["100.64.0.3"] },
    },
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "px-mgr-test-"));
  const db = new DatabaseSync(":memory:");
  try {
    const mgr = new ProxyManager(db, { dataDir: dir, dryRun: true });
    const result = await mgr.discoverExitNodes(Promise.resolve(nodes));
    assert.deepEqual(result.nodes.map(n => n.ip), ["100.64.0.1", "100.64.0.2"]);
    assert.equal((await mgr.discoverExitNodes([])).source, "host");
    assert.equal((await mgr.discoverExitNodes(exitNodesFromStatus({ BackendState: "NeedsLogin" }))).source, null);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("rejects malformed keys without overwriting saved credentials", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "px-mgr-test-"));
  const db = new DatabaseSync(":memory:");
  try {
    const mgr = new ProxyManager(db, { dataDir: dir, dryRun: true, defaultEnvAuthKey: "tskey-auth-env" });
    mgr.setDefaultAuthKey(" tskey-auth-saved ");
    assert.throws(() => mgr.setDefaultAuthKey("wrong"), /TS_AUTHKEY/);
    assert.equal(mgr.getDefaultAuthKey(), "tskey-auth-saved");
    await assert.rejects(mgr.createNode({name: "test", authKey: "wrong"}), /TS_AUTHKEY/);
    mgr.setDefaultAuthKey("");
    assert.equal(mgr.getDefaultAuthKey(), "tskey-auth-env");
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
