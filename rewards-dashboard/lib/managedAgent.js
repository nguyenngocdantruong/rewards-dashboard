"use strict";
const { normalize } = require("./accountVault");
function agent({ pool, db, endpoint, token, proxyEndpoint, proxyToken, log, request = fetch }) {
  const base = new URL(endpoint);
  if (
    base.protocol !== "https:" &&
    base.origin !== "http://reward-dashboard-back:8084" &&
    !(base.protocol === "http:" && ["localhost", "127.0.0.1", "host.docker.internal"].includes(base.hostname))
  )
    throw Error("Managed cluster needs HTTPS or local Central");
  if (!/^[a-f0-9]{64}$/.test(token)) throw Error("Invalid managed cluster token");
  const remote = { managed: true, endpoint: base.origin };
  let proxies = [],
    polling = false,
    refreshing = false,
    fail = false,
    lastProxy = 0;
  async function post(data) {
    const res = await request(base.origin + "/api/agent", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(3000),
      body: JSON.stringify(data),
    });
    if (!res.ok) throw Error("Central rejected request");
    return res.json();
  }
  async function refresh() {
    if (!proxyEndpoint || !proxyToken || refreshing) return;
    refreshing = true;
    try {
      const res = await request(new URL("/api/inventory", proxyEndpoint), {
        headers: { Authorization: "Bearer " + proxyToken },
        redirect: "error",
        signal: AbortSignal.timeout(2500),
      });
      if (!res.ok) throw Error();
      proxies = (await res.json()).nodes;
      lastProxy = Date.now();
    } catch {
      proxies = [];
    } finally {
      refreshing = false;
    }
  }
  async function poll() {
    if (polling || pool.stopped) return;
    polling = true;
    try {
      const history = db
        .prepare(
          "SELECT email,last_end_at,last_outcome status,last_points balance,last_gained gained FROM accounts WHERE last_outcome='completed' AND last_end_at IS NOT NULL ORDER BY last_end_at DESC LIMIT 500",
        )
        .all()
        .map((x) => ({ ...x, t: Date.parse(x.last_end_at) }))
        .filter((x) => x.t > Date.now() - 86400000);
      const { job, cancel } = await post({
        action: "poll",
        known: [...pool.jobs.keys()],
        slots: pool.slots,
        free: Math.max(0, pool.slots - pool.active().length),
        busy: [...pool.locked],
        history,
        proxies:
          Date.now() - lastProxy < 6000 ? proxies.map(({ id, name, online }) => ({ id, name, online })) : [],
      });
      if (pool.stopped) return;
      for (const i of cancel) {
        const j = pool.jobs.get(i);
        if (j?.remote?.managed && ["queued", "starting", "running"].includes(j.phase)) pool.cancel(i);
      }
      if (job)
        pool.enqueue({
          id: job.id,
          emails: [job.email],
          streamLogs: true,
          remote: { ...remote, namespace: job.namespace, legacyAdmin: job.legacyAdmin },
        });
      fail = false;
    } catch {
      if (!fail) log("warn", "Managed queue unavailable. Check Central URL and cluster key.");
      fail = true;
    } finally {
      polling = false;
    }
  }
  return {
    start() {
      void refresh();
      void poll();
      setInterval(poll, 450).unref();
      setInterval(refresh, 2500).unref();
    },
    poll,
    refresh,
    async local(body) {
      const emails = pool.vault
        .list()
        .filter((a) =>
          Array.isArray(body.selectedIndexes)
            ? body.selectedIndexes.includes(a.index)
            : body.accountIndex != null
              ? a.index === body.accountIndex
              : !body.excludedAccountIndexes?.includes(a.index),
        )
        .map((a) => a.EMAIL);
      try {
        return await post({ action: "local", emails });
      } catch {
        throw Object.assign(Error("Chỉ chạy các tài khoản admin đã chuyển. Kiểm tra hàng đợi ở Central."), {
          statusCode: 409,
        });
      }
    },
    async authorize(job) {
      if (job.remote.endpoint !== base.origin) throw Error("Central changed");
      const { account, proxy, profile: p } = await post({ action: "claim", id: job.id });
      if (account.EMAIL.toLowerCase() !== job.emails[0]) throw Error("Assignment changed");
      if (proxy.startsWith("ts:")) {
        await refresh();
        const node = proxies.find((n) => n.online && proxy.endsWith(":" + n.id));
        if (!node || Date.now() - lastProxy > 6000) throw Error("Proxy offline");
        Object.assign(account, {
          PROXY_HTTP: account.PROXY_HTTP ?? "true",
          PROXY_URL: node.url,
          PROXY_PORT: String(node.port),
        });
      }
      if (proxy !== "direct" && (!account.PROXY_URL || !account.PROXY_PORT)) throw Error("Proxy required");
      const config = pool.vault.read(0);
      const seconds = (value) => {
        const m = /^(\d+)(sec|min|s|m)$/.exec(String(value));
        return m ? Number(m[1]) * (m[2].startsWith("m") ? 60 : 1) : 0;
      };
      const min = seconds(config.accountDelay?.min),
        max = seconds(config.accountDelay?.max);
      job.delay = Math.min(3600, min + Math.floor(Math.random() * Math.max(1, max - min + 1)));
      config.clusters = 1;
      // Central sends notifications. The v4.3.2 validator requires these strings
      // even for disabled providers. Never copy the cluster's webhook secrets.
      config.webhook = {
        webhookLogFilter: {
          enabled: false,
          mode: "whitelist",
          levels: ["warn", "error"],
          keywords: [],
          regexPatterns: [],
        },
        discord: { enabled: false, url: "" },
        ntfy: { enabled: false, url: "" },
        telegram: { enabled: false, botToken: "", chatId: "" },
      };
      if (p.name) {
        Object.assign(config.workers, {
          doDailySet: p.daily,
          doDesktopSearch: p.desktop,
          doMobileSearch: p.mobile,
        });
        config.searchSettings.searchDelay = { min: p.min + "sec", max: p.max + "sec" };
      }
      return { accounts: [normalize(account)], config };
    },
    publish(job, batch) {
      if (job.remote.endpoint !== base.origin) throw Error("Central changed");
      return post({
        action: "report",
        id: job.id,
        ...batch,
        outcome: job.outcome,
        balance: job.balance,
        session: job.session,
        delay: job.delay,
      });
    },
  };
}
module.exports = { agent };
