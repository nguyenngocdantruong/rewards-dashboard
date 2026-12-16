"use strict";
const crypto = require("node:crypto");
const { parseLine } = require("./parser");
const { logRow } = require("./liveLogs");
const { check } = require("./accountVault");
const terminal = new Set(["ended", "failed", "cancelled", "interrupted"]);

class WorkerPool {
  constructor({ db, vault, runner, slots, publish, authorize, change, ingest }) {
    check(Number.isInteger(slots) && slots >= 1 && slots <= 32, "Invalid POOL_SLOTS");
    Object.assign(this, { db, vault, runner, slots, publish, authorize, change, ingest });
    this.jobs = new Map();
    this.locked = new Set();
    this.lastTs = 0;
    db.exec("CREATE TABLE IF NOT EXISTS pool_jobs(id TEXT PRIMARY KEY, state TEXT NOT NULL)");
    this.write = db.prepare("INSERT OR REPLACE INTO pool_jobs VALUES(?,?)");
  }
  init() {
    for (const row of this.db.prepare("SELECT state FROM pool_jobs ORDER BY rowid").all()) {
      const job = this.attach(JSON.parse(row.state));
      if (job.phase !== "queued" && !terminal.has(job.phase)) {
        // Never retry a run that might already have earned points.
        job.result = "interrupted";
        this.cleanup(job);
      }
    }
    this.timer = setInterval(() => this.tick(), 250);
    this.timer.unref();
    this.drain();
  }
  attach(state) {
    const job = {
      ...state,
      rows: [],
      aliases: new Map(),
      abort: new AbortController(),
      next: 0,
      states: state.states || {},
      targets: new Set(state.emails),
      seq: Math.max(state.seq, Date.now() * 1000),
    };
    this.jobs.set(job.id, job);
    if (!terminal.has(job.phase)) for (const email of job.emails) this.locked.add(email);
    return job;
  }
  persist(job) {
    const { id, phase, emails, created, started, remote, streamLogs, completed, gained, result, seq } = job;
    this.write.run(
      id,
      JSON.stringify({
        id,
        phase,
        emails,
        created,
        started,
        remote,
        streamLogs,
        completed,
        gained,
        result,
        seq,
        states: job.states,
        outcome: job.outcome,
        balance: job.balance,
        session: job.session,
      }),
    );
    job.next = 0;
  }
  enqueue({ id = crypto.randomUUID(), emails, remote = null, streamLogs = false }) {
    check(/^[a-zA-Z0-9_-]{8,80}$/.test(id) && !this.jobs.has(id), "Invalid or duplicate job", 409);
    const selected = [...new Set(emails.map((e) => e.trim().toLowerCase()))];
    const known = remote?.managed
      ? new Set(selected)
      : new Set(this.vault.list().map((a) => a.EMAIL.toLowerCase()));
    check(selected.length && selected.every((e) => known.has(e)), "Unknown or empty selection");
    check(!selected.some((e) => this.locked.has(e)), "Account queued or running", 409);
    const job = this.attach({
      id,
      emails: selected,
      remote,
      streamLogs,
      created: Date.now(),
      phase: "queued",
      completed: [],
      gained: 0,
      seq: 0,
    });
    this.persist(job);
    this.drain();
    this.change();
    return { id, phase: job.phase };
  }
  local(body) {
    const accounts = this.vault
      .list()
      .filter((a) =>
        Array.isArray(body.selectedIndexes)
          ? body.selectedIndexes.includes(a.index)
          : body.accountIndex != null
            ? a.index === body.accountIndex
            : !body.excludedAccountIndexes?.includes(a.index),
      );
    return this.enqueue({ emails: accounts.map((a) => a.EMAIL) });
  }
  active() {
    return [...this.jobs.values()].filter((j) => !terminal.has(j.phase));
  }
  view() {
    return this.active().map(({ id, phase, emails, started, created, completed, gained }) => ({
      id,
      phase,
      emails,
      started,
      created,
      completed: completed.length,
      gained,
    }));
  }
  drain() {
    if (this.stopped) return;
    const active = this.active();
    let free = this.slots - active.filter((j) => j.phase !== "queued").length;
    for (const job of active) {
      if (free <= 0) break;
      if (job.phase !== "queued") continue;
      free--;
      void this.execute(job);
    }
  }
  async execute(job) {
    job.phase = "starting";
    job.started = Date.now();
    this.persist(job);
    try {
      const assignment = job.remote && this.authorize ? await this.authorize(job) : null;
      if (job.remote?.managed) check(assignment?.accounts, "Managed assignment missing");
      check(!job.abort.signal.aborted && !this.stopped, "Job stopped");
      const accounts =
        assignment?.accounts || this.vault.list().filter((a) => job.targets.has(a.EMAIL.toLowerCase()));
      check(accounts.length === job.emails.length, "Roster changed");
      const secrets = accounts.flatMap((a) => [a.PASSWORD, a.TOTP_SECRET, a.PROXY_PASSWORD]).filter(Boolean);
      const config = assignment?.config || this.vault.read(0);
      // Account lifecycle events must not be suppressed by the bot's console filter.
      config.consoleLogFilter = { ...config.consoleLogFilter, enabled: false };
      const ok = await this.runner.run(
        job,
        accounts,
        config,
        (line) => {
          if (this.stopped || line.length > 65536) return;
          for (const secret of secrets)
            if (line.includes(secret)) line = line.replaceAll(secret, "[redacted]");
          try {
            this.line(job, line);
          } catch {
            job.parseError = true;
          }
        },
        job.abort.signal,
      );
      job.result =
        ok && !job.parseError && job.completed.length === job.emails.length && !job.errors
          ? "ended"
          : "failed";
    } catch {
      job.result = "failed";
    }
    if (job.abort.signal.aborted) job.result = "cancelled";
    if (!this.stopped) await this.cleanup(job);
  }
  line(job, line) {
    // Validation happens before the first account event. Forward only a fixed
    // diagnostic, never the raw validator output (which may include secrets).
    if (
      job.remote?.managed &&
      job.streamLogs &&
      /^(?:Error: Config validation failed|\[Config\] still invalid after applying defaults)/.test(line)
    ) {
      if (!job.configError) {
        job.configError = true;
        job.rows.push({
          time: Date.now(),
          level: "error",
          message: "Bot không thể khởi động vì cấu hình không hợp lệ. Kiểm tra cấu hình trên cluster.",
        });
      }
      return;
    }
    // SQLite history cursor is shared, so order simultaneous lines monotonically.
    const now = Date.now() * 1000;
    this.lastTs = Math.max(now, this.lastTs + 1);
    const ts =
      new Date(Math.floor(this.lastTs / 1000)).toISOString().slice(0, -1) +
      String(this.lastTs % 1000).padStart(3, "0") +
      "Z";
    const event = parseLine(ts + " " + line);
    if (!event) return;
    if (job.phase === "starting") {
      job.phase = "running";
      this.persist(job);
      this.change();
    }
    const row = logRow(event, job.targets, job.aliases);
    if (row && job.streamLogs) {
      job.rows.push(row);
      if (job.rows.length > 1000) job.rows.shift();
    }
    const raw = String(event.email || event.accountName || "").toLowerCase();
    const email = job.aliases.get(raw) || raw;
    if (!job.targets.has(email)) return;
    if (event.kind === "account-start") job.states[email] = "running";
    if (
      ["account-end", "account-error", "account-skip-v4"].includes(event.kind) &&
      !job.completed.includes(email)
    ) {
      job.states[email] =
        event.kind === "account-end" ? "ended" : event.kind === "account-skip-v4" ? "skipped" : "failed";
      job.outcome = event.accountStatus;
      job.balance = event.newPoints;
      job.completed.push(email);
      job.gained += event.gained || 0;
      if (event.kind !== "account-end") job.errors = true;
      this.persist(job);
    }
    if (!job.remote?.managed || job.remote.legacyAdmin) this.ingest({ ...event, email }, row);
  }
  async cleanup(job) {
    if (job.cleaning) return;
    job.cleaning = true;
    job.phase = "cleanup";
    this.persist(job);
    try {
      job.session = !!(await this.runner.cleanup(job));
    } catch {
      // Keep the slot and account locks until removal and session merge are confirmed.
      job.cleaning = false;
      job.retry = Date.now() + 5000;
      return;
    }
    if (this.stopped) return;
    job.phase = job.result;
    for (const e of job.emails) {
      this.locked.delete(e);
      if (
        (!job.remote?.managed || job.remote.legacyAdmin) &&
        (job.states[e] === "running" || job.states[e] === "skipped")
      ) {
        const outcome = job.states[e] === "skipped" ? "skipped" : job.phase;
        this.db
          .prepare(
            "UPDATE accounts SET status=?,last_outcome=?,last_end_at=? WHERE email=? AND status='running'",
          )
          .run(outcome, outcome, new Date().toISOString(), e);
      }
    }
    this.persist(job);
    if (!job.remote?.managed || job.remote.legacyAdmin)
      this.db
        .prepare(
          `INSERT OR IGNORE INTO runs
      (id,status,start_ts,end_ts,total_accounts,accounts_processed,total_gained,runtime_min)
      VALUES(?,?,?,?,?,?,?,?)`,
        )
        .run(
          job.id,
          job.phase === "ended" ? "completed" : job.phase,
          new Date(job.started || job.created).toISOString(),
          new Date().toISOString(),
          job.emails.length,
          job.completed.length,
          job.gained,
          (Date.now() - (job.started || job.created)) / 60000,
        );
    this.drain();
    this.change(true);
    this.tick();
  }
  cancel(id) {
    const job = this.jobs.get(id);
    check(job && ["queued", "starting", "running"].includes(job.phase), "Job not active", 409);
    if (job.phase === "queued") {
      job.result = "cancelled";
      void this.cleanup(job);
    } else job.abort.abort();
  }
  tick() {
    for (const job of this.jobs.values()) {
      if (job.phase === "cleanup" && !job.cleaning && Date.now() >= job.retry) void this.cleanup(job);
      if (!job.sending && Date.now() >= job.next) void this.report(job);
    }
  }
  async report(job) {
    job.sending = true;
    const rows = job.retryBatch?.rows || job.rows.slice(0, 80);
    const done = job.retryBatch?.done ?? (terminal.has(job.phase) && rows.length === job.rows.length);
    const phase = terminal.has(job.phase) && !done ? "cleanup" : job.phase;
    const body = job.retryBatch || {
      rows,
      done,
      phase,
      states: { ...job.states },
      seq: ++job.seq,
      elapsed: Math.floor((Date.now() - (job.started || job.created)) / 1000),
      completed: job.completed.length,
      gained: job.gained,
    };
    job.next = Date.now() + 500;
    try {
      if (job.remote) {
        const reply = await this.publish(job, body);
        if (reply?.cancel && ["queued", "starting", "running"].includes(job.phase)) this.cancel(job.id);
      }
      if (this.stopped) return;
      job.retryBatch = null;
      const last = job.rows.indexOf(rows.at(-1));
      if (last >= 0) job.rows.splice(0, last + 1);
      if (done) {
        this.db.prepare("DELETE FROM pool_jobs WHERE id=?").run(job.id);
        this.jobs.delete(job.id);
      }
    } catch {
      // The server may have already received this frame. Retry with the same sequence.
      job.retryBatch = body;
      job.next = Date.now() + 500;
    } finally {
      job.sending = false;
    }
  }
  close() {
    this.stopped = true;
    clearInterval(this.timer);
    for (const j of this.active()) j.abort.abort();
  }
}
module.exports = { WorkerPool };
