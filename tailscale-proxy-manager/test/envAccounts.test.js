"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { EnvAccountsStore } = require("../lib/envAccounts");

describe("EnvAccountsStore", () => {
  it("tracks multi-account edits (add A, add B, edit, delete) as pending until markApplied()", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "env-acc-test-"));
    const envFile = path.join(dir, ".env");
    const backupsDir = path.join(dir, "backups");
    const settings = new Map();

    try {
      fs.writeFileSync(
        envFile,
        [
          "# Core settings",
          "API_TOKEN=keep-this-token",
          "ACCOUNT_1_EMAIL=first@example.com",
          "ACCOUNT_1_PASSWORD=pass1",
          "",
        ].join("\n"),
      );

      const store = new EnvAccountsStore({
        envFilePath: envFile,
        backupsDir,
        getSetting: (k) => settings.get(k) || "",
        setSetting: (k, v) => settings.set(k, v),
      });

      assert.equal(store.getPendingStatus().hasChanges, false);
      assert.equal(store.nextFreeIndex(), 2);

      // Add Account A (slot 2)
      const resA = store.saveAccount({
        index: 2,
        email: "nickA@example.com",
        password: "pwA#123",
        totpSecret: "JBSWY3DPEHPK3PXP",
        proxyUrl: "http://ts-proxy-manager",
        proxyPort: "10551",
      });
      assert.equal(resA.pending.count, 1);
      assert.match(resA.snippet, /ACCOUNT_2_EMAIL=nickA@example\.com/);
      assert.match(resA.snippet, /ACCOUNT_2_PROXY_URL=http:\/\/ts-proxy-manager/);

      // Duplicate email on another slot must throw 409
      assert.throws(
        () =>
          store.saveAccount({
            index: 3,
            email: "NICKA@example.com",
            password: "pw",
          }),
        (err) => err.statusCode === 409,
      );

      // Add Account B (slot 3) without restarting yet
      const resB = store.saveAccount({
        index: 3,
        email: "nickB@example.com",
        password: "pwB",
        proxyUrl: "http://100.66.169.53",
        proxyPort: "8080",
      });
      assert.equal(resB.pending.count, 2);

      // Edit slot 2 leaving password blank -> preserves existing password
      store.saveAccount({
        index: 2,
        email: "nickA@example.com",
        password: "",
        proxyUrl: "http://ts-proxy-manager",
        proxyPort: "10552",
      });
      const detail2 = store.getDetailed(2);
      assert.equal(detail2.password, "pwA#123");
      assert.equal(detail2.proxyPort, "10552");

      // Core settings preserved untouched
      const raw = fs.readFileSync(envFile, "utf8");
      assert.match(raw, /API_TOKEN=keep-this-token/);

      // Global restart marks baseline applied -> pending resets to 0
      store.markApplied();
      assert.equal(store.getPendingStatus().hasChanges, false);
      assert.equal(store.getPendingStatus().count, 0);

      // Deleting slot 3 creates 1 pending change
      const del = store.deleteAccount(3);
      assert.equal(del.pending.count, 1);
      assert.equal(del.pending.changes[0].type, "deleted");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
