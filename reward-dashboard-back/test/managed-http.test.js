"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

test(
  "managed polling recovers after an exclusive database lock during SSO",
  { timeout: 10000 },
  async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "central-http-"));
    const app = spawn(process.execPath, [path.join(__dirname, "../server.js")], {
      env: { DATA_DIR: dir, AGGREGATOR_API_TOKEN: "test-only", PORT: "0" },
    });
    t.after(async () => {
      if (app.exitCode == null && app.signalCode == null) {
        const exit = once(app, "exit");
        app.kill();
        await exit;
      }
      fs.rmSync(dir, { force: true, recursive: true });
    });
    const [output] = await once(app.stdout, "data");
    const port = output.toString().match(/listening on :(\d+)/)[1];
    const get = () =>
      fetch(`http://127.0.0.1:${port}/api/managed`, {
        headers: { "x-authentik-username": "admin", "x-authentik-groups": "authentik Admins" },
      });
    const db = new DatabaseSync(path.join(dir, "aggregator.sqlite"));
    try {
      db.exec("BEGIN EXCLUSIVE");
      assert.equal((await get()).status, 503);
    } finally {
      db.close();
    }
    const response = await get();
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).groupDaily, []);
  },
);
