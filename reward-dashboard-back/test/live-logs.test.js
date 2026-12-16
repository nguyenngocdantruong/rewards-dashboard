"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const createLogs = require("../lib/live-logs");

test("opt in, verify sender and viewer permissions, bound replay and expire", () => {
  const email = "a@example.org";
  const sent = [];
  const access = { id:"cl", ownerUserId:"owner", shared:true, sharedEmails:[email], runnableEmails:[email] };
  const logs = createLogs((users, name, data) => {
    assert.deepEqual(users, ["viewer"]);
    sent.push(data);
  }, () => access);
  const cmd = { id:"run", clusterId:"cl", ownerUserId:"owner", requestedByUserId:"viewer", targetEmails:[email], payload:{} };
  logs.open(cmd);
  assert.equal(sent.length, 0);
  logs.open({...cmd, payload:{streamLogs:true}});
  const batch = {clusterId:"cl", rows:[{email, message:"ok"}, {email:"other", message:"hidden"}]};
  assert.equal(logs.append("run", "other", batch), false);
  assert.equal(logs.append("run", "owner", batch), true);
  assert.equal(sent.at(-1).rows.length, 1);
  const replay = user => {
    const packets = [];
    logs.replay(user, {write: raw => packets.push(JSON.parse(raw.split("data: ")[1]))});
    return packets;
  };
  assert.deepEqual(replay("owner"), []);
  access.runnableEmails = [];
  assert.deepEqual(replay("viewer"), []);
  assert.equal(logs.append("run", "owner", batch), false);
  access.runnableEmails = [email];
  for (let i = 0; i < 14; i++) logs.append("run","owner",{clusterId:"cl",rows:Array(80).fill(batch.rows[0])});
  logs.append("run","owner",{clusterId:"cl",rows:[],done:true});
  assert.equal(replay("viewer")[0].rows.length, 1000);
  assert.equal(replay("viewer")[0].status, "ended");
  assert.equal(logs.append("run","owner",batch), false);
  logs.prune(Date.now()+901000);
  assert.deepEqual(replay("viewer"), []);
});
