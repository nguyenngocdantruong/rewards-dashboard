"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createStream } = require("../lib/liveLogs");
const { parseLine } = require("../lib/parser");

test("forward selected parsed accounts only, suppress secrets, close once", async () => {
  const batches = [];
  const stream = createStream({ targetEmails: ["a@example.com"] }, async batch => {
    batches.push(batch);
    return { status: 200 };
  }, () => ({ password: "hiddenValue" }));
  const emit = (user, text, title = "SEARCH") => stream.entry(parseLine(
    `2026-12-14T10:00:00.000Z [10:00] [${user}] [INFO] MAIN [${title}] ${text}`
  ));
  emit("alice", "Starting account: a@example.com | geoLocale: en", "ACCOUNT-START");
  emit("alice", "Progress 3/30");
  emit("b@example.com", "Other account");
  emit("a@example.com", "OTP 123456");
  emit("alice", "Bearer abc");
  emit("alice", "Password: hello");
  emit("alice", "hiddenValue");
  emit("main", "unscoped");
  assert.equal(batches.length, 0);
  stream.start();
  await Promise.resolve();
  stream.entry({kind:"run-end"});
  await Promise.resolve();
  stream.finish();
  assert.equal(batches.length, 2);
  assert.equal(batches[0].rows.length, 2);
  assert.match(batches[0].rows[1].message, /3\/30/);
  assert.equal(batches[1].done, true);
});
