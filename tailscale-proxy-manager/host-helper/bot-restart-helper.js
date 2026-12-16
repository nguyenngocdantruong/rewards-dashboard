#!/usr/bin/env node
"use strict";

/**
 * Narrow host-side helper listening on a local Unix socket.
 * Reports exit nodes and handles authenticated bot restarts using the
 * hardcoded `docker compose up -d --no-deps --force-recreate microsoft-rewards-script`
 * command so the web container never needs access to /var/run/docker.sock.
 */

const { exitNodesFromStatus } = require("../lib/exitNodes");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");

const PROJECT_DIR = process.env.REWARDS_PROJECT_DIR || "/home/ubuntu/rewards-dashboard";
const SOCKET_PATH = process.env.HELPER_SOCKET_PATH || path.join(PROJECT_DIR, ".bot-helper", "restart.sock");
const TOKEN = String(process.env.BOT_RESTART_HELPER_TOKEN || "").trim();

if (!TOKEN) {
  console.error("[bot-restart-helper] BOT_RESTART_HELPER_TOKEN is required.");
  process.exit(1);
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

let busy = false;

const server = http.createServer((req, res) => {
  const auth = String(req.headers.authorization || "");
  const match = /^Bearer\s+(.+)$/i.exec(auth);
  if (!match || !safeEqual(match[1], TOKEN)) {
    return sendJson(res, 401, { error: "Unauthorized" });
  }

  if (req.url === "/health" && req.method === "GET") {
    return sendJson(res, 200, { ok: true, busy });
  }

  if (req.url === "/exit-nodes" && req.method === "GET") {
    return execFile("tailscale", ["status", "--json"], { timeout: 6000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        if (!err) {
          try {
            const nodes = exitNodesFromStatus(JSON.parse(stdout));
            if (nodes) return sendJson(res, 200, { nodes });
          } catch {}
        }
        return sendJson(res, 503, { error: "Host Tailscale unavailable" });
      });
  }

  if (req.url !== "/restart-bot" || req.method !== "POST") {
    return sendJson(res, 404, { error: "Not found" });
  }

  if (busy) {
    return sendJson(res, 409, { error: "Bot restart already in progress." });
  }

  busy = true;
  console.log(`[bot-restart-helper] Recreating microsoft-rewards-script at ${new Date().toISOString()}`);
  execFile(
    "docker",
    [
      "compose",
      "-f",
      path.join(PROJECT_DIR, "compose.yaml"),
      "up",
      "-d",
      "--no-deps",
      "--force-recreate",
      "microsoft-rewards-script",
    ],
    { cwd: PROJECT_DIR, timeout: 60_000, maxBuffer: 2 * 1024 * 1024 },
    (err, stdout, stderr) => {
      busy = false;
      if (err) {
        const msg = (stderr || stdout || err.message || "docker compose failed").trim();
        console.error(`[bot-restart-helper] Failed: ${msg}`);
        return sendJson(res, 500, { error: msg.slice(0, 500) });
      }
      console.log("[bot-restart-helper] microsoft-rewards-script recreated successfully.");
      return sendJson(res, 200, { ok: true, restartedAt: new Date().toISOString() });
    },
  );
});

fs.mkdirSync(path.dirname(SOCKET_PATH), { recursive: true, mode: 0o750 });
try { fs.unlinkSync(SOCKET_PATH); } catch {}

server.listen(SOCKET_PATH, () => {
  try { fs.chmodSync(SOCKET_PATH, 0o660); } catch {}
  console.log(`[bot-restart-helper] Listening on ${SOCKET_PATH}`);
});

function cleanup() {
  server.close(() => {
    try { fs.unlinkSync(SOCKET_PATH); } catch {}
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on("SIGINT", cleanup);
process.on("SIGTERM", cleanup);
