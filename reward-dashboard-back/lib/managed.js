"use strict";
const crypto = require("node:crypto");
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const id = () => crypto.randomUUID();
const hash = (text) => crypto.createHash("sha256").update(text).digest("hex");
const day = 86400000;
const localTime = (ms) => new Date(ms + 7 * 3600000).toISOString();
const date = (ms) => localTime(ms).slice(0, 10);
const defaults = {
  manual: 4,
  runs: 1,
  workers: 1,
  accounts: 20,
  proxies: 5,
  vip: [],
  direct: [],
  grants: [],
};
const live = "('waiting','running','paused','draining','stopping')";
function check(ok, message = "Dữ liệu không hợp lệ", statusCode = 400) {
  if (!ok) throw Object.assign(new Error(message), { statusCode });
}
function field(x, max = 100) {
  check(typeof x === "string" && x.trim() && x.length <= max && !/[\r\n\0]/.test(x));
  return x.trim();
}
function integer(x, min = 0, max = 500) {
  check(Number.isInteger(x) && x >= min && x <= max);
  return x;
}
function list(xs) {
  check(Array.isArray(xs) && xs.length <= 500);
  return [...new Set(xs.map((x) => field(x, 160)))];
}
function vaultKey(dir) {
  const file = path.join(dir, "managed.key");
  if (process.env.CENTRAL_VAULT_KEY) {
    check(/^[a-f0-9]{64}$/i.test(process.env.CENTRAL_VAULT_KEY), "Invalid CENTRAL_VAULT_KEY");
    return Buffer.from(process.env.CENTRAL_VAULT_KEY, "hex");
  }
  if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32), { flag: "wx", mode: 0o600 });
  return fs.readFileSync(file);
}
// Only allow public IPv4 literals. Keep private Docker / tailnet destinations admin-controlled.
function personal(b) {
  const host = field(b.host);
  const [a, c, d] = host.split(".").map(Number);
  check(
    net.isIPv4(host) &&
      a > 0 &&
      a < 224 &&
      a !== 10 &&
      a !== 127 &&
      !(a === 169 && c === 254) &&
      !(a === 172 && c >= 16 && c <= 31) &&
      !(a === 192 && [0, 168].includes(c)) &&
      !(a === 100 && c >= 64 && c <= 127) &&
      !(a === 198 && [18, 19].includes(c)) &&
      !(a === 203 && c === 0 && d === 113),
    "Cần địa chỉ IPv4 công cộng của proxy.",
  );
  check(!!b.username === !!b.password, "Cần cả tên đăng nhập và mật khẩu proxy");
  return {
    PROXY_URL: "http://" + host,
    PROXY_HTTP: "true",
    PROXY_PORT: String(integer(b.port, 1, 65535)),
    ...(b.username ? { PROXY_USERNAME: field(b.username), PROXY_PASSWORD: field(b.password, 512) } : {}),
  };
}
function profile(b) {
  const min = integer(b.min, 1, 3600),
    max = integer(b.max, min, 3600);
  const legacy = !Object.hasOwn(b, "delayMin") && !Object.hasOwn(b, "delayMax");
  const delayMin = integer(legacy ? b.delay : b.delayMin, 0, 3600);
  const delayMax = integer(legacy ? b.delay : b.delayMax, 0, 3600);
  check(delayMax >= delayMin, "Thời gian chờ tối đa giữa hai tài khoản phải bằng hoặc lớn hơn tối thiểu.");
  return {
    name: field(b.name),
    min,
    max,
    delayMin,
    delayMax,
    desktop: !!b.desktop,
    mobile: !!b.mobile,
    daily: !!b.daily,
  };
}
// A Run freezes its profile at launch. Old snapshots store a single delay.
function accountDelay(config, fallback) {
  if (config.delayMin == null) return config.delay ?? integer(fallback ?? 0, 0, 3600);
  return crypto.randomInt(config.delayMin, config.delayMax + 1);
}
function createManaged({ db, key, now = Date.now, notify = () => {}, send = fetch }) {
  check(key.length === 32, "Invalid vault key");
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const put = (sql, ...args) => db.prepare(sql).run(...args);
  function transaction(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  function seal(context, object) {
    const iv = crypto.randomBytes(12),
      enc = crypto.createCipheriv("aes-256-gcm", key, iv);
    enc.setAAD(Buffer.from(context));
    const data = Buffer.concat([enc.update(JSON.stringify(object)), enc.final()]);
    return Buffer.concat([iv, enc.getAuthTag(), data]);
  }
  function open(context, data) {
    const dec = crypto.createDecipheriv("aes-256-gcm", key, data.slice(0, 12));
    dec.setAAD(Buffer.from(context));
    dec.setAuthTag(data.slice(12, 28));
    return JSON.parse(Buffer.concat([dec.update(data.slice(28)), dec.final()]));
  }
  db.exec(`
 CREATE TABLE IF NOT EXISTS mc_meta(k TEXT PRIMARY KEY,v BLOB);
 CREATE TABLE IF NOT EXISTS mc_policy(uid TEXT PRIMARY KEY,status TEXT,limits TEXT,telegram BLOB,schedule TEXT,lastDay TEXT);
 CREATE TABLE IF NOT EXISTS mc_clusters(id TEXT PRIMARY KEY,name TEXT,token TEXT UNIQUE,vip INTEGER,priority INTEGER,maintenance INTEGER);
 CREATE TABLE IF NOT EXISTS mc_accounts(id TEXT PRIMARY KEY,uid TEXT,email TEXT UNIQUE COLLATE NOCASE,secret BLOB,proxy TEXT,grp TEXT,home TEXT,legacy INTEGER DEFAULT 0,points INTEGER);
 CREATE TABLE IF NOT EXISTS mc_proxies(id TEXT PRIMARY KEY,uid TEXT,name TEXT,secret BLOB);
 CREATE TABLE IF NOT EXISTS mc_profiles(id TEXT PRIMARY KEY,uid TEXT,config TEXT);
 CREATE TABLE IF NOT EXISTS mc_runs(id TEXT PRIMARY KEY,uid TEXT,kind TEXT,day TEXT,created INTEGER,state TEXT,config TEXT,ready INTEGER,ended INTEGER);
 CREATE INDEX IF NOT EXISTS mc_daily ON mc_runs(uid,day,kind);
 CREATE UNIQUE INDEX IF NOT EXISTS mc_cron ON mc_runs(uid,day) WHERE kind='auto';
 CREATE TABLE IF NOT EXISTS mc_tasks(id TEXT PRIMARY KEY,run TEXT,account TEXT,cluster TEXT,state TEXT,started INTEGER,ended INTEGER,gained INTEGER,seq INTEGER DEFAULT 0);
 CREATE INDEX IF NOT EXISTS mc_work ON mc_tasks(run,state);
 CREATE INDEX IF NOT EXISTS mc_done ON mc_tasks(account,ended);
 CREATE TABLE IF NOT EXISTS mc_logs(id INTEGER PRIMARY KEY AUTOINCREMENT,run TEXT,task TEXT,t INTEGER,level TEXT,message TEXT);
 CREATE INDEX IF NOT EXISTS mc_lines ON mc_logs(run,id);
 CREATE TABLE IF NOT EXISTS mc_points(account TEXT,t INTEGER,balance INTEGER,gained INTEGER,PRIMARY KEY(account,t));
 CREATE TABLE IF NOT EXISTS mc_audit(t INTEGER,actor TEXT,action TEXT,target TEXT);
 `);
  const verifier = get("SELECT v FROM mc_meta WHERE k='verifier'");
  if (verifier) open("verifier", verifier.v);
  else put("INSERT INTO mc_meta VALUES('verifier',?)", seal("verifier", true));
  const nodes = new Map();
  function audit(actor, action, target) {
    put("INSERT INTO mc_audit VALUES(?,?,?,?)", now(), actor, action, target);
  }
  function policy(uid) {
    const row = get("SELECT status,limits FROM mc_policy WHERE uid=?", uid);
    return {
      uid,
      status: uid === "admin" ? "active" : row?.status || "pending",
      ...defaults,
      ...JSON.parse(row?.limits || "{}"),
    };
  }
  function savePolicy(uid, p) {
    check(uid !== "admin" && get("SELECT 1 FROM users WHERE id=?", uid));
    check(["active", "pending", "suspended", "rejected"].includes(p.status));
    const limits = {};
    for (const k of Object.keys(defaults))
      limits[k] = Array.isArray(defaults[k]) ? list(p[k] || []) : integer(p[k] ?? defaults[k], 0, 500);
    put(
      "INSERT INTO mc_policy(uid,status,limits) VALUES(?,?,?) ON CONFLICT(uid) DO UPDATE SET status=excluded.status,limits=excluded.limits",
      uid,
      p.status,
      JSON.stringify(limits),
    );
    revoke();
  }
  function maintenance() {
    return !!get("SELECT 1 FROM mc_meta WHERE k='maintenance'");
  }
  function clusters() {
    return all("SELECT id,name,vip,priority,maintenance FROM mc_clusters ORDER BY priority DESC,name").map(
      (c) => {
        const n = nodes.get(c.id);
        return {
          ...c,
          online: !!n && now() - n.time < 6000,
          slots: n?.slots || 0,
          free: n?.free || 0,
          proxies: n?.proxies || [],
        };
      },
    );
  }
  function allowed(p, c) {
    return p.uid === "admin" || !c.vip || p.vip.includes(c.id);
  }
  function access(p, a, c) {
    if (!c || !allowed(p, c) || p.status !== "active") return false;
    if (a.proxy === "direct") return p.uid === "admin" || p.direct.includes(c.id);
    if (a.proxy.startsWith("ts:"))
      return a.proxy.startsWith("ts:" + c.id + ":") && (p.uid === "admin" || p.grants.includes(a.proxy));
    return !!get("SELECT 1 FROM mc_proxies WHERE uid=? AND id=?", p.uid, a.proxy);
  }
  function available(p, a, c) {
    return (
      access(p, a, c) &&
      c.online &&
      !c.maintenance &&
      (!a.proxy.startsWith("ts:") || c.proxies.some((x) => x.id === a.proxy && x.online))
    );
  }
  function tasks(run) {
    return all("SELECT * FROM mc_tasks WHERE run=? ORDER BY rowid", run);
  }
  function account(a) {
    return get("SELECT * FROM mc_accounts WHERE id=?", a);
  }
  function active(uid) {
    return all(
      "SELECT * FROM mc_runs WHERE state IN " + live + (uid ? " AND uid=?" : "") + " ORDER BY created",
      ...(uid ? [uid] : []),
    );
  }
  function finish(r) {
    const ts = tasks(r.id);
    if (ts.some((t) => ["assigned", "running"].includes(t.state))) return;
    if (ts.some((t) => t.state === "waiting")) return;
    const state = ["stopping", "draining"].includes(r.state)
      ? "cancelled"
      : ts.some((t) => !["completed", "skipped"].includes(t.state))
        ? "failed"
        : "completed";
    put("UPDATE mc_runs SET state=?,ended=? WHERE id=?", state, now(), r.id);
  }
  function stop(r, force) {
    if (r.state === "stopping") return;
    r.state = force ? "stopping" : "draining";
    put("UPDATE mc_runs SET state=? WHERE id=?", r.state, r.id);
    put(
      "UPDATE mc_tasks SET state='cancelled',ended=? WHERE run=? AND state IN ('waiting','assigned')",
      now(),
      r.id,
    );
    finish(r);
  }
  function revoke() {
    const cs = clusters();
    for (const r of active()) {
      const p = policy(r.uid);
      if (
        p.status !== "active" ||
        tasks(r.id).some((t) => {
          if (!["waiting", "assigned", "running"].includes(t.state)) return false;
          const a = account(t.account);
          return !cs.some((c) => (!t.cluster || c.id === t.cluster) && access(p, a, c));
        })
      )
        stop(r, false);
    }
  }
  function used(uid) {
    return get("SELECT COUNT(*) n FROM mc_runs WHERE uid=? AND kind='manual' AND day=?", uid, date(now())).n;
  }
  function success(a) {
    return get(
      "SELECT 1 FROM mc_points WHERE account=? AND t>=? AND t<=?",
      a,
      Date.parse(date(now()) + "T00:00:00+07:00"),
      now(),
    );
  }
  function create(uid, b, auto = false) {
    const p = policy(uid),
      admin = uid === "admin";
    check(!maintenance() && p.status === "active", "Đang bảo trì hoặc chưa được cấp quyền", 403);
    check(admin || active(uid).length < p.runs, "Đã đạt giới hạn Run đồng thời", 409);
    check(admin || p.workers > 0, "Chưa được cấp worker", 403);
    check(auto || admin || used(uid) < p.manual, "Đã hết lượt chạy tay hôm nay", 429);
    const ids = list(b.accounts),
      cs = clusters();
    check(ids.length, "Chọn ít nhất một tài khoản");
    const config = b.profile
      ? get("SELECT config FROM mc_profiles WHERE uid=? AND id=?", uid, b.profile)?.config
      : "{}";
    check(config, "Cấu hình không còn tồn tại");
    const entries = ids.map((i) => {
      const a = account(i);
      check(a && a.uid === uid, "Tài khoản không khả dụng", 403);
      const busy = get(
        "SELECT 1 FROM mc_tasks WHERE account=? AND state IN ('waiting','assigned','running')",
        i,
      );
      if (auto && (busy || success(i))) return [i, null, "skipped"];
      check(!busy, "Tài khoản đang chạy hoặc trong hàng đợi", 409);
      const cluster = b.cluster || a.home || null;
      check(
        !a.home || cluster === a.home || b.confirmMove === true,
        "Chuyển máy chủ cần xác nhận đăng nhập lại",
        409,
      );
      const options = cs.filter((c) => (!cluster || c.id === cluster) && access(p, a, c));
      if (auto && !options.length) return [i, null, "blocked"];
      check(options.length, "Thiếu quyền dùng cluster hoặc proxy", 403);
      if (!auto && (!a.home || cluster !== a.home))
        check(
          options.some((c) => available(p, a, c)),
          "Chưa có máy chủ hoặc proxy trực tuyến phù hợp",
          409,
        );
      return [i, cluster, "waiting"];
    });
    const rid = id();
    put(
      "INSERT INTO mc_runs VALUES(?,?,?,?,?,'waiting',?,?,NULL)",
      rid,
      uid,
      auto ? "auto" : "manual",
      date(now()),
      now(),
      config,
      now(),
    );
    for (const [i, c, state] of entries)
      put("INSERT INTO mc_tasks(id,run,account,cluster,state) VALUES(?,?,?,?,?)", id(), rid, i, c, state);
    finish({ id: rid });
    return { id: rid };
  }
  function tick() {
    const today = date(now());
    for (const r of active()) {
      if (r.kind === "auto" && r.day !== today) stop(r, false);
    }
    // Assignments contain no secrets. Workers must claim before starting.
    put("UPDATE mc_tasks SET state='waiting' WHERE state='assigned' AND started<?", now() - 15000);
    if (maintenance()) return;
    for (const row of all(
      "SELECT * FROM mc_policy WHERE schedule IS NOT NULL AND (lastDay IS NULL OR lastDay!=?)",
      today,
    )) {
      const b = JSON.parse(row.schedule);
      if (localTime(now()).slice(11, 16) < b.time || policy(row.uid).status !== "active") continue;
      try {
        transaction(() => {
          create(row.uid, b, true);
          put("UPDATE mc_policy SET lastDay=? WHERE uid=?", today, row.uid);
        });
      } catch (e) {
        if (e.statusCode === 409) continue;
        audit(row.uid, "schedule-blocked", today);
        put("UPDATE mc_policy SET lastDay=? WHERE uid=?", today, row.uid);
      }
    }
  }
  function dispatch(c) {
    const cs = clusters();
    for (const r of active()) {
      if (!["waiting", "running"].includes(r.state) || r.ready > now()) continue;
      const p = policy(r.uid);
      const inflight = get(
        "SELECT COUNT(*) n FROM mc_tasks t JOIN mc_runs r ON t.run=r.id WHERE r.uid=? AND t.state IN ('assigned','running')",
        r.uid,
      ).n;
      if (inflight >= p.workers && r.uid !== "admin") continue;
      const ts = tasks(r.id);
      if (ts.some((t) => ["assigned", "running"].includes(t.state))) continue;
      for (const t of ts.filter((t) => t.state === "waiting")) {
        const a = account(t.account);
        if (r.kind === "auto" && success(a.id)) {
          put("UPDATE mc_tasks SET state='skipped',ended=? WHERE id=?", now(), t.id);
          finish(r);
          continue;
        }
        const best = cs
          .filter(
            (n) =>
              (!t.cluster || t.cluster === n.id) &&
              available(p, a, n) &&
              n.free > 0 &&
              !nodes.get(n.id).busy.has(a.email),
          )
          .sort((a, b) => b.priority - a.priority || b.free - a.free)[0];
        if (best?.id !== c) continue;
        put("UPDATE mc_tasks SET state='assigned',cluster=?,started=? WHERE id=?", c, now(), t.id);
        nodes.get(c).free--;
        return {
          id: t.id,
          email: a.email,
          legacyAdmin: a.legacy === 1 && a.uid === "admin" && a.home === c,
          namespace: a.legacy && a.home === c ? null : a.id,
        };
      }
    }
    return null;
  }
  function heartbeat(c, b) {
    const proxies = (b.proxies || []).map((x) => ({
      id: "ts:" + c + ":" + field(x.id),
      name: field(x.name),
      online: !!x.online,
    }));
    const n = {
      time: now(),
      proxies,
      slots: integer(b.slots, 1, 32),
      free: integer(b.free, 0, b.slots),
      busy: new Set(list(b.busy || [])),
    };
    nodes.set(c, n);
    for (const item of b.history || []) {
      const a = get("SELECT id FROM mc_accounts WHERE legacy=1 AND home=? AND email=?", c, item.email);
      if (
        a &&
        !get(
          "SELECT 1 FROM mc_tasks WHERE account=? AND started<=? AND (ended IS NULL OR ended>=?)",
          a.id,
          item.t ?? 0,
          item.t ?? 0,
        ) &&
        Number.isSafeInteger(item.t) &&
        item.t > 0 &&
        item.t <= now() + 1000 &&
        item.status === "completed"
      )
        put(
          "INSERT OR IGNORE INTO mc_points VALUES(?,?,?,?)",
          a.id,
          item.t,
          item.balance ?? null,
          item.gained ?? 0,
        );
    }
    // Reconcile only against a complete worker inventory on a healthy connection.
    const known = new Set(list(b.known || []));
    for (const t of all(
      "SELECT * FROM mc_tasks WHERE cluster=? AND state='running' AND started<?",
      c,
      now() - 15000,
    )) {
      if (!known.has(t.id)) complete(t, { phase: "interrupted" });
    }
    return {
      job: n.free ? dispatch(c) : null,
      cancel: all(
        "SELECT t.id FROM mc_tasks t JOIN mc_runs r ON r.id=t.run WHERE t.cluster=? AND t.state='running' AND r.state='stopping'",
        c,
      ).map((t) => t.id),
    };
  }
  function claim(c, i) {
    const t = get("SELECT * FROM mc_tasks WHERE id=? AND cluster=? AND state='assigned'", i, c);
    check(t, "Công việc đã bị hủy", 409);
    const r = get("SELECT * FROM mc_runs WHERE id=?", t.run),
      a = account(t.account);
    const node = clusters().find((x) => x.id === c);
    check(available(policy(r.uid), a, node), "Máy chủ hoặc proxy không khả dụng", 409);
    const credentials = open(a.id, a.secret);
    if (a.proxy !== "direct" && !a.proxy.startsWith("ts:")) {
      Object.assign(
        credentials,
        open(a.proxy, get("SELECT secret FROM mc_proxies WHERE id=? AND uid=?", a.proxy, a.uid).secret),
      );
    }
    put("UPDATE mc_tasks SET state='running',started=? WHERE id=?", now(), i);
    put("UPDATE mc_runs SET state='running' WHERE id=?", r.id);
    return { account: credentials, proxy: a.proxy, profile: JSON.parse(r.config) };
  }
  function complete(t, b) {
    const r = get("SELECT * FROM mc_runs WHERE id=?", t.run);
    const a = account(t.account);
    const result =
      r.state === "stopping"
        ? "cancelled"
        : b.phase === "ended" && b.outcome === "completed"
          ? "completed"
          : b.phase === "cancelled"
            ? "cancelled"
            : b.outcome === "partial"
              ? "partial"
              : "failed";
    const gained = Number.isSafeInteger(b.gained) ? b.gained : 0,
      balance = Number.isSafeInteger(b.balance) ? b.balance : null;
    put("UPDATE mc_tasks SET state=?,ended=?,gained=? WHERE id=?", result, now(), gained, t.id);
    if (result === "completed") {
      put("INSERT OR IGNORE INTO mc_points VALUES(?,?,?,?)", a.id, now(), balance, gained);
      put(
        "UPDATE mc_accounts SET points=coalesce(?,points),home=CASE WHEN ? THEN ? ELSE home END,legacy=CASE WHEN ? AND home!=? THEN 0 ELSE legacy END WHERE id=?",
        balance,
        b.session === true ? 1 : 0,
        t.cluster,
        b.session === true ? 1 : 0,
        t.cluster,
        a.id,
      );
    }
    put(
      "UPDATE mc_runs SET ready=? WHERE id=?",
      now() + accountDelay(JSON.parse(r.config), b.delay) * 1000,
      r.id,
    );
    finish(r);
    const msg =
      a.email[0] +
      "***@" +
      a.email.split("@")[1] +
      " · " +
      result +
      "\nĐiểm nhận " +
      gained +
      " · Tổng " +
      (balance ?? "—") +
      "\nTiến độ " +
      tasks(r.id).filter((x) => !["running", "assigned", "waiting"].includes(x.state)).length +
      "/" +
      tasks(r.id).length;
    if (get("SELECT telegram FROM mc_policy WHERE uid=?", r.uid)?.telegram)
      void telegram(r.uid, msg).catch(() => audit(r.uid, "telegram-failed", t.id));
  }
  function report(c, b) {
    const t = get("SELECT * FROM mc_tasks WHERE id=? AND cluster=?", b.id, c);
    if (t?.state === "assigned") return { cancel: false };
    if (!t || t.state !== "running") return { cancel: true };
    const r = get("SELECT * FROM mc_runs WHERE id=?", t.run);
    if (Number.isSafeInteger(b.seq) && b.seq > t.seq) {
      put("UPDATE mc_tasks SET seq=? WHERE id=?", b.seq, t.id);
      for (const row of (b.rows || []).slice(0, 80)) {
        put(
          "INSERT INTO mc_logs(run,task,t,level,message) VALUES(?,?,?,?,?)",
          r.id,
          t.id,
          now(),
          String(row.level || "info").slice(0, 12),
          String(row.message).slice(0, 500),
        );
      }
      if (b.done) complete(t, b);
      if (b.done || b.rows?.length) notify(r.uid);
    }
    return { cancel: r.state === "stopping" };
  }
  async function telegram(uid, text) {
    const blob = get("SELECT telegram FROM mc_policy WHERE uid=?", uid)?.telegram;
    check(blob, "Chưa có cấu hình Telegram");
    const { token, chat } = open(uid, blob);
    const response = await send("https://api.telegram.org/bot" + token + "/sendMessage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chat, text }),
      redirect: "error",
      signal: AbortSignal.timeout(6000),
    });
    check(response.ok, "Telegram từ chối gửi. Kiểm tra token và Chat ID.");
  }
  function state(uid, selected) {
    const admin = uid === "admin",
      p = policy(uid);
    const base = { policy: p, maintenance: maintenance(), manual: used(uid), day: date(now()), admin };
    if (p.status !== "active") return base;
    const pref = get("SELECT schedule,telegram IS NOT NULL telegram FROM mc_policy WHERE uid=?", uid);
    const cs = clusters()
      .filter((c) => allowed(p, c))
      .map((c) => ({
        ...c,
        direct: admin || p.direct.includes(c.id),
        proxies: c.proxies.filter((x) => admin || p.grants.includes(x.id)),
      }));
    const scope = admin ? "" : " WHERE uid=?",
      args = admin ? [] : [uid];
    const accounts = all(
      "SELECT id,uid,email,proxy,grp,home,points FROM mc_accounts" + scope + " ORDER BY email",
      ...args,
    ).map((a) => ({
      ...a,
      offline: !!a.home && !cs.some((c) => c.id === a.home && c.online && !c.maintenance),
    }));
    const runs = [
      ...active(admin ? null : uid).reverse(),
      ...all(
        "SELECT * FROM mc_runs WHERE ended IS NOT NULL" +
          (admin ? "" : " AND uid=?") +
          " ORDER BY created DESC LIMIT 80",
        ...args,
      ),
    ].map((r) => ({ ...r, config: JSON.parse(r.config), tasks: tasks(r.id) }));
    const view = runs.find((r) => r.id === selected) || runs[0];
    const logs = view
      ? all(
          "SELECT id,t,task,level,message FROM mc_logs WHERE run=? ORDER BY id DESC LIMIT 250",
          view.id,
        ).reverse()
      : [];
    // Use current membership and full calendar days in ICT, including today.
    const midnight = Date.parse(base.day + "T00:00:00+07:00");
    // Keep daily points per account so any combination of client filters can
    // be reflected in the chart without a round trip or leaking other users' rows.
    const dates = all(
      "SELECT p.account, date(p.t/1000,'unixepoch','+7 hours') day, sum(p.gained) gained FROM mc_points p JOIN mc_accounts a ON a.id=p.account WHERE p.t>=? AND p.t<?" +
        (admin ? "" : " AND a.uid=?") +
        " GROUP BY day,p.account ORDER BY day DESC",
      midnight - 29 * day,
      midnight + day,
      ...args,
    );
    const byId = new Map(accounts.map((a) => [a.id, a]));
    const totals = new Map(),
      groups = new Map(),
      stats = [];
    for (const { account, day, gained } of dates) {
      const a = byId.get(account);
      (a.history ??= {})[day] = gained;
      if (day === base.day) stats.push({ id: account, gained });
      totals.set(day, (totals.get(day) ?? 0) + gained);
      if (!groups.has(day)) groups.set(day, new Map());
      const sums = groups.get(day);
      sums.set(a.grp, (sums.get(a.grp) ?? 0) + gained);
    }
    const daily = Array.from(totals, ([day, gained]) => ({ day, gained }));
    const groupDaily = Array.from(groups, ([day, sums]) =>
      Array.from(sums, ([grp, gained]) => ({ day, grp, gained })),
    ).flat();
    return {
      ...base,
      daily,
      groupDaily,
      clusters: cs,
      accounts,
      runs,
      logs,
      selected: view?.id,
      stats,
      schedule: JSON.parse(pref?.schedule || "null"),
      telegram: !!pref?.telegram,
      profiles: all("SELECT * FROM mc_profiles WHERE uid=?", uid).map((x) => ({
        id: x.id,
        ...JSON.parse(x.config),
      })),
      proxies: all("SELECT id,name FROM mc_proxies WHERE uid=?", uid),
      ...(admin
        ? {
            users: all("SELECT id,username FROM users").map((u) => ({ ...u, ...policy(u.id) })),
            audit: all("SELECT * FROM mc_audit ORDER BY rowid DESC LIMIT 50"),
          }
        : {}),
    };
  }
  function checkProxy(owner, ownerPolicy, proxy) {
    check(
      get("SELECT 1 FROM mc_proxies WHERE uid=? AND id=?", owner, proxy) ||
        clusters().some(
          (c) =>
            access(ownerPolicy, { proxy }, c) &&
            (proxy === "direct" || c.proxies.some((x) => x.id === proxy)),
        ),
      "Chưa được cấp quyền dùng proxy hoặc IP này",
      403,
    );
  }
  function editBatch(uid, policy, b) {
    const ids = list(b.accounts);
    const setGroup = Object.hasOwn(b, "group"),
      setProxy = Object.hasOwn(b, "proxy");
    check(ids.length && (setGroup || setProxy), "Chọn ít nhất một tài khoản và một thay đổi.");
    const group = setGroup && b.group !== "" ? field(b.group) : "";
    const proxy = setProxy ? field(b.proxy, 160) : null;
    if (setProxy) checkProxy(uid, policy, proxy);
    // action() wraps the entire batch in one transaction. Never rewrite login fields
    // when the user is only changing a label.
    for (const id of ids) {
      const a = account(id);
      check(a?.uid === uid, "Chỉ được sửa hàng loạt tài khoản của bạn.", 403);
      check(
        !get("SELECT 1 FROM mc_tasks WHERE account=? AND state IN ('assigned','waiting','running')", id),
        "Có tài khoản đang chạy hoặc chờ chạy. Bỏ chọn tài khoản đó rồi thử lại.",
        409,
      );
      if (setProxy && a.proxy !== proxy) {
        const secret = open(id, a.secret);
        delete secret.PROXY_HTTP;
        put("UPDATE mc_accounts SET proxy=?,secret=? WHERE id=?", proxy, seal(id, secret), id);
      }
      if (setGroup) put("UPDATE mc_accounts SET grp=? WHERE id=?", group, id);
    }
    return { updated: ids.length };
  }
  function write(uid, b, actor = uid) {
    const admin = uid === "admin",
      p = policy(uid);
    check(p.status === "active", "Chưa được cấp quyền", 403);
    const action = b.action;
    if (action === "start") return create(uid, b);
    if (action === "schedule") {
      let schedule = null;
      if (b.enabled) {
        const accounts = list(b.accounts);
        check(accounts.length && accounts.every((i) => account(i)?.uid === uid), "Chọn tài khoản của bạn");
        check(/^([01]\d|2[0-3]):[0-5]\d$/.test(b.time));
        if (b.profile) check(get("SELECT 1 FROM mc_profiles WHERE uid=? AND id=?", uid, b.profile));
        schedule = JSON.stringify({ time: b.time, accounts, profile: b.profile || "" });
      }
      put(
        "INSERT INTO mc_policy(uid,schedule) VALUES(?,?) ON CONFLICT(uid) DO UPDATE SET schedule=excluded.schedule",
        uid,
        schedule,
      );
      return;
    }
    if (action === "pause" || action === "resume") {
      check(admin, "Chỉ dành cho admin", 403);
      const r = active().find((x) => x.id === b.id);
      check(
        r && (action === "pause" ? ["waiting", "running"].includes(r.state) : r.state === "paused"),
        "Run đã đổi trạng thái",
        409,
      );
      if (action === "pause")
        put("UPDATE mc_tasks SET state='waiting',started=NULL WHERE run=? AND state='assigned'", r.id);
      const state =
        action === "pause"
          ? "paused"
          : tasks(r.id).some((t) => t.state === "running")
            ? "running"
            : "waiting";
      put("UPDATE mc_runs SET state=? WHERE id=?", state, r.id);
      audit(actor, action, r.id);
      return;
    }
    if (action === "stop" || action === "force") {
      const r = active().find((x) => x.id === b.id);
      check(r && (admin || (action === "stop" && r.uid === uid)), "Không có quyền hoặc Run đã dừng", 403);
      stop(r, action === "force");
      audit(actor, action, r.id);
      return;
    }
    if (action === "bulk") return editBatch(uid, p, b);
    if (action === "account") {
      const a = b.id ? account(b.id) : null;
      check(!b.id || (a && (a.uid === uid || admin)), "Không có quyền", 403);
      const owner = a?.uid || uid,
        ownerPolicy = policy(owner),
        i = a?.id || id();
      check(
        a || admin || get("SELECT count(*) n FROM mc_accounts WHERE uid=?", uid).n < p.accounts,
        "Đã hết hạn mức tài khoản",
        409,
      );
      check(
        !get("SELECT 1 FROM mc_tasks WHERE account=? AND state IN ('assigned','waiting','running')", i),
        "Tài khoản đang chạy",
        409,
      );
      const email = a?.email || field(b.email, 254).toLowerCase();
      check(/^[^\s@/\\]+@[^\s@/\\]+$/.test(email), "Email không hợp lệ");
      check(a || !get("SELECT 1 FROM mc_accounts WHERE email=?", email), "Không thể thêm email này", 409);
      const secret = a ? open(i, a.secret) : { EMAIL: email };
      if (b.password) {
        check(typeof b.password === "string" && b.password.length <= 2048 && !/[\r\n\0]/.test(b.password));
        secret.PASSWORD = b.password;
      }
      if (b.totp) {
        check(/^[a-z2-7]{8,128}=*$/i.test(b.totp));
        secret.TOTP_SECRET = b.totp;
      }
      if (b.clearTotp) delete secret.TOTP_SECRET;
      check(secret.PASSWORD || a, "Thiếu mật khẩu");
      const proxy = field(b.proxy, 160);
      if (a && proxy !== a.proxy) delete secret.PROXY_HTTP;
      if (a?.uid && a.uid !== uid) check(proxy === a.proxy, "Chỉ chủ tài khoản có thể đổi proxy", 403);
      checkProxy(owner, ownerPolicy, proxy);
      put(
        "INSERT INTO mc_accounts(id,uid,email,secret,proxy,grp) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET secret=excluded.secret,proxy=excluded.proxy,grp=excluded.grp",
        i,
        owner,
        email,
        seal(i, secret),
        proxy,
        b.group ? field(b.group) : "",
      );
      return { id: i };
    }
    if (action === "proxy") {
      check(
        admin || get("SELECT count(*) n FROM mc_proxies WHERE uid=?", uid).n < p.proxies,
        "Đã hết hạn mức proxy",
        409,
      );
      const i = id();
      put("INSERT INTO mc_proxies VALUES(?,?,?,?)", i, uid, field(b.name), seal(i, personal(b)));
      return { id: i };
    }
    if (action === "profile") {
      const i = b.id || id();
      check(!b.id || get("SELECT 1 FROM mc_profiles WHERE uid=? AND id=?", uid, i));
      put(
        "INSERT INTO mc_profiles VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET config=excluded.config",
        i,
        uid,
        JSON.stringify(profile(b)),
      );
      return { id: i };
    }
    if (action === "delete") {
      if (b.type === "account") {
        const a = account(b.id);
        check(a && (admin || a.uid === uid));
        check(
          !get("SELECT 1 FROM mc_tasks WHERE account=? AND state IN ('waiting','assigned','running')", a.id),
          "Tài khoản đang chạy",
          409,
        );
        const pref = JSON.parse(get("SELECT schedule FROM mc_policy WHERE uid=?", a.uid)?.schedule || "null");
        if (pref) {
          pref.accounts = pref.accounts.filter((i) => i !== a.id);
          put(
            "UPDATE mc_policy SET schedule=? WHERE uid=?",
            pref.accounts.length ? JSON.stringify(pref) : null,
            a.uid,
          );
        }
        put("DELETE FROM mc_accounts WHERE id=?", a.id);
      } else if (b.type === "proxy") {
        check(!get("SELECT 1 FROM mc_accounts WHERE proxy=?", b.id), "Proxy đang được gán");
        put("DELETE FROM mc_proxies WHERE uid=? AND id=?", uid, b.id);
      } else if (b.type === "profile") {
        check(
          !get("SELECT 1 FROM mc_policy WHERE uid=? AND json_extract(schedule,'$.profile')=?", uid, b.id),
          "Lịch đang dùng cấu hình này",
        );
        put("DELETE FROM mc_profiles WHERE uid=? AND id=?", uid, b.id);
      } else check(false);
      audit(actor, "delete-" + b.type, b.id);
      return;
    }
    if (action === "telegram") {
      check(
        !b.enabled || (/^\d+:[\w-]{20,150}$/.test(b.token) && /^-?\d{1,24}$/.test(b.chat)),
        "Kiểm tra token và Chat ID",
      );
      put(
        "INSERT INTO mc_policy(uid,telegram) VALUES(?,?) ON CONFLICT(uid) DO UPDATE SET telegram=excluded.telegram",
        uid,
        b.enabled ? seal(uid, { token: b.token, chat: b.chat }) : null,
      );
      return;
    }
    check(admin, "Chỉ dành cho admin", 403);
    audit(actor, action, typeof b.id === "string" ? b.id : "system");
    if (action === "maintenance") {
      if (b.enabled) put("INSERT OR IGNORE INTO mc_meta(k) VALUES('maintenance')");
      else put("DELETE FROM mc_meta WHERE k='maintenance'");
      return;
    }
    if (action === "policy") return savePolicy(b.id, b);
    if (action === "cluster") {
      if (b.rotate)
        check(
          !get("SELECT 1 FROM mc_tasks WHERE cluster=? AND state IN ('assigned','running')", b.id),
          "Còn worker đang chạy",
          409,
        );
      const old = b.id && get("SELECT * FROM mc_clusters WHERE id=?", b.id);
      check(!b.id || old);
      const i = b.id || id(),
        token = old && !b.rotate ? null : crypto.randomBytes(32).toString("hex");
      put(
        "INSERT INTO mc_clusters VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,token=excluded.token,vip=excluded.vip,priority=excluded.priority,maintenance=excluded.maintenance",
        i,
        field(b.name),
        token ? hash(token) : old.token,
        +!!b.vip,
        +!!b.priority,
        +!!b.maintenance,
      );
      revoke();
      return { id: i, token };
    }
    if (action === "transfer") {
      const a = account(b.id);
      check(a && get("SELECT 1 FROM users WHERE id=?", b.uid) && policy(b.uid).status === "active");
      check(
        !get("SELECT 1 FROM mc_tasks WHERE account=? AND state IN ('waiting','assigned','running')", b.id),
        "Tài khoản đang chạy",
        409,
      );
      check(
        b.uid === "admin" ||
          get("SELECT count(*) n FROM mc_accounts WHERE uid=?", b.uid).n < policy(b.uid).accounts,
        "Đã hết hạn mức",
      );
      check(!get("SELECT 1 FROM mc_proxies WHERE id=?", a.proxy), "Thay proxy riêng trước khi chuyển");
      check(
        clusters().some((c) => (!a.home || a.home === c.id) && access(policy(b.uid), a, c)),
        "Cấp quyền cluster và proxy cho người nhận trước",
      );
      const schedule = JSON.parse(
        get("SELECT schedule FROM mc_policy WHERE uid=?", a.uid)?.schedule || "null",
      );
      if (schedule?.accounts.includes(a.id)) {
        schedule.accounts = schedule.accounts.filter((x) => x !== a.id);
        put(
          "UPDATE mc_policy SET schedule=? WHERE uid=?",
          schedule.accounts.length ? JSON.stringify(schedule) : null,
          a.uid,
        );
      }
      put("UPDATE mc_accounts SET uid=?,grp='' WHERE id=?", b.uid, b.id);
      return;
    }
    check(false);
  }
  function action(uid, b, actor) {
    if (b.action === "test") {
      check(policy(uid).status === "active");
      return telegram(uid, "Rewards Central · Kết nối thành công");
    }
    return transaction(() => write(uid, b, actor));
  }
  function agent(token, b) {
    const c = get("SELECT id FROM mc_clusters WHERE token=?", hash(token || ""))?.id;
    check(c, "Unknown cluster", 401);
    return transaction(() => {
      if (b.action === "local") {
        // Only imported admin accounts on this cluster can be launched by its local admin.
        const accounts = list(b.emails).map((email) => {
          const a = get(
            "SELECT id FROM mc_accounts WHERE uid='admin' AND email=? AND legacy=1 AND home=?",
            email,
            c,
          );
          check(a, "Use Central to run this account", 403);
          return a.id;
        });
        const result = create("admin", { accounts, cluster: c });
        audit(c, "local", result.id);
        return result;
      }
      if (b.action === "poll") return heartbeat(c, b);
      if (b.action === "claim") return claim(c, b.id);
      if (b.action === "report") return report(c, b);
      check(false);
    });
  }
  function prune() {
    put("DELETE FROM mc_logs WHERE t<?", now() - day);
    put("DELETE FROM mc_audit WHERE t<?", now() - 90 * day);
    put("DELETE FROM mc_runs WHERE ended<?", now() - 90 * day);
    put(
      "DELETE FROM mc_tasks WHERE run NOT IN (SELECT id FROM mc_runs) AND (ended IS NULL OR ended<?)",
      now() - 365 * day,
    );
  }
  return { action, agent, state, policy, tick, prune, seal, transaction };
}
module.exports = { createManaged, vaultKey };
