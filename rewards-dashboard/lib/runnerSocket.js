"use strict";
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { createInterface } = require("node:readline");

// Private host socket. The dashboard cannot choose commands, images, mount paths or container names.
function createBroker(runner, slots) {
  const busy = new Map();
  return http.createServer(async (req, res) => {
    let claimed;
    try {
      if (req.method !== "POST" || !["/run", "/cleanup"].includes(req.url)) return res.writeHead(404).end();
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) return res.writeHead(413).end();
        chunks.push(chunk);
      }
      const { id, emails, accounts, config, namespace } = JSON.parse(Buffer.concat(chunks));
      if (
        typeof id !== "string" ||
        !/^[a-zA-Z0-9_-]{8,80}$/.test(id) ||
        !Array.isArray(emails) ||
        !emails.length ||
        emails.some((e) => typeof e !== "string" || !e.includes("@"))
      )
        return res.writeHead(400).end();
      if (busy.has(id)) return res.writeHead(409).end();
      const job = { id, emails, remote: { namespace } };
      if (req.url === "/cleanup") {
        busy.set(id, emails);
        claimed = id;
        const saved = await runner.cleanup(job);
        return res.writeHead(204, { "x-session-saved": saved ? "1" : "0" }).end();
      }
      if (
        !Array.isArray(accounts) ||
        accounts.length !== emails.length ||
        !accounts.every((a) => emails.includes(a.EMAIL.toLowerCase()))
      )
        return res.writeHead(400).end();
      if (
        busy.size >= slots ||
        [...busy.values()].some((assigned) => assigned.some((e) => emails.includes(e)))
      )
        return res.writeHead(409).end();
      busy.set(id, emails);
      claimed = id;
      const abort = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) abort.abort();
      });
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.flushHeaders();
      const ok = await runner.run(
        job,
        accounts,
        config,
        (line) => {
          if (!res.destroyed) res.write(JSON.stringify({ line }) + "\n");
        },
        abort.signal,
      );
      res.end(JSON.stringify({ ok }) + "\n");
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    } finally {
      if (claimed) busy.delete(claimed);
    }
  });
}
class SocketRunner {
  constructor(socketPath) {
    this.socketPath = socketPath;
  }
  call(path, body, signal) {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { socketPath: this.socketPath, path, method: "POST", signal, agent: false },
        (res) => {
          if (res.statusCode >= 300) {
            res.resume();
            reject(Error("Worker refused request"));
          } else resolve(res);
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  }
  async run({ id, emails, remote }, accounts, config, line, signal) {
    const response = await this.call(
      "/run",
      { id, emails, accounts, config, namespace: remote?.namespace },
      signal,
    );
    let result = false;
    for await (const text of createInterface({ input: response })) {
      const frame = JSON.parse(text);
      if (typeof frame.line === "string") line(frame.line);
      if (frame.ok === true) result = true;
    }
    return result;
  }
  async cleanup({ id, emails, remote }) {
    const response = await this.call(
      "/cleanup",
      { id, emails, namespace: remote?.namespace },
      AbortSignal.timeout(30000),
    );
    response.resume();
    return response.headers["x-session-saved"] === "1";
  }
}

if (require.main === module) {
  const { DockerWorker } = require("./dockerWorker");
  const slots = Number(process.env.POOL_SLOTS || 2);
  if (!Number.isInteger(slots) || slots < 1 || slots > 32) throw Error("Invalid POOL_SLOTS");
  const data = path.resolve(process.env.POOL_HOST_DATA);
  const dir = path.join(data, "ipc");
  process.umask(0o077);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const socket = path.join(dir, "runner.sock");
  const broker = createBroker(new DockerWorker(data), slots);
  broker.listen(socket, () => console.log("Worker broker listening on", socket));
}
module.exports = { createBroker, SocketRunner };
