"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const { ControlApiClient, entryToDockerLine } = require("./lib/apiClient");
const { EventHub } = require("./lib/eventHub");
const { parseLine } = require("./lib/parser");
const { Store } = require("./lib/store");
const { completedBotOutcome } = require("./lib/outcome");
const { describeCron, isValidCron, nextRun } = require("./lib/cron");
const { Scheduler } = require("./lib/scheduler");
const { transformThemeModule } = require("./lib/tsLite");
const { generateIndexModule, THEMES_DIR } = require("./lib/themeLoader");
const { PendingLoginCodes } = require("./lib/pendingLoginCodes");
const { mergeAccounts } = require("./lib/accounts");
const { ActivityStore } = require("./lib/activityStore");
const { EnvCredentialsStore } = require("./lib/envCredentials");
const { AccountVault } = require("./lib/accountVault");
const { WorkerPool } = require("./lib/workerPool");
const { DockerWorker } = require("./lib/dockerWorker");
const { SocketRunner } = require("./lib/runnerSocket");
const { poolApi } = require("./lib/poolApi");
const EXPORT_FILE = path.join(
  process.env.DATA_DIR || path.join(__dirname, "data"),
  "cluster-export.json",
);

// confg
const PORT = Number(process.env.PORT || 8890);
const CONTROL_API_URL =
  process.env.CONTROL_API_URL || "http://microsoft-rewards-script:3010";
const CONTROL_API_TOKEN = process.env.CONTROL_API_TOKEN || "";
const DASHBOARD_USERNAME = process.env.DASHBOARD_USERNAME || "";
const DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || "";
const DASHBOARD_AUTH_ENABLED = Boolean(
  DASHBOARD_USERNAME && DASHBOARD_PASSWORD,
);
const DISPLAY_NAME = process.env.DASHBOARD_TITLE || "Microsoft Rewards";
const TIMEZONE = process.env.TZ || "UTC";
const POLL_MS = Math.max(1000, Number(process.env.POLL_MS || 5000));
const LOG_REPLAY = Number(process.env.LOG_REPLAY || 300);
const BOT_ENV_FILE = process.env.BOT_ENV_FILE || "";
const PUBLIC_DIR = path.join(__dirname, "public");

const client = new ControlApiClient({
  baseUrl: CONTROL_API_URL,
  token: CONTROL_API_TOKEN,
});
const store = new Store();
const pendingLoginCodes = new PendingLoginCodes();
const poolMode = process.env.WORKER_POOL === "1";
if (poolMode && !DASHBOARD_AUTH_ENABLED) throw new Error("Worker mode requires dashboard authentication");
const envCredentials = poolMode
  ? new AccountVault(store.db,process.env.POOL_KEY,BOT_ENV_FILE,process.env.POOL_CONFIG_FILE)
  : new EnvCredentialsStore(BOT_ENV_FILE);

const log = (level, msg) => {
  const line = `[server] ${msg}`;
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
};

const hub = new EventHub({ client, replay: LOG_REPLAY, log });
// Structured per-activity data from the Control API (/history + /status extras).
const activity = new ActivityStore(store.db, {
  log,
  resetHourUtc: process.env.ACTIVITY_RESET_HOUR_UTC ? Number(process.env.ACTIVITY_RESET_HOUR_UTC) : null,
});

const workerLogs = [];
const pool = poolMode ? new WorkerPool({
  db:store.db, vault:envCredentials,
  runner:process.env.POOL_SOCKET
    ? new SocketRunner(process.env.POOL_SOCKET)
    : new DockerWorker(path.dirname(EXPORT_FILE)),
  slots:Number(process.env.POOL_SLOTS || 2),
  change(snapshot) {
    backend.bot = {state:pool.active().length ? "running" : "idle"};
    hub.broadcast("state",currentState());
    if (snapshot) scheduleAccountFinishedSnapshot("pool");
  },
  ingest(event,row) {
    if (event.kind === "account-skip-v4") activity.recordSkip(event);
    if (event.kind === "punchcard-progress") activity.recordPunchcard(event);
    if (["account-start","account-end","account-error","activity-result","streak-protection","earnable"].includes(event.kind)) store.apply(event);
    if (row) {
      const entry = {...row,id:pool.lastTs,receivedAt:event.ts,user:row.email,parsed:true,title:event.title};
      workerLogs.push(entry);
      if (workerLogs.length>1000) workerLogs.shift();
      hub.broadcast("log",entry);
    }
    if (["account-end","account-error","account-skip-v4"].includes(event.kind)) scheduleAccountFinishedSnapshot(event.kind);
  },
  async authorize(job) {
    if(job.remote.managed)return managedAgent.authorize(job);
    const config = readExportConfig();
    if (!config.enabled || config.clusterId!==job.remote.clusterId || exportTarget(config)!==job.remote.endpoint)
      throw new Error("Sync target changed");
    const response = await fetch(`${job.remote.endpoint}/api/commands/${job.id}/authorize`, {
      method:"POST",headers:{"Content-Type":"application/json",Authorization:`Bearer ${config.apiToken}`},
      body:JSON.stringify({clusterId:config.clusterId}),signal:AbortSignal.timeout(5000),
    });
    if (!response.ok || !(await response.json()).ok) throw new Error("Run not authorized");
  },
  async publish(job,batch) {
    if(job.remote.managed)return managedAgent.publish(job,batch);
    const config = readExportConfig();
    if (!config.enabled || config.clusterId !== job.remote.clusterId || exportTarget(config) !== job.remote.endpoint) {
      throw new Error("Sync target changed");
    }
    const res = await fetch(`${job.remote.endpoint}/api/commands/${job.id}/logs`, {
      method:"POST",headers:{"Content-Type":"application/json", Authorization:`Bearer ${config.apiToken}`},
      body:JSON.stringify({clusterId:config.clusterId,...batch}),signal:AbortSignal.timeout(3500),
    });
    if (res.status === 404) return {cancel:true};
    if (!res.ok) throw new Error("Report unavailable");
    return res.json();
  },
}) : null;

const managedAgent = pool && process.env.MANAGED_TOKEN ? require("./lib/managedAgent").agent({
  pool,db:store.db, endpoint:process.env.CENTRAL_URL, token:process.env.MANAGED_TOKEN,
  proxyEndpoint:process.env.PROXY_INVENTORY_URL,proxyToken:process.env.PROXY_INVENTORY_TOKEN,log,
}) : null;
function readExportConfig() {
  let config;
  try {
    config = JSON.parse(fs.readFileSync(EXPORT_FILE, "utf8"));
  } catch {
    config = { enabled: false, endpoint: "", port: "", clusterName: "", apiToken: "" };
  }
  if (!/^[A-Za-z0-9_-]{8,120}$/.test(String(config.clusterId || ""))) {
    config.clusterId = crypto.randomUUID();
    writeExportConfig(config);
  }
  return config;
}

function writeExportConfig(config) {
  fs.mkdirSync(path.dirname(EXPORT_FILE), { recursive: true });
  const temp = `${EXPORT_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(config, null, 2), { mode: 0o600 });
  fs.renameSync(temp, EXPORT_FILE);
}

function exportTarget(config) {
  const base = new URL(config.endpoint);
  if (!["http:", "https:"].includes(base.protocol)) {
    throw new Error("Endpoint must use HTTP or HTTPS.");
  }
  if (config.port && (!/^\d{1,5}$/.test(String(config.port)) || Number(config.port) < 1 || Number(config.port) > 65535)) {
    throw new Error("Port must be between 1 and 65535.");
  }
  if (config.port) base.port = String(config.port);
  base.pathname = base.pathname.replace(/\/$/, "");
  return base.toString().replace(/\/$/, "");
}

function publicExportConfig(config = readExportConfig()) {
  return { ...config, apiToken: config.apiToken ? "••••••••" : "", tokenConfigured: Boolean(config.apiToken) };
}

async function clusterSnapshot() {
  const exportConfig = readExportConfig();
  let apiAccounts = [];
  if (pool) apiAccounts = envCredentials.publicList();
  else try { apiAccounts = (await client.get("/accounts")).accounts || []; } catch {}
  const histories = store.allAccountHistories({ since: new Date(Date.now() - 365 * 86400000).toISOString() });
  const accounts = mergeAccounts(apiAccounts, store.snapshotAccounts(), histories, store.accountActivities()).map((acc) => {
    if (pool) return acc;
    const creds = envCredentials.getSnapshotCredentials({
      email: acc.email,
      index: acc.index,
    });
    return creds ? { ...acc, ...creds } : acc;
  });
  const activityResetHourUtc = process.env.ACTIVITY_RESET_HOUR_UTC ? Number(process.env.ACTIVITY_RESET_HOUR_UTC) : 8;
  const rewardsDayKey = new Date(Date.now() - activityResetHourUtc * 3600_000).toISOString().slice(0, 10);
  return {
    schemaVersion: 1,
    clusterId: exportConfig.clusterId,
    clusterName: exportConfig.clusterName || DISPLAY_NAME,
    sentAt: new Date().toISOString(),
    capabilities: { liveLogs: true, remoteControl: !managedAgent, workerPool:poolMode, slots:pool?.slots },
    activityResetHourUtc,
    rewardsDayKey,
    status: pool ? {botRunning:!!pool.active().length,version:backend.version} : currentState(),
    accounts,
    runs: store.snapshotRuns(100),
    activity: pool ? [] : store.snapshotActivity(250),
    activityDays: JSON.parse(activity.payload({ days: 30 }).json.toString()).accounts,
  };
}

async function sendClusterSnapshot(config = readExportConfig()) {
  if (!config.enabled || !config.endpoint || !config.apiToken) return null;
  try {
    const response = await fetch(`${exportTarget(config)}/api/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.apiToken}` },
      body: JSON.stringify(await clusterSnapshot()),
      signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) throw new Error(`Aggregator returned HTTP ${response.status}`);
    const result = await response.json().catch(() => ({}));
    return { approvalRequired: result.approvalRequired === true, receivedAt: result.receivedAt || null };
  } catch (error) {
    log("warn", `Cluster export failed: ${error.message}`);
    return { error: error.message };
  }
}

async function sendClusterHeartbeat(config = readExportConfig()) {
  if (!config.enabled || !config.endpoint || !config.apiToken) return null;
  try {
    const response = await fetch(`${exportTarget(config)}/api/ping`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.apiToken}` },
      body: JSON.stringify({
        schemaVersion: 1,
        clusterId: config.clusterId,
        clusterName: config.clusterName || DISPLAY_NAME,
        capabilities: { liveLogs: true, remoteControl: !managedAgent, workerPool:poolMode, slots:pool?.slots },
        sentAt: new Date().toISOString(),
      }),
      signal: AbortSignal.timeout(8000),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || `Aggregator returned HTTP ${response.status}`);
    return result;
  } catch (error) {
    log("warn", `Cluster heartbeat failed: ${error.message}`);
    return { error: error.message };
  }
}

setInterval(() => sendClusterHeartbeat(), 15 * 60_000).unref();
setTimeout(() => sendClusterHeartbeat(), 2000).unref();

const RUN_SYNC_INTERVAL_MS = Math.max(60_000, Number(process.env.CLUSTER_RUN_SYNC_MS || 5 * 60_000));
let runSyncTimer = null;
let runSyncInFlight = false;
let accountEndSyncTimer = null;
let remoteCommandInFlight = false;
let remotePollStopped = false;
let remotePollAbort = null;

function isBotRunning(bot = backend.bot) {
  return Boolean(bot && bot.state && bot.state !== "idle" && bot.state !== "unknown");
}

function scheduleAccountFinishedSnapshot(reason = "account-end") {
  if (accountEndSyncTimer) clearTimeout(accountEndSyncTimer);
  accountEndSyncTimer = setTimeout(() => {
    accountEndSyncTimer = null;
    void (async () => {
      if (runSyncInFlight) return scheduleAccountFinishedSnapshot(reason);
      runSyncInFlight = true;
      try {
        try { if (!pool) await activity.sync(client, backend.bot); }
        catch (error) { log("warn", `Could not sync activity after ${reason}: ${error.message}`); }
        const result = await sendClusterSnapshot();
        if (result && !result.error) {
          log("info", `Account completion snapshot (${reason}) sent to the central dashboard.`);
        }
      } finally {
        runSyncInFlight = false;
      }
    })();
  }, 1500);
  if (accountEndSyncTimer.unref) accountEndSyncTimer.unref();
}

async function ackRemoteCommand(config, commandId, { status, error = null }) {
  try {
    await fetch(`${exportTarget(config)}/api/commands/${encodeURIComponent(commandId)}/ack`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.apiToken}` },
      body: JSON.stringify({
        clusterId: config.clusterId,
        status,
        error: error || undefined,
      }),
      signal: AbortSignal.timeout(8000),
    });
  } catch (err) {
    log("warn", `Failed to ack remote command ${commandId}: ${err.message}`);
  }
}

let liveStream;
async function startRemoteBot(config, command, body) {
  liveStream?.finish();
  liveStream = command.streamLogs ? require("./lib/liveLogs").createStream(command, batch =>
    fetch(`${exportTarget(config)}/api/commands/${encodeURIComponent(command.id)}/logs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.apiToken}` },
      body: JSON.stringify({ clusterId: config.clusterId, ...batch }),
      signal: AbortSignal.timeout(5000),
    }), query => envCredentials.getSnapshotCredentials(query)) : null;
  try {
    await client.request("POST", "/start", { body });
    liveStream?.start();
  } catch (error) {
    liveStream?.cancel();
    liveStream = null;
    throw error;
  }
}

async function executeRemoteCommand(config, command) {
  if (!command || !command.id) return;
  if (command.action !== "start") {
    await ackRemoteCommand(config, command.id, {
      status: "failed",
      error: `Unsupported remote action: ${command.action}`,
    });
    return;
  }
  if (pool || command.workerPool) {
    try {
      if (!pool || !command.workerPool || !Array.isArray(command.targetEmails)) throw new Error("Worker mode mismatch");
      pool.enqueue({ id:command.id,emails:command.targetEmails,streamLogs:command.streamLogs === true,
        remote:{clusterId:config.clusterId,endpoint:exportTarget(config)} });
      await ackRemoteCommand(config,command.id,{status:"succeeded"});
    } catch (error) {
      await ackRemoteCommand(config,command.id,{status:error.statusCode===409?"busy":"failed",error:"Worker request rejected"});
    }
    return;
  }
  if (remoteCommandInFlight) {
    await ackRemoteCommand(config, command.id, {
      status: "busy",
      error: "Cluster is already handling another remote command.",
    });
    return;
  }
  remoteCommandInFlight = true;
  try {
    // Refresh live bot state first so we accurately detect local/cron runs.
    try {
      const liveStatus = await client.get("/status");
      backend.bot = liveStatus;
    } catch {}

    if (isBotRunning(backend.bot) && !completedBotOutcome(backend.bot)) {
      await ackRemoteCommand(config, command.id, {
        status: "busy",
        error: "Cluster is currently running another task.",
      });
      return;
    }

    if (completedBotOutcome(backend.bot)) {
      await waitForCompletedBotToIdle();
    }

    const startBody = command.payload && typeof command.payload === "object" ? command.payload : {};
    try {
      await startRemoteBot(config, command, startBody);
    } catch (err) {
      if (err.statusCode === 409) {
        const becameIdle = await waitForCompletedBotToIdle();
        if (becameIdle) {
          await startRemoteBot(config, command, startBody);
        } else {
          await ackRemoteCommand(config, command.id, {
            status: "busy",
            error: "Cluster is currently running another task.",
          });
          return;
        }
      } else {
        throw err;
      }
    }

    log("info", `Remote start command ${command.id} started successfully.`);
    await ackRemoteCommand(config, command.id, { status: "succeeded" });
    try {
      backend.bot = await client.get("/status");
      if (backend.bot?.state === "idle") liveStream?.finish();
      hub.broadcast("state", currentState());
    } catch {}
    void sendClusterSnapshot(config);
  } catch (err) {
    log("warn", `Remote command ${command.id} failed: ${err.message}`);
    await ackRemoteCommand(config, command.id, {
      status: "failed",
      error: err.message || "Failed to start bot on cluster.",
    });
  } finally {
    remoteCommandInFlight = false;
  }
}

function wakeRemoteCommandLoop() {
  if (remotePollAbort) {
    try { remotePollAbort.abort(); } catch {}
  }
}

async function remoteCommandLoop() {
  let retryMs = 3000;
  while (!remotePollStopped) {
    const config = readExportConfig();
    if (!config.enabled || !config.endpoint || !config.apiToken || !config.clusterId) {
      const pause = new AbortController();
      remotePollAbort = pause;
      await new Promise(resolve=>{
        const timer=setTimeout(resolve,5000);
        pause.signal.addEventListener("abort",()=>{clearTimeout(timer); resolve();},{once:true});
      });
      remotePollAbort = null;
      continue;
    }
    const controller = new AbortController();
    remotePollAbort = controller;
    const timeout = setTimeout(() => controller.abort(), 35_000);
    try {
      const url = `${exportTarget(config)}/api/commands/poll?clusterId=${encodeURIComponent(config.clusterId)}&pool=${poolMode?1:0}`;
      const res = await fetch(url, {
        method: "GET",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${config.apiToken}`,
        },
        signal: controller.signal,
      });
      clearTimeout(timeout);
      if (res.status === 204) {
        retryMs = 3000;
        await new Promise((r) => setTimeout(r, 300));
        continue;
      }
      if (res.status === 404 || res.status === 405 || res.status === 501) {
        // Older central dashboard without remote commands support; back off politely.
        await new Promise((r) => setTimeout(r, pool && res.status===404 ? 1000 : 30_000));
        continue;
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      retryMs = 3000;
      const data = await res.json().catch(() => ({}));
      if (data && data.command) {
        await executeRemoteCommand(config, data.command);
      } else {
        await new Promise((r) => setTimeout(r, 300));
      }
    } catch (err) {
      clearTimeout(timeout);
      if (remotePollStopped) break;
      if (err?.name === "AbortError") {
        await new Promise((r) => setTimeout(r, 300));
        continue;
      }
      await new Promise((r) => setTimeout(r, retryMs));
      retryMs = Math.min(30_000, retryMs * 2);
    } finally {
      if (remotePollAbort === controller) remotePollAbort = null;
    }
  }
}

async function syncRunningSnapshot(trigger = "interval") {
  if (runSyncInFlight || !isBotRunning()) return;
  runSyncInFlight = true;
  try {
    try { if (!pool) await activity.sync(client, backend.bot); }
    catch (error) { log("warn", `Could not sync activity during running snapshot: ${error.message}`); }
    const result = await sendClusterSnapshot();
    if (result && !result.error) {
      log("info", `Running progress snapshot (${trigger}) sent to the central dashboard.`);
    }
  } finally {
    runSyncInFlight = false;
  }
}

function startRunSyncTimer(sendImmediate = false) {
  if (sendImmediate) void syncRunningSnapshot("start");
  if (runSyncTimer) return;
  runSyncTimer = setInterval(() => {
    if (!isBotRunning()) {
      stopRunSyncTimer();
      return;
    }
    void syncRunningSnapshot("5m");
  }, RUN_SYNC_INTERVAL_MS);
  runSyncTimer.unref();
}

function stopRunSyncTimer() {
  if (!runSyncTimer) return;
  clearInterval(runSyncTimer);
  runSyncTimer = null;
}

const scheduler = new Scheduler({
  client: pool ? {post:(_,body)=>pool.local(body)} : client,
  store,
  isBusy: () =>
    Boolean(
      backend.bot &&
      backend.bot.state !== "idle" &&
      backend.bot.state !== "unknown",
    ),
  onChange: () => {
    backend.schedule = describeSchedule(scheduler.get());
    hub.broadcast("state", currentState());
  },
  log,
});

function describeSchedule(sched) {
  return {
    ...sched,
    description: sched.enabled
      ? describeCron(sched.cron) || sched.cron
      : "Not scheduled",
  };
}

// The bot's cron lives inside its own container and has no concept of
// "next run" bookkeeping — it's computed here client-side from the same
// cron grammar the dashboard already uses, purely for display. The actual
// firing is up to the container's OS cron, not this calculation.
function describeRemoteSchedule(sched) {
  if (!sched) return null;
  const next =
    sched.enabled && sched.cron ? nextRun(sched.cron, new Date()) : null;
  return {
    ...sched,
    description:
      sched.enabled && sched.cron
        ? describeCron(sched.cron) || sched.cron
        : "Not scheduled",
    nextRunAt: next ? next.toISOString() : null,
  };
}

const AUTH_HINT =
  "Control API rejected our token - CONTROL_API_TOKEN must match the API's API_TOKEN.";

// live
const backend = {
  reachable: false,
  authRequired: false,
  authOk: true,
  lastError: null,
  checkedAt: null,
  name: null,
  version: null,
  uptimeSec: null,
  bot: null, // last /status payload
  schedule: null,
  remoteSchedule: null, // last GET /schedule payload from the bot's Control API
  remoteScheduleSupported: null, // null = unknown yet, true/false once determined
};

let lastLogId = null;
let lastCompletionSnapshotKey = null;
let lastHealthUptime = null;
let lastHealthyCheckedAt = null;

function currentState() {
  const botOutcome = completedBotOutcome(backend.bot);
  return {
    workerPool:pool ? {slots:pool.slots,jobs:pool.view()} : undefined,
    reachable: backend.reachable,
    authRequired: backend.authRequired,
    authOk: backend.authOk,
    lastError: backend.lastError,
    checkedAt: backend.checkedAt,
    displayName: DISPLAY_NAME,
    timezone: TIMEZONE,
    controlApiUrl: CONTROL_API_URL,
    name: backend.name,
    version: backend.version,
    uptimeSec: backend.uptimeSec,
    bot: backend.bot,
    botState: backend.bot ? backend.bot.state : "unknown",
    botOutcome,
    botRunning: Boolean(
      backend.bot &&
      backend.bot.state !== "idle" &&
      botOutcome === null,
    ),
    schedule: backend.schedule,
    remoteSchedule: describeRemoteSchedule(backend.remoteSchedule),
    remoteScheduleSupported: backend.remoteScheduleSupported === true,
    stream: hub.stats,
    lastEventAt: store.lastTs,
    pendingDelay: store.pendingDelay,
    pendingSleep: store.pendingSleep,
    codes: pendingLoginCodes.list(),
  };
}

// live logg sse
hub.on("entry", (entry) => {
  try {
    if (!entry) return;
    if (lastLogId != null && entry.id != null && entry.id <= lastLogId) return;

    const line = entryToDockerLine(entry);
    const event = line ? parseLine(line) : null;
    if (event) {
      liveStream?.entry(event);
      // Card progress only exists in this log line; idempotent, so replays are harmless.
      if (event.kind === "punchcard-progress") activity.recordPunchcard(event);
      if (event.kind === "account-skip-v4") activity.recordSkip(event);
      store.apply(event);
      hub.broadcast("state", currentState());
      if (event.kind === "account-end" || event.kind === "account-skip-v4") {
        const evTs = event.ts ? Date.parse(event.ts) : NaN;
        const isLiveEvent = Number.isFinite(evTs) ? (Date.now() - evTs) < 90_000 : true;
        if (isLiveEvent) {
          scheduleAccountFinishedSnapshot(event.kind);
        }
      }
      if (event.kind === "login-number") {
        pendingLoginCodes.add(event.userName, event.number, event.ts);
        hub.broadcast("codes", { codes: pendingLoginCodes.list() });
      } else if (event.kind === "login-number-resolved") {
        pendingLoginCodes.resolve(event.userName);
        hub.broadcast("codes", { codes: pendingLoginCodes.list() });
      }
    }
    if (entry.id != null)
      lastLogId = lastLogId == null ? entry.id : Math.max(lastLogId, entry.id);
  } catch (e) {
    log("warn", `Could not ingest a log line: ${e.message}`);
  }
});

hub.on("status", (status) => {
  const wasRunning = isBotRunning(backend.bot);
  backend.bot = status;
  const nowRunning = isBotRunning(status);
  if ((status.state === "idle" && !remoteCommandInFlight) || status.reason === "exit") liveStream?.finish();

  if (nowRunning) {
    startRunSyncTimer(!wasRunning);
  } else {
    stopRunSyncTimer();
  }

  if (status.reason === "exit" && wasRunning && status.lastExit) {
    try {
      // The Control API processes the log itself, so run.totals (set only by
      // RUN-END) tells us the script finished even if this dashboard missed
      // the line.
      store.closeRunOnExit(status.lastExit, {
        summarySeen: Boolean(status.run?.totals),
      });
    } catch (e) {
      log("warn", `Could not record the run exit: ${e.message}`);
    }
    const runKey = String(status.lastExit.runId || status.lastExit.at || JSON.stringify(status.lastExit));
    if (runKey !== lastCompletionSnapshotKey) {
      lastCompletionSnapshotKey = runKey;
      void (async () => {
        // Capture the completed run before sending its full snapshot.
        try { await activity.sync(client, status); }
        catch (error) { log("warn", `Could not sync activity before cluster snapshot: ${error.message}`); }
        const result = await sendClusterSnapshot();
        if (result && !result.error) log("info", "Run completion snapshot sent to the central dashboard.");
      })();
    }
  }

  hub.broadcast("state", currentState());
});

// poll
async function pollOnce() {
  let health;
  try {
    health = await client.get("/health");
  } catch (error) {
    if (error.statusCode !== 401) throw error;
    backend.reachable = true;
    backend.authRequired = true;
    backend.authOk = false;
    backend.lastError = AUTH_HINT;
    backend.checkedAt = new Date().toISOString();
    backend.bot = { state: "unknown" };
    return;
  }
  backend.reachable = true;
  backend.name = health.name || null;
  backend.version = health.version || null;
  backend.uptimeSec =
    typeof health.uptimeSec === "number" ? health.uptimeSec : null;
  backend.authRequired = health.authRequired === true;
  // Snapshot before overwriting: this is our cutoff for "definitely started
  // before the restart we're about to react to", not this poll's own time.
  const priorHealthyCheckedAt = lastHealthyCheckedAt;
  backend.checkedAt = new Date().toISOString();
  backend.lastError = null;

  if (typeof health.uptimeSec === "number") {
    if (lastHealthUptime != null && health.uptimeSec < lastHealthUptime) {
      log("warn", "Control API restarted - resetting the log cursor.");
      lastLogId = null;
      // The container (bot + Control API together) can be torn down mid-run
      // for all sorts of ordinary reasons (image update, manual restart,
      // host reboot) - nothing will ever close that run's row on its own
      // since the process that would have logged RUN-END is gone. Close it
      // out now instead of leaving it stuck 'running' until the roster/echo
      // backstop in apply() eventually notices, possibly hours later.
      //
      // The SSE stream can independently notice the same disconnect (its own
      // upstream connection drops) and reconnect faster than our next poll,
      // already tracking a brand new run by the time we get here. Passing
      // notStartedAfter tells the store to only touch a run that was already
      // 'running' as of our last known-good check - never one that could be
      // that legitimate new run.
      try {
        if (
          store.markInterruptedByBackendRestart(new Date().toISOString(), {
            notStartedAfter: priorHealthyCheckedAt,
          })
        ) {
          log("warn", "Closed a run stuck 'running' - the backend restarted mid-run.");
        }
      } catch (e) {
        log("warn", `Could not close the interrupted run: ${e.message}`);
      }
      hub.markUpstreamRestarted();
    }
    lastHealthUptime = health.uptimeSec;
  }
  lastHealthyCheckedAt = backend.checkedAt;

  if (backend.authRequired && !CONTROL_API_TOKEN) {
    backend.authOk = false;
    backend.lastError =
      "Control API requires a token - set CONTROL_API_TOKEN to the same value as its API_TOKEN.";
    backend.bot = { state: health.state || "unknown" };
    return;
  }

  let authFailed = false;

  try {
    backend.bot = await client.get("/status");
    if (backend.bot?.state === "idle" && !remoteCommandInFlight) liveStream?.finish();
  } catch (e) {
    // Do not keep reporting a previous "running" snapshot when the status
    // endpoint is unavailable (for example while the Control API restarts).
    backend.bot = null;
    if (e.statusCode === 401) authFailed = true;
    backend.lastError =
      e.statusCode === 401 ? AUTH_HINT : `Status unavailable (${e.message})`;
  }

  // The bot's own /schedule endpoint is optional - older bot images (or ones
  // running without API_ALLOW_SCHEDULE_WRITE) won't have it. A 404 means
  // "not supported, hide the remote scheduler option"; any other error is
  // treated as a transient blip so the UI doesn't flicker the option away.
  try {
    backend.remoteSchedule = await client.get("/schedule");
    backend.remoteScheduleSupported = true;
  } catch (e) {
    backend.remoteSchedule = null;
    if (e.statusCode === 404) backend.remoteScheduleSupported = false;
  }

  backend.schedule = describeSchedule(scheduler.get());

  backend.authOk = !authFailed;
}

async function pollLoop() {
  for (; ;) {
    try {
      await pollOnce();
      // Boot backfill, and a safety net if an exit event was missed.
      if (backend.reachable && backend.authOk && activity.needsSync(backend.bot))
        activity.syncSoon(client, backend.bot);
    } catch (e) {
      backend.reachable = false;
      backend.bot = null;
      backend.lastError = e.message;
      backend.checkedAt = new Date().toISOString();
    }
    hub.broadcast("state", currentState());
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

// helpers
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(data),
    "Cache-Control": "no-store",
  });
  res.end(data);
}

function safeEqual(value, expected) {
  const left = Buffer.from(String(value || ""));
  const right = Buffer.from(String(expected || ""));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function requestBasicCredentials(req) {
  const authorization = req.headers.authorization;
  if (typeof authorization !== "string") return null;

  const match = authorization.match(/^Basic\s+(.+)$/i);
  if (!match) return null;

  try {
    const decoded = Buffer.from(match[1], "base64").toString("utf8");
    const separator = decoded.indexOf(":");
    if (separator < 0) return null;

    return {
      username: decoded.slice(0, separator),
      password: decoded.slice(separator + 1),
    };
  } catch {
    return null;
  }
}

function isDashboardAuthorized(req) {
  if (!DASHBOARD_AUTH_ENABLED) return true;

  const credentials = requestBasicCredentials(req);
  return (
    credentials !== null &&
    safeEqual(credentials.username, DASHBOARD_USERNAME) &&
    safeEqual(credentials.password, DASHBOARD_PASSWORD)
  );
}

function requireDashboardAuth(res) {
  res.writeHead(401, {
    "WWW-Authenticate": 'Basic realm="Rewards Dashboard", charset="UTF-8"',
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end("Authentication required");
}

function readJsonBody(req, limitBytes = 2_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        req.destroy();
        reject(new Error("Request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

async function waitForCompletedBotToIdle() {
  if (!completedBotOutcome(backend.bot)) return false;

  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    let status;
    try {
      status = await client.get("/status");
    } catch {
      return false;
    }
    backend.bot = status;
    hub.broadcast("state", currentState());
    if (status.state === "idle") return true;
    if (!completedBotOutcome(status)) return false;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

async function forward(res, method, apiPath, body, retryCompletedStart = true) {
  try {
    const data = await client.request(method, apiPath, { body });
    return sendJson(res, 200, data ?? {});
  } catch (e) {
    const status = e.statusCode || 502;
    if (
      retryCompletedStart &&
      method === "POST" &&
      apiPath === "/start" &&
      status === 409 &&
      await waitForCompletedBotToIdle()
    ) {
      return forward(res, method, apiPath, body, false);
    }
    const payload =
      e.body && typeof e.body === "object"
        ? e.body
        : { error: e.message || "Control API unreachable" };
    if (status === 401) payload.hint = AUTH_HINT;
    return sendJson(res, status, payload);
  }
}

function serveStatic(res, pathname) {
  const rel = pathname === "/" ? "/index.html" : pathname;
  const filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      return res.end("Not found");
    }
    res.writeHead(200, {
      "Content-Type":
        MIME[path.extname(filePath)] || "application/octet-stream",
      "Cache-Control": "no-store",
    });
    res.end(data);
  });
}

function serveThemeIndex(res) {
  res.writeHead(200, {
    "Content-Type": "text/javascript; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(generateIndexModule());
}

function serveThemeFile(res, filename) {
  const filePath = path.join(THEMES_DIR, filename);
  if (!filePath.startsWith(THEMES_DIR)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }
  fs.readFile(filePath, "utf8", (err, data) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      return res.end("Not found");
    }
    res.writeHead(200, {
      "Content-Type": "text/javascript; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(transformThemeModule(data));
  });
}

// routes
const DIAG_FILES = new Set(["screenshot.png", "error.txt", "dump.html"]);

async function handleApi(req, res, url) {
  const { pathname, searchParams } = url;
  const method = req.method || "GET";

  if (pool) {
    if (method !== "GET" && req.headers.origin && new URL(req.headers.origin).host !== req.headers.host)
      return sendJson(res,403,{error:"Invalid origin"});
    if(managedAgent&&pathname==="/api/control/start"&&method==="POST")
      return sendJson(res,202,await managedAgent.local(await readJsonBody(req)));
    const result = await poolApi(pool,pathname,method,searchParams,()=>readJsonBody(req),workerLogs);
    if (result !== undefined) return sendJson(res,200,result);
  }
  if (pathname === "/api/cluster-export" && method === "GET") {
    return sendJson(res, 200, publicExportConfig());
  }

  if (pathname === "/api/cluster-export" && method === "PUT") {
    const body = await readJsonBody(req);
    const previous = readExportConfig();
    const submittedClusterId = String(body.clusterId || "").trim();
    if (submittedClusterId && !/^[A-Za-z0-9_-]{8,120}$/.test(submittedClusterId)) {
      return sendJson(res, 400, { error: "Cluster ID must be 8–120 letters, numbers, underscores, or hyphens." });
    }
    const config = {
      enabled: body.enabled === true,
      endpoint: String(body.endpoint || "").trim().replace(/\/$/, ""),
      port: String(body.port || "").trim(),
      clusterName: String(body.clusterName || "").trim().slice(0, 120),
      clusterId: submittedClusterId || previous.clusterId || crypto.randomUUID(),
      apiToken: String(body.apiToken || previous.apiToken || "").trim(),
    };
    if (config.enabled && (!config.endpoint || !config.clusterName || !config.apiToken)) {
      return sendJson(res, 400, { error: "Endpoint, cluster name, and API token are required when export is enabled." });
    }
    if (config.port && (!/^\d{1,5}$/.test(config.port) || Number(config.port) < 1 || Number(config.port) > 65535)) {
      return sendJson(res, 400, { error: "Port must be between 1 and 65535." });
    }
    if (config.endpoint) {
      try { new URL(exportTarget(config)); }
      catch { return sendJson(res, 400, { error: "Enter a valid endpoint URL and optional port." }); }
    }
    writeExportConfig(config);
    wakeRemoteCommandLoop();
    const snapshotResult = config.enabled ? await sendClusterSnapshot(config) : null;
    return sendJson(res, 200, { ...publicExportConfig(config), snapshotResult });
  }

  if (pathname === "/api/cluster-export/send" && method === "POST") {
    const config = readExportConfig();
    if (!config.enabled) return sendJson(res, 409, { error: "Enable cluster sync before sending a snapshot." });
    const result = await sendClusterSnapshot(config);
    if (!result) return sendJson(res, 409, { error: "Cluster sync is not configured." });
    if (result.error) return sendJson(res, 502, { error: result.error });
    return sendJson(res, 200, { ok: true, ...result });
  }

  if (pathname === "/api/cluster-export/test" && method === "POST") {
    const body = await readJsonBody(req);
    const saved = readExportConfig();
    const config = {
      endpoint: String(body.endpoint || "").trim(),
      port: String(body.port || "").trim(),
      apiToken: String(body.apiToken || saved.apiToken || "").trim(),
    };
    if (!config.endpoint || !config.apiToken) return sendJson(res, 400, { error: "Enter the endpoint and API token before testing." });
    try {
      const target = exportTarget(config);
      const response = await fetch(`${target}/api/test`, {
        method: "POST",
        headers: { Authorization: `Bearer ${config.apiToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ clusterName: String(body.clusterName || DISPLAY_NAME) }),
        signal: AbortSignal.timeout(8000),
      });
      let result = {};
      try { result = await response.json(); } catch {}
      if (!response.ok) return sendJson(res, response.status, { error: result.error || `Aggregator returned HTTP ${response.status}.` });
      return sendJson(res, 200, { ok: true, message: result.message || "Connection and token verified." });
    } catch (error) {
      return sendJson(res, 502, { error: `Could not reach aggregator: ${error.message}` });
    }
  }

  // live
  if (pathname === "/api/events" && method === "GET") {
    return hub.addClient(req, res, currentState());
  }

  // read
  if (pathname === "/api/summary" && method === "GET") {
    return sendJson(res, 200, {
      status: currentState(),
      accounts: store.snapshotAccounts(),
      runs: store.snapshotRuns(30),
      activity: store.snapshotActivity(120),
    });
  }

  if (pathname === "/api/accounts" && method === "GET") {
    let apiAccounts = [];
    let apiError = null;
    try {
      const data = pool ? {accounts:envCredentials.publicList()} : await client.get("/accounts");
      apiAccounts = data.accounts || [];
    } catch (e) {
      apiError = e.statusCode === 401 ? AUTH_HINT : e.message;
    }
    const historyDays = Math.min(
      3650,
      Math.max(0, Number(searchParams.get("historyDays")) || 0),
    );
    const effectiveHistoryDays = searchParams.has("historyDays")
      ? historyDays
      : 365;
    const since =
      effectiveHistoryDays > 0
        ? new Date(
          Date.now() - effectiveHistoryDays * 24 * 60 * 60 * 1000,
        ).toISOString()
        : null;
    const histories =
      effectiveHistoryDays > 0 ? store.allAccountHistories({ since }) : {};
    const poolAccounts = pool ? new Map(envCredentials.list().map(a=>[a.index,a])) : null;
    const mergedAccounts = mergeAccounts(
      apiAccounts,
      store.snapshotAccounts(),
      histories,
      store.accountActivities(),
    ).map((acc) => ({
      ...acc,
      envTotpAvailable: pool ? !!poolAccounts.get(acc.index)?.TOTP_SECRET : envCredentials.hasTotp({
        email: acc.email,
        index: acc.index,
      }),
      envPasswordAvailable: pool ? !!poolAccounts.get(acc.index)?.PASSWORD : envCredentials.hasPassword({
        email: acc.email,
        index: acc.index,
      }),
    }));
    return sendJson(res, 200, {
      accounts: mergedAccounts,
      histories,
      historyDays: effectiveHistoryDays,
      envCredentialsAvailable: envCredentials.isAvailable(),
      apiError,
    });
  }

  if (pathname === "/api/accounts/totp" && method === "GET") {
    const totps = envCredentials.allTotpCodes();
    if (pool) for (const record of Object.values(totps.byIndex)) delete record.secret;
    return sendJson(res, 200, totps);
  }

  if (pathname === "/api/accounts/password" && method === "POST") {
    if (!envCredentials.isAvailable()) {
      return sendJson(res, 503, {
        error: "Bot .env file is not mounted or readable by the dashboard.",
      });
    }
    let body;
    try {
      body = await readJsonBody(req, 16_384);
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
    const email = typeof body?.email === "string" ? body.email.trim() : "";
    const index = body?.index != null ? Number(body.index) : null;
    if (!email && !Number.isInteger(index)) {
      return sendJson(res, 400, { error: "Account email or index is required." });
    }
    const found = envCredentials.getPassword({ email, index });
    if (!found) {
      return sendJson(res, 404, {
        error: "No password configured in .env for this account.",
      });
    }
    return sendJson(res, 200, found);
  }

  if (pathname === "/api/runs" && method === "GET") {
    const limit = Math.min(
      500,
      Math.max(1, Number(searchParams.get("limit")) || 50),
    );
    let exits = [];
    let apiError = null;
    try {
      const data = pool ? {runs:[]} : await client.get(`/history?limit=${limit}`);
      exits = data.runs || [];
    } catch (e) {
      apiError = e.statusCode === 401 ? AUTH_HINT : e.message;
    }
    return sendJson(res, 200, {
      runs: store.snapshotRuns(limit),
      exits,
      apiError,
    });
  }

  // Per-account, per-Rewards-day activity tables (see lib/activityModel.js).
  if (pathname === "/api/activity-days" && method === "GET") {
    const days = Math.min(
      60,
      Math.max(1, Number(searchParams.get("days")) || 14),
    );
    const p = activity.payload({ days });
    const headers = {
      "Cache-Control": "no-cache", // always revalidate; unchanged data is a 304
      ETag: p.etag,
      Vary: "Accept-Encoding",
    };
    if (req.headers["if-none-match"] === p.etag) {
      res.writeHead(304, headers);
      return res.end();
    }
    const gz = /\bgzip\b/.test(req.headers["accept-encoding"] || "");
    const body = gz ? p.gzip : p.json;
    res.writeHead(200, {
      ...headers,
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": body.length,
      ...(gz ? { "Content-Encoding": "gzip" } : {}),
    });
    return res.end(body);
  }

  if (pathname === "/api/logs" && method === "GET") {
    const q = new URLSearchParams();
    q.set(
      "limit",
      String(
        Math.min(5000, Math.max(1, Number(searchParams.get("limit")) || 500)),
      ),
    );
    const level = searchParams.get("level");
    if (level) q.set("level", level);
    return forward(res, "GET", `/logs?${q.toString()}`);
  }

  if (pathname === "/api/errors" && method === "GET") {
    const q = new URLSearchParams();
    q.set(
      "limit",
      String(
        Math.min(1000, Math.max(1, Number(searchParams.get("limit")) || 100)),
      ),
    );
    if (searchParams.get("warnings") === "false") q.set("warnings", "false");
    return forward(res, "GET", `/errors?${q.toString()}`);
  }

  if (pathname === "/api/login-codes" && method === "GET") {
    return sendJson(res, 200, { codes: pendingLoginCodes.list() });
  }

  // schedule
  if (pathname === "/api/schedule") {
    if (method === "GET") {
      return sendJson(res, 200, {
        local: describeSchedule(scheduler.get()),
        remote: describeRemoteSchedule(backend.remoteSchedule),
        remoteSupported: backend.remoteScheduleSupported === true,
      });
    }
    if (method === "PUT") {
      const body = await readJsonBody(req);
      const target = body.target === "remote" ? "remote" : "local";
      const patch = { ...body };
      delete patch.target;

      if (target === "remote") {
        if (backend.remoteScheduleSupported !== true) {
          return sendJson(res, 409, {
            error:
              "The bot's Control API does not support remote scheduling. Upgrade the bot image and set API_ALLOW_SCHEDULE_WRITE=true, or use the dashboard's own scheduler instead.",
          });
        }
        try {
          const updated = await client.put("/schedule", patch);
          backend.remoteSchedule = updated;
          hub.broadcast("state", currentState());
          return sendJson(res, 200, {
            local: describeSchedule(scheduler.get()),
            remote: describeRemoteSchedule(updated),
            remoteSupported: true,
          });
        } catch (e) {
          const status = e.statusCode || 502;
          const payload =
            e.body && typeof e.body === "object"
              ? e.body
              : { error: e.message || "Control API unreachable" };
          return sendJson(res, status, payload);
        }
      }

      try {
        const updated = scheduler.set(patch);
        return sendJson(res, 200, {
          local: describeSchedule(updated),
          remote: describeRemoteSchedule(backend.remoteSchedule),
          remoteSupported: backend.remoteScheduleSupported === true,
        });
      } catch (e) {
        return sendJson(res, e.code === "BAD_REQUEST" ? 400 : 500, {
          error: e.message,
        });
      }
    }
  }

  if (pathname === "/api/cron" && method === "GET") {
    const expr = searchParams.get("expr") || "";
    const valid = isValidCron(expr);
    return sendJson(res, 200, {
      expr,
      valid,
      description: valid ? describeCron(expr) : null,
      error: valid
        ? null
        : "Needs 5 fields: minute hour day-of-month month day-of-week.",
    });
  }

  // config
  if (pathname === "/api/config") {
    if (method === "GET") {
      const reveal = searchParams.get("reveal") === "1" ? "?reveal=1" : "";
      return forward(res, "GET", `/config${reveal}`);
    }
    if (method === "PUT" || method === "PATCH") {
      const body = await readJsonBody(req);
      return forward(res, method, "/config", body);
    }
  }

  if (pathname === "/api/config/diff" && method === "GET") {
    return forward(res, "GET", "/config/diff");
  }

  if (pathname === "/api/config/sync" && method === "POST") {
    return forward(res, "POST", "/config/sync", {});
  }

  // diag
  if (pathname === "/api/diagnostics" && method === "GET") {
    return forward(res, "GET", "/diagnostics");
  }

  if (pathname.startsWith("/api/diagnostics/") && method === "GET") {
    const parts = pathname
      .slice("/api/diagnostics/".length)
      .split("/")
      .filter(Boolean)
      .map(decodeURIComponent);
    if (parts.length !== 2) return sendJson(res, 404, { error: "Not found" });
    const [name, file] = parts;
    if (!/^error-[A-Za-z0-9._:-]+$/.test(name) || !DIAG_FILES.has(file)) {
      return sendJson(res, 400, { error: "Invalid diagnostics path" });
    }
    try {
      const upstream = await client.stream(
        `/diagnostics/${encodeURIComponent(name)}/${encodeURIComponent(file)}`,
      );
      res.writeHead(200, {
        "Content-Type":
          upstream.headers["content-type"] || "application/octet-stream",
        "Cache-Control": "no-store",
      });
      return upstream.pipe(res);
    } catch (e) {
      return sendJson(res, e.statusCode || 502, { error: e.message });
    }
  }

  // sessions
  if (pathname === "/api/sessions" && method === "GET") {
    return forward(res, "GET", "/sessions");
  }

  if (pathname.startsWith("/api/sessions/") && method === "DELETE") {
    const email = pathname.slice("/api/sessions/".length);
    if (!email) return sendJson(res, 400, { error: "Missing account email" });
    return forward(res, "DELETE", `/sessions/${email}`);
  }

  // dashboard-local account data (separate from the bot's own accounts/
  // sessions, which live on the Control API and are untouched by this)
  if (pathname.startsWith("/api/dashboard-accounts/") && method === "DELETE") {
    const email = decodeURIComponent(
      pathname.slice("/api/dashboard-accounts/".length),
    );
    if (!email) return sendJson(res, 400, { error: "Missing account email" });
    try {
      store.deleteAccount(email);
      hub.broadcast("state", currentState());
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, 500, { error: e.message });
    }
  }

  // control
  if (pathname.startsWith("/api/control/") && method === "POST") {
    const action = pathname.slice("/api/control/".length);
    if (!["start", "stop", "restart", "shutdown"].includes(action)) {
      return sendJson(res, 404, { error: "Unknown control action" });
    }
    const body = await readJsonBody(req);
    return forward(res, "POST", `/${action}`, body);
  }

  // health
  if (pathname === "/api/health" && method === "GET") {
    return sendJson(res, 200, {
      ok: true,
      controlApi: backend.reachable,
      controlApiAuthOk: backend.authOk,
      streamConnected: hub.connected,
    });
  }

  return sendJson(res, 404, { error: "Not found", path: pathname });
}

const server = http.createServer((req, res) => {
  if(process.env.AUTHENTIK_ONLY==="1" || managedAgent) {
    if(req.url!=="/api/health" && (!req.headers["x-authentik-username"]||!String(req.headers["x-authentik-groups"]||"").toLowerCase().split("|").map(s=>s.trim()).includes("authentik admins")))
      return sendJson(res,403,{error:"Authentik admin required"});
    if(managedAgent && !["GET","HEAD"].includes(req.method) && !["/api/pool/cancel","/api/control/start"].includes(req.url))
      return sendJson(res,409,{error:"Quản lý tài khoản, cấu hình và lịch tại Central."});
  }else if (!isDashboardAuthorized(req)) return requireDashboardAuth(res);

  const url = new URL(req.url, "http://localhost");
  const pathname = url.pathname;

  if (pathname === "/themes/index.js") return serveThemeIndex(res);
  if (pathname.startsWith("/themes/") && pathname.endsWith(".ts")) {
    return serveThemeFile(res, pathname.slice("/themes/".length));
  }

  if (pathname.startsWith("/api/")) {
    return handleApi(req, res, url).catch((e) => {
      if (e.statusCode) return sendJson(res,e.statusCode,{error:e.message});
      log("error", `Request failed: ${e.message}`);
      if (!res.headersSent) sendJson(res, 500, { error: e.message });
    });
  }

  return serveStatic(res, pathname);
});

server.listen(PORT, pool && !process.env.POOL_SOCKET ? "127.0.0.1" : undefined, () => {
  log("info", `Rewards dashboard listening on :${PORT}`);
  log(
    "info",
    `Control API: ${CONTROL_API_URL}${CONTROL_API_TOKEN ? " (token set)" : " (no token)"}`,
  );
  if (!pool && !CONTROL_API_TOKEN) {
    log(
      "warn",
      "CONTROL_API_TOKEN is empty - this only works if the Control API runs without an API_TOKEN.",
    );
  }
  if (Boolean(DASHBOARD_USERNAME) !== Boolean(DASHBOARD_PASSWORD)) {
    log(
      "warn",
      "Dashboard authentication is disabled because both DASHBOARD_USERNAME and DASHBOARD_PASSWORD must be set.",
    );
  }
  log(
    "info",
    `Dashboard authentication: ${DASHBOARD_AUTH_ENABLED ? `enabled (user: ${DASHBOARD_USERNAME})` : "disabled"}`,
  );
  if (pool) {
    Object.assign(backend,{reachable:true,authOk:true,version:"4.3.2",name:"Worker pool",bot:{state:"idle"}});
    pool.init();
    pool.change(true);
    setInterval(()=>{ if (pool.active().length) pool.change(); },1000).unref();
  }
  if(managedAgent) managedAgent.start();
  else scheduler.init();
  backend.schedule = describeSchedule(scheduler.get());
  if (!pool) { hub.start(); pollLoop(); }
  if(!managedAgent)void remoteCommandLoop();
});

function shutdown() {
  log("info", "Shutting down…");
  remotePollStopped = true;
  wakeRemoteCommandLoop();
  pool?.close();
  scheduler.stop();
  hub.stop();
  store.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
