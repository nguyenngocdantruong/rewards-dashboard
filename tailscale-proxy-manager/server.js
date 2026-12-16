"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const { ProxyManager } = require("./lib/proxyManager");
const PORT = Number(process.env.PORT || 8895);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const PUBLIC_DIR = path.join(__dirname, "public");
const inventoryToken = process.env.PROXY_INVENTORY_TOKEN || "";
const PROXY_HOST = process.env.PROXY_HOST || "ts-proxy-manager";
const DEFAULT_ENV_AUTH_KEY = process.env.TS_AUTHKEY || "";
const BOT_RESTART_HELPER_SOCKET = (process.env.BOT_RESTART_HELPER_SOCKET || "").trim();
const BOT_RESTART_HELPER_URL = (process.env.BOT_RESTART_HELPER_URL || "").replace(/\/+$/, "");
const BOT_RESTART_HELPER_TOKEN = process.env.BOT_RESTART_HELPER_TOKEN || "";
const AUTHENTIK_ENFORCE_ADMIN = process.env.AUTHENTIK_ENFORCE_ADMIN === "true";
const AUTHENTIK_ADMIN_GROUP = (process.env.AUTHENTIK_ADMIN_GROUP || "authentik Admins").trim().toLowerCase();

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, "proxies.sqlite"));
db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");

const proxyManager = new ProxyManager(db, {
  dataDir: DATA_DIR,
  proxyHost: PROXY_HOST,
  defaultEnvAuthKey: DEFAULT_ENV_AUTH_KEY,
});

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
};

function securityHeaders() {
  return {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
  };
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    ...securityHeaders(),
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(data),
  });
  res.end(data);
}

function readJsonBody(req, limitBytes = 128_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        req.destroy();
        reject(new Error("Request body too large."));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); }
      catch { reject(new Error("Invalid JSON body.")); }
    });
    req.on("error", reject);
  });
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const host = req.headers["x-forwarded-host"] || req.headers.host || "";
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function extractAuthUser(req) {
  const username = String(req.headers["x-authentik-username"] || "").trim();
  const rawGroups = String(req.headers["x-authentik-groups"] || "");
  const groups = rawGroups
    .split(/[|,]/)
    .map((g) => g.trim())
    .filter(Boolean);
  const isAdmin = groups.some((g) => g.toLowerCase() === AUTHENTIK_ADMIN_GROUP);
  return {
    authenticated: Boolean(username),
    username: username || (AUTHENTIK_ENFORCE_ADMIN ? "" : "local-admin"),
    groups,
    isAdmin: AUTHENTIK_ENFORCE_ADMIN ? Boolean(username && isAdmin) : true,
  };
}

function sendForbiddenPage(res, username) {
  const html = `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>403 — Chỉ dành cho quản trị viên</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0d1117;color:#e6edf3;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:24px}.box{max-width:460px;background:#161b22;border:1px solid #30363d;border-radius:8px;padding:24px}h1{margin:0 0 10px;font-size:18px}p{margin:0 0 16px;color:#8b949e;line-height:1.5;font-size:14px}a{display:inline-block;padding:8px 14px;border-radius:6px;background:#1f6feb;color:#fff;text-decoration:none;font-size:13px;font-weight:600}</style></head><body><div class="box"><h1>Không có quyền truy cập</h1><p>Tài khoản <strong>${String(username || "chưa đăng nhập").replace(/[<>&"]/g, "")}</strong> không thuộc nhóm quản trị viên (<code>authentik Admins</code>). Trang quản lý Proxy &amp; Exit Node chỉ dành cho Admin.</p></div></body></html>`;
  res.writeHead(403, {
    ...securityHeaders(),
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(html);
}

function isRestartHelperConfigured() {
  return Boolean(BOT_RESTART_HELPER_TOKEN && (BOT_RESTART_HELPER_SOCKET || BOT_RESTART_HELPER_URL));
}

function callHostHelper(endpoint, requestedBy) {
  const scan = endpoint === "/exit-nodes";
  const method = scan ? "GET" : "POST";
  const timeout = scan ? 7500 : 65000;
  const payload = scan ? undefined : JSON.stringify({ requestedBy });
  if (BOT_RESTART_HELPER_SOCKET) {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          socketPath: BOT_RESTART_HELPER_SOCKET,
          path: endpoint,
          method,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload || ""),
            Authorization: `Bearer ${BOT_RESTART_HELPER_TOKEN}`,
          },
          timeout,
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            let data = {};
            try { data = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch {}
            resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, data });
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error("Quá thời gian chờ host helper.")));
      req.on("error", reject);
      req.end(payload);
    });
  }
  return fetch(`${BOT_RESTART_HELPER_URL}${endpoint}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${BOT_RESTART_HELPER_TOKEN}`,
    },
    body: payload,
    signal: AbortSignal.timeout(timeout),
  }).then(async (r) => ({ ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) }));
}

async function handleApi(req, res, url, authUser) {
  const { pathname } = url;
  const method = req.method || "GET";

  if (pathname === "/api/state" && method === "GET") {
    await proxyManager.refreshAllStatuses().catch(() => {});
    return sendJson(res, 200, {
      user: { username: authUser.username, isAdmin: authUser.isAdmin },
      settings: proxyManager.getSettingsPublic(),
      nodes: proxyManager.listNodes(),
      accounts:[], pending:{available:false,changes:[]}, nextAccountIndex:1,
    });
  }

  if (pathname === "/api/settings" && method === "PUT") {
    if (!sameOrigin(req)) return sendJson(res, 403, { error: "Origin bị từ chối." });
    try {
      const body = await readJsonBody(req);
      if (body.clearDefaultAuthKey) {
        proxyManager.setDefaultAuthKey("");
      } else if (typeof body.defaultAuthKey === "string") {
        proxyManager.setDefaultAuthKey(body.defaultAuthKey);
      }
      return sendJson(res, 200, { ok: true, settings: proxyManager.getSettingsPublic() });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  if (pathname === "/api/tailnet/exit-nodes" && method === "GET") {
    const host = isRestartHelperConfigured()
      ? callHostHelper("/exit-nodes").then(r => r.ok ? r.data.nodes : null).catch(() => null)
      : null;
    const result = await proxyManager.discoverExitNodes(host);
    return sendJson(res, 200, result);
  }

  if (pathname === "/api/nodes" && method === "GET") {
    await proxyManager.refreshAllStatuses().catch(() => {});
    return sendJson(res, 200, { nodes: proxyManager.listNodes() });
  }

  if (pathname === "/api/nodes" && method === "POST") {
    if (!sameOrigin(req)) return sendJson(res, 403, { error: "Origin bị từ chối." });
    try {
      const body = await readJsonBody(req);
      const node = await proxyManager.createNode(body);
      return sendJson(res, 201, { ok: true, node });
    } catch (err) {
      return sendJson(res, err.statusCode || 400, { error: err.message });
    }
  }

  const nodeActionMatch = pathname.match(/^\/api\/nodes\/([^/]+)\/(test|reconnect)$/);
  if (nodeActionMatch && method === "POST") {
    if (!sameOrigin(req)) return sendJson(res, 403, { error: "Origin bị từ chối." });
    const id = decodeURIComponent(nodeActionMatch[1]);
    const action = nodeActionMatch[2];
    try {
      if (action === "test") {
        const result = await proxyManager.testNodeProxy(id);
        return sendJson(res, 200, result);
      }
      await proxyManager.ensureNodeStarted(id);
      await proxyManager.refreshNodeStatus(id);
      return sendJson(res, 200, { ok: true, node: proxyManager.getNode(id) });
    } catch (err) {
      return sendJson(res, err.statusCode || 400, { error: err.message });
    }
  }

  const nodeIdMatch = pathname.match(/^\/api\/nodes\/([^/]+)$/);
  if (nodeIdMatch && (method === "PUT" || method === "DELETE")) {
    if (!sameOrigin(req)) return sendJson(res, 403, { error: "Origin bị từ chối." });
    const id = decodeURIComponent(nodeIdMatch[1]);
    try {
      if (method === "PUT") {
        const body = await readJsonBody(req);
        const node = await proxyManager.updateNode(id, body);
        return sendJson(res, 200, { ok: true, node });
      }
      const deleted = await proxyManager.deleteNode(id);
      return sendJson(res, 200, deleted);
    } catch (err) {
      return sendJson(res, err.statusCode || 400, { error: err.message });
    }
  }

  return sendJson(res,404,{error:"Not found."});
}

function serveStatic(res, pathname) {
  const rel = pathname === "/" ? "/index.html" : pathname;
  const resolved = path.resolve(PUBLIC_DIR, `.${rel}`);
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403, securityHeaders());
    return res.end("Forbidden");
  }
  fs.readFile(resolved, (err, data) => {
    if (err) {
      res.writeHead(404, { ...securityHeaders(), "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Not found");
    }
    res.writeHead(200, {
      ...securityHeaders(),
      "Content-Type": MIME[path.extname(resolved)] || "application/octet-stream",
      "Cache-Control": "no-store",
    });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  const { pathname } = url;

  if (pathname === "/api/health" && req.method === "GET") {
    return sendJson(res, 200, { ok: true });
  }

  if (pathname==="/api/inventory" && req.method==="GET"){
    if(inventoryToken.length<32 || req.headers.authorization!=="Bearer "+inventoryToken)
      return sendJson(res,401,{error:"Invalid inventory token"});
    const nodes=proxyManager.listNodes().map(n=>({
      id:n.id,name:n.name,url:n.proxyUrl,port:n.proxyPort,
      online:!!(n.enabled && n.runtime.state==="running" && n.runtime.exitNodeOnline && n.runtime.exitNodeActive)
    }));
    return sendJson(res,200,{nodes});
  }
  const authUser = extractAuthUser(req);
  if (!authUser.isAdmin) {
    if (pathname.startsWith("/api/")) {
      return sendJson(res, 403, {
        error: "Chỉ quản trị viên (authentik Admins) mới có quyền truy cập.",
      });
    }
    return sendForbiddenPage(res, authUser.username);
  }

  if (pathname.startsWith("/api/")) {
    return handleApi(req, res, url, authUser).catch((err) => {
      console.error("[api error]", err);
      if (!res.headersSent) sendJson(res, 500, { error: err.message || "Internal error" });
    });
  }

  return serveStatic(res, pathname);
});

const statusPollTimer = setInterval(() => {
  void proxyManager.refreshAllStatuses();
}, 15_000);
if (statusPollTimer.unref) statusPollTimer.unref();

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[ts-proxy-manager] listening on :${PORT} (admin guard: ${AUTHENTIK_ENFORCE_ADMIN ? "on" : "off"})`);

  void proxyManager.startAllEnabled();
});

async function shutdown() {
  console.log("[ts-proxy-manager] shutting down...");
  clearInterval(statusPollTimer);
  await proxyManager.stopAll();
  db.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 4000).unref();
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
