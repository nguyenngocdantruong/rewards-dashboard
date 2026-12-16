"use strict";

const { exitNodesFromStatus } = require("./exitNodes");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const { spawn, execFile } = require("node:child_process");

const PORT_MIN = 10551;
const PORT_MAX = 10999;

function execFileAsync(bin, args, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const error = new Error((stderr || stdout || err.message || "Command failed").trim());
        error.code = err.code;
        error.stdout = stdout;
        error.stderr = stderr;
        return reject(error);
      }
      resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

function sanitizeHostname(raw, fallbackPort) {
  const cleaned = String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || `rewards-px-${fallbackPort}`;
}

function validExitNode(value) {
  const str = String(value || "").trim();
  if (!str) return true; // optional (allows joining first to inspect tailnet)
  return /^[A-Za-z0-9.:_-]{2,120}$/.test(str);
}

function normalizeAuthKey(value) {
  const key = String(value || "").trim();
  if (key && !/^tskey-auth-[A-Za-z0-9_-]+$/.test(key)) {
    throw new Error("Invalid TS_AUTHKEY format");
  }
  return key;
}

function maskSecret(val) {
  const str = String(val || "").trim();
  if (!str) return "";
  if (str.length <= 12) return "••••••••";
  return `${str.slice(0, 10)}••••${str.slice(-4)}`;
}

class ProxyManager {
  constructor(db, {
    dataDir,
    proxyHost = "ts-proxy-manager",
    defaultEnvAuthKey = "",
    tailscaleBin = "tailscale",
    tailscaledBin = "tailscaled",
    dryRun = false,
    log = console.log,
  }) {
    this.db = db;
    this.dataDir = dataDir;
    this.nodesDir = path.join(dataDir, "nodes");
    this.proxyHost = proxyHost;
    this.defaultEnvAuthKey = String(defaultEnvAuthKey || "").trim();
    this.tailscaleBin = tailscaleBin;
    this.tailscaledBin = tailscaledBin;
    this.dryRun = Boolean(dryRun);
    this.log = log;

    fs.mkdirSync(this.nodesDir, { recursive: true });

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS proxy_nodes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        hostname TEXT NOT NULL,
        exit_node TEXT NOT NULL DEFAULT '',
        port INTEGER UNIQUE NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        auth_key TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
    `);

    this._getSettingStmt = db.prepare("SELECT value FROM settings WHERE key = ?");
    this._setSettingStmt = db.prepare(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    );
    this._listNodesStmt = db.prepare(`SELECT id, name, hostname, exit_node AS exitNode, port, enabled,
      auth_key AS authKey, notes, created_at AS createdAt, updated_at AS updatedAt
      FROM proxy_nodes ORDER BY port ASC`);
    this._getNodeStmt = db.prepare(`SELECT id, name, hostname, exit_node AS exitNode, port, enabled,
      auth_key AS authKey, notes, created_at AS createdAt, updated_at AS updatedAt
      FROM proxy_nodes WHERE id = ?`);
    this._portExistsStmt = db.prepare("SELECT id FROM proxy_nodes WHERE port = ? AND id != ? LIMIT 1");
    this._insertNodeStmt = db.prepare(`INSERT INTO proxy_nodes
      (id, name, hostname, exit_node, port, enabled, auth_key, notes, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    this._updateNodeStmt = db.prepare(`UPDATE proxy_nodes
      SET name = ?, hostname = ?, exit_node = ?, port = ?, enabled = ?, auth_key = ?, notes = ?, updated_at = ?
      WHERE id = ?`);
    this._deleteNodeStmt = db.prepare("DELETE FROM proxy_nodes WHERE id = ?");

    // Runtime state per node id
    this.runtimes = new Map();
    this.shuttingDown = false;
  }

  getSetting(key) {
    const row = this._getSettingStmt.get(key);
    return row ? row.value : "";
  }

  setSetting(key, value) {
    this._setSettingStmt.run(key, String(value ?? ""));
  }

  getDefaultAuthKey() {
    return (this.getSetting("default_auth_key") || this.defaultEnvAuthKey || "").trim();
  }

  setDefaultAuthKey(key) {
    this.setSetting("default_auth_key", normalizeAuthKey(key));
  }

  getSettingsPublic() {
    const stored = this.getSetting("default_auth_key").trim();
    const effective = stored || this.defaultEnvAuthKey;
    return {
      proxyHost: this.proxyHost,
      hasDefaultAuthKey: Boolean(effective),
      authKeySource: stored ? "ui" : (this.defaultEnvAuthKey ? "env" : "none"),
      maskedAuthKey: maskSecret(effective),
    };
  }

  allocateNextPort() {
    const used = new Set(this._listNodesStmt.all().map((n) => n.port));
    for (let p = PORT_MIN; p <= PORT_MAX; p += 1) {
      if (!used.has(p)) return p;
    }
    throw new Error(`Hết cổng khả dụng trong dải ${PORT_MIN}–${PORT_MAX}.`);
  }

  _socketPath(id) {
    return `/tmp/ts-${id}.sock`;
  }

  _stateFilePath(id) {
    const dir = path.join(this.nodesDir, id);
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, "tailscaled.state");
  }

  _getRuntime(id) {
    let rt = this.runtimes.get(id);
    if (!rt) {
      rt = {
        proc: null,
        state: "stopped", // stopped | starting | needs_login | running | error
        backendState: null,
        selfIp: null,
        authUrl: null,
        exitNodeActive: false,
        exitNodeOnline: null,
        exitNodeName: null,
        lastError: null,
        lastTest: null,
        reconciling: false,
      };
      this.runtimes.set(id, rt);
    }
    return rt;
  }

  _serializeNode(row) {
    const rt = this._getRuntime(row.id);
    return {
      id: row.id,
      name: row.name,
      hostname: row.hostname,
      exitNode: row.exitNode,
      port: row.port,
      enabled: Boolean(row.enabled),
      hasCustomAuthKey: Boolean(row.authKey),
      notes: row.notes || "",
      proxyUrl: `http://${this.proxyHost}`,
      proxyPort: String(row.port),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      runtime: {
        state: row.enabled ? rt.state : "stopped",
        backendState: rt.backendState,
        selfIp: rt.selfIp,
        authUrl: rt.authUrl,
        exitNodeActive: rt.exitNodeActive,
        exitNodeOnline: rt.exitNodeOnline,
        exitNodeName: rt.exitNodeName,
        lastError: rt.lastError,
        lastTest: rt.lastTest,
      },
    };
  }

  listNodes() {
    return this._listNodesStmt.all().map((row) => this._serializeNode(row));
  }

  getNode(id) {
    const row = this._getNodeStmt.get(id);
    return row ? this._serializeNode(row) : null;
  }

  async startAllEnabled() {
    if (this.dryRun) return;
    const rows = this._listNodesStmt.all();
    for (const row of rows) {
      if (row.enabled) {
        void this.ensureNodeStarted(row.id);
      }
    }
  }

  async stopAll() {
    this.shuttingDown = true;
    const ids = [...this.runtimes.keys()];
    await Promise.all(ids.map((id) => this._stopProcess(id)));
  }

  async createNode(input) {
    const name = String(input.name || "").trim().slice(0, 80);
    if (!name) throw new Error("Vui lòng nhập tên gợi nhớ cho Exit Node.");
    const exitNode = String(input.exitNode || "").trim();
    if (!validExitNode(exitNode)) {
      throw new Error("Exit Node IP/hostname không hợp lệ.");
    }
    const port = input.port != null && String(input.port).trim() !== ""
      ? Number(input.port)
      : this.allocateNextPort();
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new Error("Cổng proxy phải là số nguyên từ 1024 đến 65535.");
    }
    if (this._portExistsStmt.get(port, "")) {
      const err = new Error(`Cổng ${port} đã được sử dụng bởi proxy node khác.`);
      err.statusCode = 409;
      throw err;
    }

    const id = `px_${crypto.randomBytes(4).toString("hex")}`;
    const hostname = sanitizeHostname(input.hostname || `rewards-px-${port}`, port);
    const enabled = input.enabled !== false;
    const authKey = normalizeAuthKey(input.authKey);
    const notes = String(input.notes || "").trim().slice(0, 240);
    const nowIso = new Date().toISOString();

    this._insertNodeStmt.run(
      id,
      name,
      hostname,
      exitNode,
      port,
      enabled ? 1 : 0,
      authKey,
      notes,
      nowIso,
      nowIso,
    );

    if (enabled && !this.dryRun) {
      void this.ensureNodeStarted(id);
    }
    return this.getNode(id);
  }

  async updateNode(id, input) {
    const prev = this._getNodeStmt.get(id);
    if (!prev) {
      const err = new Error("Không tìm thấy proxy node.");
      err.statusCode = 404;
      throw err;
    }

    const name = input.name !== undefined ? String(input.name).trim().slice(0, 80) : prev.name;
    if (!name) throw new Error("Tên gợi nhớ không được để trống.");

    const exitNode = input.exitNode !== undefined ? String(input.exitNode).trim() : prev.exitNode;
    if (!validExitNode(exitNode)) throw new Error("Exit Node IP/hostname không hợp lệ.");

    const port = input.port !== undefined && String(input.port).trim() !== ""
      ? Number(input.port)
      : prev.port;
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new Error("Cổng proxy phải là số nguyên từ 1024 đến 65535.");
    }
    if (this._portExistsStmt.get(port, id)) {
      const err = new Error(`Cổng ${port} đã được sử dụng bởi proxy node khác.`);
      err.statusCode = 409;
      throw err;
    }

    const hostname = input.hostname !== undefined
      ? sanitizeHostname(input.hostname, port)
      : prev.hostname;
    const enabled = input.enabled !== undefined ? Boolean(input.enabled) : Boolean(prev.enabled);
    const authKey = input.clearAuthKey
      ? ""
      : (input.authKey !== undefined && String(input.authKey).trim() !== ""
        ? normalizeAuthKey(input.authKey)
        : prev.authKey);
    const notes = input.notes !== undefined ? String(input.notes).trim().slice(0, 240) : prev.notes;
    const nowIso = new Date().toISOString();

    this._updateNodeStmt.run(
      name,
      hostname,
      exitNode,
      port,
      enabled ? 1 : 0,
      authKey,
      notes,
      nowIso,
      id,
    );

    if (!this.dryRun) {
      const portChanged = port !== prev.port;
      if (!enabled) {
        await this._stopProcess(id);
      } else if (portChanged || !this._getRuntime(id).proc) {
        await this._stopProcess(id);
        void this.ensureNodeStarted(id);
      } else {
        // Live update exit node / hostname with zero restart!
        await this.applyLiveConfig(id);
      }
    }
    return this.getNode(id);
  }

  async deleteNode(id) {
    const prev = this._getNodeStmt.get(id);
    if (!prev) {
      const err = new Error("Không tìm thấy proxy node.");
      err.statusCode = 404;
      throw err;
    }

    if (!this.dryRun) {
      const sock = this._socketPath(id);
      if (fs.existsSync(sock)) {
        // Best-effort logout so Tailscale Admin doesn't accumulate stale devices
        try {
          await execFileAsync(this.tailscaleBin, [`--socket=${sock}`, "logout"], 5000);
        } catch {}
      }
      await this._stopProcess(id);
    }

    this._deleteNodeStmt.run(id);
    this.runtimes.delete(id);
    try { fs.rmSync(path.join(this.nodesDir, id), { recursive: true, force: true }); } catch {}
    try { fs.unlinkSync(this._socketPath(id)); } catch {}
    return { deleted: true, id };
  }

  async _stopProcess(id) {
    const rt = this._getRuntime(id);
    const proc = rt.proc;
    rt.proc = null;
    rt.state = "stopped";
    rt.exitNodeActive = false;
    rt.authUrl = null;
    if (!proc || proc.killed) return;
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { proc.kill("SIGKILL"); } catch {}
        resolve();
      }, 4000);
      proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try { proc.kill("SIGTERM"); } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }

  async _waitForSocket(sockPath, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (fs.existsSync(sockPath)) return true;
      await new Promise((r) => setTimeout(r, 150));
    }
    return false;
  }

  async ensureNodeStarted(id) {
    const row = this._getNodeStmt.get(id);
    if (!row || !row.enabled || this.dryRun || this.shuttingDown) return;
    const rt = this._getRuntime(id);
    if (rt.reconciling) return;
    rt.reconciling = true;
    rt.lastError = null;

    try {
      const sock = this._socketPath(id);
      const stateFile = this._stateFilePath(id);

      if (!rt.proc) {
        try { fs.unlinkSync(sock); } catch {}
        rt.state = "starting";
        const proc = spawn(
          this.tailscaledBin,
          [
            "--tun=userspace-networking",
            `--state=${stateFile}`,
            `--socket=${sock}`,
            `--outbound-http-proxy-listen=0.0.0.0:${row.port}`,
            "--port=0",
            "--no-logs-no-support",
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        rt.proc = proc;

        proc.stderr.on("data", (chunk) => {
          const line = String(chunk || "").trim();
          if (line && /error|failed|fatal/i.test(line)) {
            rt.lastError = line.slice(0, 240);
          }
        });

        proc.on("exit", (code, sig) => {
          if (rt.proc === proc) {
            rt.proc = null;
            if (!this.shuttingDown) {
              const latest = this._getNodeStmt.get(id);
              if (latest && latest.enabled) {
                rt.state = "error";
                rt.lastError = `tailscaled exited (${sig || code})`;
                setTimeout(() => void this.ensureNodeStarted(id), 5000).unref();
              } else {
                rt.state = "stopped";
              }
            }
          }
        });

        const ready = await this._waitForSocket(sock, 8000);
        if (!ready) {
          rt.state = "error";
          rt.lastError = "tailscaled socket không khởi tạo kịp trong 8 giây.";
          return;
        }
      }

      await this._bringUpTailscale(row, rt);
    } catch (err) {
      rt.state = "error";
      rt.lastError = err.message || "Không thể khởi chạy node Tailscale.";
    } finally {
      rt.reconciling = false;
    }
  }

  async _bringUpTailscale(row, rt) {
    const sock = this._socketPath(row.id);
    const statusBefore = await this._readStatusJson(sock).catch(() => null);
    const needsAuth = !statusBefore || statusBefore.BackendState === "NeedsLogin" || statusBefore.BackendState === "NoState";
    const authKey = (row.authKey || this.getDefaultAuthKey()).trim();

    const upArgs = [
      `--socket=${sock}`,
      "up",
      `--hostname=${row.hostname}`,
      "--accept-dns=false",
      "--exit-node-allow-lan-access=false",
      `--exit-node=${row.exitNode || ""}`,
      "--timeout=12s",
    ];
    if (needsAuth && authKey) {
      upArgs.push(`--auth-key=${authKey}`);
    }

    try {
      await execFileAsync(this.tailscaleBin, upArgs, 15000);
    } catch (err) {
      // If no auth key was supplied, `tailscale up` prints the login URL and times out — that's expected!
      const combined = `${err.stdout || ""}\n${err.stderr || ""}\n${err.message || ""}`;
      const urlMatch = combined.match(/https:\/\/login\.tailscale\.com\/[^\s]+/);
      if (urlMatch) {
        rt.state = "needs_login";
        rt.authUrl = urlMatch[0];
        rt.lastError = null;
        return;
      }
      // Re-check status before declaring error
      const afterErrStatus = await this._readStatusJson(sock).catch(() => null);
      if (afterErrStatus?.AuthURL) {
        rt.state = "needs_login";
        rt.authUrl = afterErrStatus.AuthURL;
        rt.lastError = null;
        return;
      }
      rt.state = "error";
      const message = err.message || "tailscale up failed";
      rt.lastError = (authKey ? message.replaceAll(authKey, "[redacted]") : message).slice(0, 260);
      return;
    }

    await this.refreshNodeStatus(row.id);
  }

  async applyLiveConfig(id) {
    const row = this._getNodeStmt.get(id);
    if (!row || !row.enabled || this.dryRun) return;
    const rt = this._getRuntime(id);
    const sock = this._socketPath(id);
    if (!fs.existsSync(sock)) {
      await this.ensureNodeStarted(id);
      return;
    }
    try {
      await execFileAsync(
        this.tailscaleBin,
        [
          `--socket=${sock}`,
          "set",
          `--hostname=${row.hostname}`,
          "--exit-node-allow-lan-access=false",
          `--exit-node=${row.exitNode || ""}`,
        ],
        10000,
      );
      rt.lastError = null;
      await this.refreshNodeStatus(id);
    } catch (err) {
      rt.lastError = (err.message || "Không thể áp dụng Exit Node mới.").slice(0, 260);
      await this._bringUpTailscale(row, rt);
    }
  }

  async _readStatusJson(sock) {
    const { stdout } = await execFileAsync(this.tailscaleBin, [`--socket=${sock}`, "status", "--json"], 6000);
    return JSON.parse(stdout);
  }

  async refreshNodeStatus(id) {
    const row = this._getNodeStmt.get(id);
    if (!row || !row.enabled || this.dryRun) return null;
    const rt = this._getRuntime(id);
    const sock = this._socketPath(id);
    if (!fs.existsSync(sock)) return null;

    try {
      const st = await this._readStatusJson(sock);
      rt.backendState = st.BackendState || null;
      rt.selfIp = Array.isArray(st.TailscaleIPs) && st.TailscaleIPs.length ? st.TailscaleIPs[0] : null;
      rt.authUrl = st.AuthURL || null;

      if (st.BackendState === "Running") {
        rt.state = "running";
        rt.lastError = null;
      } else if (st.BackendState === "NeedsLogin") {
        rt.state = "needs_login";
      } else if (st.BackendState === "Starting") {
        rt.state = "starting";
      } else {
        rt.state = "error";
      }

      // Inspect active exit node peer status
      let exitPeer = null;
      if (st.Peer && typeof st.Peer === "object") {
        for (const peer of Object.values(st.Peer)) {
          if (peer.ExitNode) {
            exitPeer = peer;
            break;
          }
          if (row.exitNode && Array.isArray(peer.TailscaleIPs) && peer.TailscaleIPs.includes(row.exitNode)) {
            exitPeer = peer;
          }
        }
      }
      rt.exitNodeActive = Boolean(exitPeer && exitPeer.ExitNode);
      rt.exitNodeOnline = exitPeer ? Boolean(exitPeer.Online) : null;
      rt.exitNodeName = exitPeer ? (exitPeer.HostName || exitPeer.DNSName || null) : null;
      return st;
    } catch (err) {
      rt.lastError = (err.message || "Không đọc được trạng thái tailscale.").slice(0, 240);
      return null;
    }
  }

  async refreshAllStatuses() {
    if (this.dryRun) return;
    const rows = this._listNodesStmt.all();
    await Promise.all(rows.filter((r) => r.enabled).map((r) => this.refreshNodeStatus(r.id)));
  }

  async discoverExitNodes(hostScan = null) {
    const rows = this.dryRun ? [] : this._listNodesStmt.all().filter(row => row.enabled);
    const scans = rows.map(async row => {
      const sock = this._socketPath(row.id);
      if (!fs.existsSync(sock)) return null;
      return this._readStatusJson(sock).then(exitNodesFromStatus).catch(() => null);
    });
    const results = await Promise.all([...scans, hostScan]);
    const unique = new Map();
    let source = null;
    for (const [index, nodes] of results.entries()) {
      if (!Array.isArray(nodes)) continue;
      source ??= rows[index]?.name || "host";
      for (const node of nodes) {
        if (!unique.has(node.ip) || node.online) unique.set(node.ip, node);
      }
    }
    const nodes = [...unique.values()].sort((a, b) =>
      Number(b.online) - Number(a.online) || a.hostName.localeCompare(b.hostName));
    return { nodes, source };
  }

  async testNodeProxy(id) {
    const row = this._getNodeStmt.get(id);
    if (!row) {
      const err = new Error("Không tìm thấy proxy node.");
      err.statusCode = 404;
      throw err;
    }
    const rt = this._getRuntime(id);
    if (!row.enabled) {
      throw new Error("Proxy node đang tắt. Hãy bật lên trước khi kiểm tra.");
    }

    const startedAt = Date.now();
    const result = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: row.port,
          method: "GET",
          path: "http://ip-api.com/json/?fields=status,country,countryCode,city,isp,query",
          headers: {
            Host: "ip-api.com",
            "User-Agent": "tailscale-proxy-manager/1.0",
          },
          timeout: 12000,
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            if (res.statusCode < 200 || res.statusCode >= 300) {
              return reject(new Error(`Proxy trả về HTTP ${res.statusCode}`));
            }
            try {
              const parsed = JSON.parse(raw);
              resolve({
                ok: true,
                ip: parsed.query || "",
                country: parsed.country || "",
                countryCode: parsed.countryCode || "",
                city: parsed.city || "",
                isp: parsed.isp || "",
                latencyMs: Date.now() - startedAt,
                checkedAt: new Date().toISOString(),
              });
            } catch {
              reject(new Error("Phản hồi kiểm tra IP không hợp lệ."));
            }
          });
        },
      );
      req.on("timeout", () => {
        req.destroy(new Error("Quá thời gian kết nối (12s) — kiểm tra Exit Node có đang online không."));
      });
      req.on("error", (err) => {
        reject(new Error(err.message || "Không thể kết nối qua proxy."));
      });
      req.end();
    });

    rt.lastTest = result;
    return result;
  }
}

module.exports = { ProxyManager, sanitizeHostname, validExitNode, maskSecret };
