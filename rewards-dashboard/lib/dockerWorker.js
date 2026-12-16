"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { spawn, execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { createInterface } = require("node:readline");
const { DatabaseSync } = require("node:sqlite");
const { fields } = require("./accountVault");
const exec = promisify(execFile);
const image = "ghcr.io/thenetsky/microsoft-rewards-script:4.3.2";
const app = "/usr/src/microsoft-rewards-script";

// v4.3.2 SessionStore uses two SQLite tables. Only copy assigned rows, including
// metadata. Backups and imports never expose the master file to a worker.
function copySessions(source, dest, emails) {
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dest);
  try {
    fs.chmodSync(dest, 0o600);
    db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS sessions(email TEXT NOT NULL, platform TEXT NOT NULL,
        storage_state TEXT,fingerprint TEXT,updated_at INTEGER NOT NULL,PRIMARY KEY(email,platform));
      CREATE TABLE IF NOT EXISTS account_metadata(email TEXT PRIMARY KEY COLLATE NOCASE,
        resolved_region TEXT,updated_at INTEGER NOT NULL);`);
    if (!fs.existsSync(source)) return;
    const src = new DatabaseSync(source, { readOnly: true });
    try {
      db.exec("BEGIN IMMEDIATE");
      for (const [table, cols] of [
        ["sessions", "email,platform,storage_state,fingerprint,updated_at"],
        ["account_metadata", "email,resolved_region,updated_at"],
      ]) {
        if (!src.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
        const select = src.prepare(`SELECT ${cols} FROM ${table} WHERE email=? COLLATE NOCASE`);
        const put = db.prepare(
          `INSERT OR REPLACE INTO ${table}(${cols}) VALUES(${cols.split(",").map(() => "?")})`,
        );
        for (const email of emails) {
          for (const row of select.all(email)) put.run(...Object.values(row));
        }
      }
      db.exec("COMMIT");
    } finally {
      src.close();
    }
  } finally {
    db.close();
  }
}

// Keep credentials out of process arguments, labels, image layers and Docker inspect.
const bootstrap = `
const fs = require('node:fs');
const {env, config} = JSON.parse(fs.readFileSync(0, 'utf8'));
fs.writeFileSync('config.json',JSON.stringify(config),{mode:0o600});
const child = require('node:child_process').spawnSync(process.execPath,['dist/index.js'],{
  env:{...process.env,...env},stdio:['ignore','inherit','inherit']
});
process.exitCode = child.status ?? 1;
`;
function workerSpec(job, accounts, config, dir) {
  const env = { TZ: process.env.TZ || "UTC", NODE_ENV: "production" };
  accounts.forEach((a, i) => {
    for (const k of fields) if (a[k] != null) env[`ACCOUNT_${i + 1}_${k}`] = a[k];
  });
  const args = [
    "run",
    "--rm",
    "--init",
    "-i",
    "--pull=never",
    "--log-driver=none",
    ...(process.env.POOL_NETWORK ? ["--network", process.env.POOL_NETWORK] : []),
    "--name",
    "rewards-" + job.id,
    "--label",
    "rewards.job=" + job.id,
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    "512",
    "--mount",
    `type=bind,src=${dir},dst=${app}/sessions`,
    "--entrypoint",
    "node",
    image,
    "-e",
    bootstrap,
  ];
  return {
    args,
    input: JSON.stringify({ env, config: { ...config, sessionPath: "sessions", headless: true } }),
  };
}
class DockerWorker {
  constructor(data) {
    this.root = path.resolve(data, "workers");
    this.master = path.join(this.root, "sessions.db");
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
  }
  async remove(job) {
    // A CLI disconnect does not imply that the worker has stopped.
    const { stdout } = await exec("docker", ["ps", "-aq", "--filter", "label=rewards.job=" + job.id], {
      timeout: 10000,
    });
    for (const id of stdout.trim().split(/\s+/).filter(Boolean)) {
      await exec("docker", ["rm", "-f", id], { timeout: 15000 });
    }
  }
  sessionFile(job) {
    const key = job.remote?.namespace;
    if (!key) return this.master;
    if (!/^[a-f0-9-]{36}$/.test(key)) throw Error("Invalid session namespace");
    return path.join(this.root, "managed", key + ".db");
  }
  async cleanup(job) {
    await this.remove(job);
    const dir = path.join(this.root, job.id);
    const file = path.join(dir, "sessions.db");
    let session = false;
    if (fs.existsSync(file)) {
      copySessions(file, this.sessionFile(job), job.emails);
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='sessions'").get())
          session = !!db
            .prepare("SELECT 1 FROM sessions WHERE email=? COLLATE NOCASE AND length(storage_state)>2")
            .get(job.emails[0]);
      } finally {
        db.close();
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
    return session;
  }
  async run(job, accounts, config, line, signal) {
    const dir = path.join(this.root, job.id);
    copySessions(this.sessionFile(job), path.join(dir, "sessions.db"), job.emails);
    const { args, input } = workerSpec(job, accounts, config, dir);
    return new Promise((resolve, reject) => {
      const proc = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
      const stop = () => {
        void this.remove(job).catch(() => {});
        proc.kill();
      };
      signal.addEventListener("abort", stop, { once: true });
      for (const input of [proc.stdout, proc.stderr]) {
        createInterface({ input }).on("line", line);
      }
      proc.on("error", reject);
      proc.once("close", (code) => {
        signal.removeEventListener("abort", stop);
        resolve(code === 0);
      });
      proc.stdin.on("error", () => {});
      proc.stdin.end(input);
    });
  }
}
module.exports = { DockerWorker, workerSpec, copySessions };
