"use strict";

module.exports = function createLogs(broadcast, accessible, observe = () => {}) {
  const streams = new Map();
  function allowed(s) {
    const row = accessible(s);
    return (
      row &&
      [...s.targets].every(
        (email) =>
          (row.shareAll || row.sharedEmails.includes(email)) &&
          (row.runAll || row.runnableEmails.includes(email)),
      )
    );
  }
  function packet(s, rows, reset = false) {
    return {
      id: s.id,
      clusterId: s.clusterId,
      status: s.status,
      rows,
      reset,
      ...(s.pool ? { progress: s.progress, showLogs: s.showLogs, targets: [...s.targets] } : {}),
    };
  }
  function push(s, rows) {
    if (allowed(s)) broadcast([s.user], "run-logs", packet(s, rows));
    if (s.pool && s.status !== "expired") observe(s);
  }
  function open(cmd) {
    if (streams.has(cmd.id)) return;
    if (!cmd.payload.streamLogs && !cmd.payload.workerPool) return;
    for (const old of streams.values()) {
      if (
        !cmd.payload.workerPool &&
        old.clusterId === cmd.clusterId &&
        old.owner === cmd.ownerUserId &&
        old.status === "live"
      ) {
        old.status = "interrupted";
        push(old, []);
      }
    }
    const s = {
      id: cmd.id,
      user: cmd.requestedByUserId,
      owner: cmd.ownerUserId,
      clusterId: cmd.clusterId,
      pool: !!cmd.payload.workerPool,
      showLogs: !!cmd.payload.streamLogs,
      seq: 0,
      progress: { phase: "queued", completed: 0, elapsed: 0, gained: 0 },
      targets: new Set(cmd.targetEmails.map((e) => e.trim().toLowerCase())),
      rows: [],
      status: "live",
      updated: Date.now(),
    };
    if (!allowed(s)) return;
    streams.set(s.id, s);
    push(s, []);
  }
  function append(id, owner, body) {
    const s = streams.get(id);
    if (!s || s.owner !== owner || s.clusterId !== body.clusterId || !allowed(s)) return false;
    if (s.pool) {
      if (!Number.isSafeInteger(body.seq) || body.seq < 1) return false;
      if (body.seq <= s.seq) return true;
      if (s.status === "ended") return false;
      const phases =
        body.done === true
          ? ["ended", "cancelled", "failed", "interrupted"]
          : ["queued", "starting", "running", "cleanup"];
      if (!phases.includes(body.phase)) return false;
      s.status = "live";
      s.seq = body.seq;
      const states = {};
      for (const email of s.targets) {
        const state = body.states?.[email];
        if (["running", "ended", "skipped", "failed"].includes(state)) states[email] = state;
      }
      s.progress = {
        phase: body.phase,
        states,
        elapsed: Number(body.elapsed) || 0,
        completed: Number(body.completed) || 0,
        gained: Number(body.gained) || 0,
      };
    } else if (s.status !== "live") return false;
    const rows = [];
    for (const row of s.showLogs ? body.rows.slice(0, 80) : []) {
      if (!s.targets.has(row?.email) || typeof row.message !== "string") continue;
      rows.push({
        email: row.email,
        time: Number.isFinite(row.time) ? row.time : Date.now(),
        level: ["warn", "error", "debug", "success"].includes(row.level) ? row.level : "info",
        message: row.message.slice(0, 500),
      });
    }
    s.updated = Date.now();
    s.rows.push(...rows);
    if (s.rows.length > 1000) s.rows.splice(0, s.rows.length - 1000);
    if (body.done === true) s.status = "ended";
    if (s.pool || rows.length || body.done) push(s, rows);
    return true;
  }
  function interrupt(id) {
    const s = streams.get(id);
    if (s?.status === "live") {
      s.status = "interrupted";
      push(s, []);
    }
  }
  function prune(now = Date.now()) {
    for (const s of streams.values()) {
      if (now - s.updated > 900000) {
        s.status = "expired";
        push(s, []);
        streams.delete(s.id);
      } else if (now - s.updated > 120000) interrupt(s.id);
    }
  }
  function replay(user, res) {
    const latest = new Map();
    for (const s of streams.values()) {
      if (s.user !== user && s.pool && s.status === "live") observe(s, user, res);
      if (s.user === user) latest.set(s.pool ? s.id : s.clusterId, s);
    }
    for (const s of latest.values()) {
      if (allowed(s)) {
        res.write(`event: run-logs\ndata: ${JSON.stringify(packet(s, s.rows, true))}\n\n`);
      }
    }
  }
  function busy(clusterId, owner, emails) {
    const targets = new Set(emails.map((e) => e.toLowerCase()));
    return [...streams.values()].some(
      (s) =>
        s.pool &&
        s.owner === owner &&
        s.clusterId === clusterId &&
        s.status === "live" &&
        [...s.targets].some((e) => targets.has(e)),
    );
  }
  function cancel(id, user) {
    const s = streams.get(id);
    if (!s?.pool || s.user !== user || !allowed(s) || s.status !== "live") return false;
    s.cancel = true;
    return true;
  }
  return {
    open,
    append,
    interrupt,
    replay,
    prune,
    busy,
    cancel,
    cancelling: (id) => !!streams.get(id)?.cancel,
    has: (id) => streams.has(id),
  };
};
