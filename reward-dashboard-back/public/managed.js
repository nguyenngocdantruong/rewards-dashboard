"use strict";
const $ = (q) => document.querySelector(q),
  esc = (x) =>
    String(x ?? "").replace(
      /[&<>"']/g,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
    );
let s,
  selected = "",
  tab = "",
  group = "",
  busy = false,
  saving = false;
const chosen = new Set();
const fmt = (n) => (n == null ? "—" : Number(n).toLocaleString("vi-VN"));
const clock = (t) => new Date(t).toLocaleTimeString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" });
const names = {
  paused: "Tạm dừng",
  waiting: "Chờ máy chủ",
  assigned: "Đang cấp máy",
  running: "Đang chạy",
  draining: "Dừng sau nick này",
  stopping: "Đang buộc dừng",
  cancelled: "Đã dừng",
  completed: "Hoàn tất",
  failed: "Lỗi",
  skipped: "Đã bỏ qua",
  blocked: "Thiếu quyền",
  partial: "Chưa hoàn tất",
  pending: "Chờ duyệt",
  active: "Đã kích hoạt",
  suspended: "Tạm khóa",
  rejected: "Từ chối",
};
const status = (k) =>
  `<span class="${["active", "completed"].includes(k) ? "good" : ["failed", "suspended", "blocked", "rejected"].includes(k) ? "bad" : "warm"}">${esc(names[k] || k)}</span>`;
const action = (k, text, i = "", style = "") =>
  `<button type="button" class="${style}" data-do="${k}" data-id="${esc(i)}">${esc(text)}</button>`;
const option = (v, t, current) =>
  `<option value="${esc(v)}" ${current === v ? "selected" : ""}>${esc(t)}</option>`;
const check = (name, title, value = false, v = "1") =>
  `<label class="check"><input type="checkbox" name="${name}" value="${esc(v)}" ${value ? "checked" : ""}>${esc(title)}</label>`;
const input = (name, title, value = "", type = "text", extra = "") =>
  `<label>${esc(title)}<input name="${name}" type="${type}" value="${esc(value)}" ${extra}></label>`;
const select = (name, title, options) =>
  `<label>${esc(title)}<select name="${name}">${options}</select></label>`;
const table = (heads, rows, empty = "Chưa có dữ liệu") =>
  rows.length
    ? `<div class="scroll"><table><thead><tr>${heads.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.map((cols) => `<tr>${cols.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`
    : `<div class="empty">${esc(empty)}</div>`;
const panel = (title, inside, tools = "") =>
  `<section class="panel"><div class="tools row spread"><h2>${title}</h2>${tools}</div>${inside}</section>`;
const user = (i) => esc(s.users?.find((u) => u.id === i)?.username || "Tôi");
const cluster = (i) => esc(s.clusters.find((c) => c.id === i)?.name || (i ? "Không khả dụng" : "Tự chọn"));
const own = () => s.accounts.filter((a) => a.uid === s.policy.uid);
const proxies = () => [
  ...s.proxies,
  ...s.clusters.flatMap((c) =>
    c.proxies.map((p) => ({ ...p, name: `${c.name} / ${p.name}${p.online ? "" : " · Offline"}` })),
  ),
  ...(s.clusters.some((c) => c.direct) ? [{ id: "direct", name: "IP trực tiếp" }] : []),
];
const getProfile = (current) =>
  select(
    "profile",
    "Cấu hình dùng chung",
    option("", "Mặc định", current) + s.profiles.map((p) => option(p.id, p.name, current)).join(""),
  );
function accounts() {
  const filtered = s.accounts.filter((a) => !group || group === a.grp);
  const groups = [...new Set(s.accounts.map((a) => a.grp).filter(Boolean))];
  const rows = filtered.map((a) => {
    const p = proxies().find((p) => p.id === a.proxy);
    return [
      a.uid === s.policy.uid
        ? `<input type="checkbox" aria-label="${esc(a.email)}" data-account="${a.id}" ${chosen.has(a.id) ? "checked" : ""}>`
        : "",
      `<strong>${esc(a.email)}</strong><small>${esc(a.grp || "Chưa chia nhóm")}${s.admin ? " · " + user(a.uid) : ""}</small>`,
      fmt(a.points),
      fmt(s.stats.find((x) => x.id === a.id)?.gained || 0),
      esc(p?.name || "Chưa khả dụng"),
      a.home
        ? cluster(a.home) + (a.offline ? '<small class="warm">Máy không khả dụng</small>' : "")
        : "Chưa có phiên",
      `${action("account", "Sửa", a.id, "link")} ${s.admin ? action("transfer", "Chuyển", a.id, "link") : ""}`,
    ];
  });
  return `<div class="row spread"><h1>Tài khoản kiếm điểm</h1>${action("account", "Thêm tài khoản", "", "primary")}</div><p>${own().length} tài khoản của bạn · ${s.admin ? "Quản trị viên" : `${s.manual}/${s.policy.manual} lượt chạy tay hôm nay`} · Giờ Việt Nam</p>
 <section class="panel"><div class="tools row spread"><div class="row"><select aria-label="Nhóm" id="group">${option("", "Tất cả các nhóm", group) + groups.map((g) => option(g, g, group)).join("")}</select>${action("all", "Chọn nhóm")}${action("none", "Bỏ chọn", "", "link")}</div>${action("start", `Chạy đã chọn (${chosen.size})`, "", "primary")}</div>
 ${table(["", "Tài khoản", "Tổng điểm", "Hôm nay", "Kết nối", "Máy có phiên", ""], rows, "Thêm tài khoản để bắt đầu. Bạn có thể chọn proxy cá nhân hoặc proxy được cấp.")}</section>
 ${panel("Lịch hằng ngày", `<div class="pad">${s.schedule ? `<strong>${esc(s.schedule.time)} · ${s.schedule.accounts.length} tài khoản</strong>` : "Chưa bật lịch"}<p>Tối đa một lần mỗi ngày. Hệ thống bỏ qua từng nick đã hoàn tất hoặc đang chạy.</p></div>`, action("schedule", "Chỉnh lịch"))}
 ${panel(
   "Thống kê 30 ngày",
   table(
     ["Ngày", "Điểm đã nhận"],
     s.daily.map((x) => [esc(x.day), fmt(x.gained)]),
   ),
 )}`;
}
function runs() {
  const r = s.runs.find((r) => r.id === s.selected);
  const active = r && ["waiting", "running", "paused", "draining", "stopping"].includes(r.state);
  const rows = s.runs.map((x) => [
    action("view", clock(x.created), x.id, "link") +
      `<small>${esc(x.day)} · ${x.kind === "auto" ? "Tự động" : "Thủ công"}</small>`,
    user(x.uid) +
      `<small>${x.tasks.filter((t) => t.state === "completed").length}/${x.tasks.length} hoàn tất</small>`,
    status(x.state),
  ]);
  const who = (t) => esc(s.accounts.find((a) => a.id === t?.account)?.email || "Đã chuyển hoặc xóa");
  const ts = r?.tasks.map((t) => [who(t), cluster(t.cluster), status(t.state), fmt(t.gained)]) || [];
  return `<h1>${s.admin ? "Điều phối tất cả Runs" : "Lịch sử chạy"}</h1><p>Giờ Việt Nam · Cập nhật tự động</p><div class="split">
 ${panel("Các lượt chạy", table(["Bắt đầu", "Người chạy", "Trạng thái"], rows, "Bạn chưa có Run nào."))}
 <div>${r ? panel(`${user(r.uid)} · ${clock(r.created)}`, table(["Tài khoản", "Cluster", "Trạng thái", "Điểm nhận"], ts) + `<div class="tools row spread"><h3>Nhật ký</h3>${status(r.state)}</div><div class="logs">${s.logs.map((l) => `<div><time>${clock(l.t)}</time><span>${who(r.tasks.find((t) => t.id === l.task))}</span> ${esc(l.message)}</div>`).join("") || "Chưa có log cho lượt này."}</div>`, active ? `<div class="row">${s.admin && ["waiting", "running", "paused"].includes(r.state) ? (r.state === "paused" ? action("resume", "Tiếp tục", r.id) : action("pause", "Tạm dừng", r.id)) : ""}${!["draining", "stopping"].includes(r.state) ? action("stop", "Dừng sau nick này", r.id) : ""}${s.admin && r.state !== "stopping" ? action("force", "Force Stop", r.id, "danger") : ""}</div>` : "") : ""}</div></div>`;
}
function settings() {
  return (
    `<h1>Thiết lập chạy</h1>` +
    panel(
      "Cấu hình",
      table(
        ["Tên", "Desktop", "Mobile", "Chờ giữa các tìm kiếm", ""],
        s.profiles.map((p) => [
          esc(p.name),
          p.desktop ? "Bật" : "Tắt",
          p.mobile ? "Bật" : "Tắt",
          p.min + "–" + p.max + " giây",
          action("profile", "Sửa", p.id, "link"),
        ]),
      ),
      action("profile", "Thêm cấu hình"),
    ) +
    panel(
      "Proxy cá nhân",
      table(
        ["Tên", ""],
        s.proxies.map((p) => [esc(p.name), action("del-proxy", "Xóa", p.id, "link")]),
      ),
      action("proxy", "Thêm proxy"),
    ) +
    panel(
      "Máy chủ và proxy đã cấp",
      table(
        ["Máy chủ", "Trạng thái", "Proxy Tailscale", "IP trực tiếp"],
        s.clusters.map((c) => [
          esc(c.name) + (c.vip ? " · VIP" : ""),
          nodeStatus(c),
          c.proxies.map((p) => esc(p.name) + (p.online ? "" : " (offline)")).join(", ") || "—",
          c.direct ? "Cho phép" : "Không",
        ]),
      ),
    ) +
    panel(
      "Telegram",
      `<div class="pad"><p>${s.telegram ? "Đang gửi kết quả sau mỗi tài khoản." : "Nhận kết quả từng tài khoản qua bot Telegram của bạn."}</p><details><summary>Cách lấy Bot Token và Chat ID</summary><p>Trong Telegram, mở @BotFather, gửi /newbot và làm theo hướng dẫn. Lưu token ở nơi riêng tư. Mở bot vừa tạo và bấm Start.</p><p>Gọi getUpdates của bot trên máy cá nhân và tìm message.chat.id trong tin nhắn bạn vừa gửi. Không chia sẻ phản hồi, URL chứa token hoặc ảnh chụp token.</p><code>curl -s "https://api.telegram.org/bot$BOT_TOKEN/getUpdates"</code></details></div>`,
      `<div class="row">${s.telegram ? action("test", "Gửi thử") : ""}${action("telegram", "Cấu hình Telegram")}</div>`,
    )
  );
}
const nodeStatus = (c) =>
  c.maintenance
    ? "Bảo trì"
    : c.online
      ? '<span class="good">Online</span>'
      : '<span class="bad">Offline</span>';
function admin() {
  return (
    `<div class="row spread"><h1>Quản trị</h1>${action("maintenance", s.maintenance ? "Kết thúc bảo trì" : "Bật bảo trì")}</div>` +
    panel(
      "Duyệt và cấp quyền",
      table(
        ["Authentik", "Trạng thái", "Lượt tay / ngày", "Tài khoản", "Worker", "Proxy Tailscale", ""],
        s.users
          .filter((u) => u.id !== "admin")
          .map((u) => [
            esc(u.username),
            status(u.status),
            u.manual,
            u.accounts,
            u.workers,
            u.grants.length,
            action("policy", "Phân quyền", u.id),
          ]),
        "Chưa có người dùng đăng nhập lần đầu.",
      ),
    ) +
    panel(
      "Cluster",
      table(
        ["Tên", "Phân loại", "Trạng thái", "Worker trống", "Proxy Tailscale", ""],
        s.clusters.map((c) => [
          esc(c.name),
          [c.priority ? "Ưu tiên" : "Thường", c.vip ? "VIP" : "Chung"].join(" · "),
          nodeStatus(c),
          c.free + "/" + c.slots,
          c.proxies.map((x) => esc(x.name) + (x.online ? "" : " (offline)")).join(", ") || "—",
          action("cluster", "Sửa", c.id),
        ]),
      ),
      action("cluster", "Thêm cluster"),
    ) +
    panel(
      "Nhật ký quản trị",
      table(
        ["Thời gian", "Người thực hiện", "Thao tác", "Đối tượng"],
        s.audit.map((a) => [
          esc(new Date(a.t).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" })),
          esc(a.actor),
          esc(a.action),
          esc(a.target),
        ]),
      ),
    )
  );
}
function render() {
  if (s.accounts) for (const i of chosen) if (!own().some((x) => x.id === i)) chosen.delete(i);
  const page = $("#page");
  page.setAttribute("aria-busy", "false");
  if (s.policy.status !== "active") {
    $("#nav").innerHTML = "";
    page.innerHTML = `<h1>${status(s.policy.status)}</h1><p>Liên hệ quản trị viên để kích hoạt quyền sử dụng Rewards Central.</p>`;
    return;
  }
  const views = {
    accounts: ["Tài khoản", accounts],
    runs: ["Runs", runs],
    settings: ["Thiết lập", settings],
    ...(s.admin ? { admin: ["Quản trị", admin] } : {}),
  };
  tab = Object.hasOwn(views, location.hash.slice(1)) ? location.hash.slice(1) : "accounts";
  $("#nav").innerHTML =
    Object.entries(views)
      .map(([k, [label]]) => `<a href="#${k}" ${k === tab ? 'aria-current="page"' : ""}>${label}</a>`)
      .join("") + (s.admin ? '<a href="/">Dashboard</a>' : "");
  const old = $(".logs"),
    bottom = !old || old.scrollHeight - old.scrollTop - old.clientHeight < 40,
    top = old?.scrollTop;
  const scroll = [...document.querySelectorAll(".scroll")].map((x) => [x.scrollLeft, x.scrollTop]);
  page.innerHTML =
    (s.maintenance ? '<div class="note">Đang bảo trì. Các Run hiện tại được phép hoàn tất.</div>' : "") +
    views[tab][1]();
  if ($(".logs")) $(".logs").scrollTop = bottom ? $(".logs").scrollHeight : top;
  document.querySelectorAll(".scroll").forEach((x, i) => {
    if (scroll[i]) x.scrollTo(...scroll[i]);
  });
}

function dialog(title, body, k, i = "", submit = "Lưu") {
  const f = $("#editor");
  f.dataset.key = k;
  f.dataset.id = i;
  f.innerHTML = `<h2>${esc(title)}</h2>${body}<div role="alert"></div><footer>${action("close", k ? "Hủy" : "Đóng")}${k ? `<button type="submit" class="${k === "force" ? "danger" : "primary"}">${submit}</button>` : ""}</footer>`;
  $("#modal").showModal();
}
function edit(k, i) {
  const a = s.accounts.find((x) => x.id === i),
    p = s.profiles.find((x) => x.id === i),
    c = s.clusters.find((x) => x.id === i),
    u = s.users?.find((x) => x.id === i);
  switch (k) {
    case "account":
      return dialog(
        a ? "Sửa tài khoản" : "Thêm tài khoản",
        input("email", "Email", a?.email, "email", a ? "readonly" : "required") +
          input(
            "password",
            a ? "Mật khẩu mới (để trống để giữ nguyên)" : "Mật khẩu",
            "",
            "password",
            'autocomplete="new-password" ' + (a ? "" : "required"),
          ) +
          input("totp", "Khóa TOTP (nếu có)", "", "password", 'autocomplete="off"') +
          (a ? check("clearTotp", "Xóa khóa TOTP") : "") +
          input("group", "Tên nhóm", a?.grp) +
          select(
            "proxy",
            "Kết nối",
            proxies()
              .map((x) => option(x.id, x.name, a?.proxy))
              .join("") || option("", "Thêm proxy trong Thiết lập hoặc xin cấp quyền"),
          ) +
          (a ? action("del-account", "Xóa tài khoản", i, "danger") : ""),
        k,
        i,
      );
    case "transfer":
      return dialog(
        "Chuyển quyền sở hữu",
        `<p>${esc(a.email)} · Người nhận sẽ sử dụng được tài khoản và phiên hiện có.</p>` +
          select(
            "uid",
            "Người nhận",
            s.users
              .filter((x) => x.status === "active" && x.id !== a.uid)
              .map((x) => option(x.id, x.username))
              .join(""),
          ),
        k,
        i,
        "Chuyển",
      );
    case "start": {
      if (!chosen.size) throw Error("Chọn tài khoản để chạy.");
      const hasSession = own().some((a) => chosen.has(a.id) && a.home);
      return dialog(
        `Chạy ${chosen.size} tài khoản`,
        getProfile("") +
          select(
            "cluster",
            "Máy chủ",
            option("", "Tự chọn · Giữ máy đã có phiên") +
              s.clusters
                .map((c) =>
                  option(
                    c.id,
                    `${c.name} · ${c.priority ? "Ưu tiên" : "Thường"}${c.vip ? " · VIP" : ""}${!c.online ? " · Offline" : ""}`,
                  ),
                )
                .join(""),
          ) +
          (hasSession
            ? `<p class="warm">Nếu máy cũ ngoại tuyến, tài khoản sẽ chờ. Đổi máy có thể mất phiên và yêu cầu xác minh bảo mật.</p>` +
              check("confirmMove", "Cho phép chuyển sang máy khác nếu tôi chọn")
            : ""),
        k,
        i,
        "Bắt đầu",
      );
    }
    case "schedule":
      return dialog(
        "Lịch hằng ngày",
        check("enabled", "Bật tự động", !!s.schedule) +
          input("time", "Giờ Việt Nam", s.schedule?.time || "11:50", "time") +
          getProfile(s.schedule?.profile) +
          `<fieldset><legend>Tài khoản trong lịch</legend>${own()
            .map((a) =>
              check("accounts", a.email, s.schedule ? s.schedule.accounts.includes(a.id) : true, a.id),
            )
            .join("")}</fieldset>`,
        k,
      );
    case "profile":
      return dialog(
        "Cấu hình Run",
        input("name", "Tên cấu hình", p?.name) +
          check("daily", "Daily set", p?.daily ?? true) +
          check("desktop", "Desktop search", p?.desktop ?? true) +
          check("mobile", "Mobile search", p?.mobile ?? true) +
          `<div class="grid">${input("min", "Chờ tối thiểu (giây)", p?.min ?? 30, "number")}${input("max", "Chờ tối đa (giây)", p?.max ?? 60, "number")}</div>` +
          input("delay", "Chờ giữa hai nick (giây)", p?.delay ?? 60, "number") +
          (p ? action("del-profile", "Xóa cấu hình", i, "danger") : ""),
        k,
        i,
      );
    case "proxy":
      return dialog(
        "Thêm proxy HTTP",
        input("name", "Tên hiển thị") +
          input("host", "IPv4 công cộng") +
          input("port", "Cổng", "", "number") +
          input("username", "Tài khoản proxy") +
          input("password", "Mật khẩu proxy", "", "password"),
        k,
      );
    case "telegram":
      return dialog(
        "Thông báo từng nick",
        check("enabled", "Bật Telegram", true) +
          input("token", "Bot Token", "", "password") +
          input("chat", "Chat ID"),
        k,
      );
    case "cluster":
      return dialog(
        "Máy chủ",
        input("name", "Tên cluster", c?.name) +
          check("vip", "VIP · Chỉ user được cấp quyền", c?.vip) +
          check("priority", "Ưu tiên khi tự chọn máy", c?.priority) +
          check("maintenance", "Tạm ngừng nhận nick mới", c?.maintenance) +
          (c ? `<code>${esc(i)}</code>` + check("rotate", "Đổi khóa kết nối, khóa cũ mất hiệu lực") : ""),
        k,
        i,
      );
    case "policy": {
      const limits = {
        manual: "Lượt chạy tay mỗi ngày",
        accounts: "Số tài khoản",
        runs: "Run đồng thời",
        workers: "Worker đồng thời",
        proxies: "Proxy cá nhân",
      };
      return dialog(
        "Quyền của " + u.username,
        select(
          "status",
          "Trạng thái",
          ["pending", "active", "suspended", "rejected"].map((v) => option(v, names[v], u.status)).join(""),
        ) +
          `<div class="grid">${Object.entries(limits)
            .map(([key, label]) => input(key, label, u[key], "number", 'required min="0" max="500"'))
            .join("")}</div>` +
          s.clusters
            .map(
              (c) =>
                `<fieldset><legend>${esc(c.name)}</legend>${c.vip ? check("vip", "Truy cập VIP", u.vip.includes(c.id), c.id) : ""}${check("direct", "Dùng IP trực tiếp", u.direct.includes(c.id), c.id)}${c.proxies.map((x) => check("grants", "Tailscale · " + x.name, u.grants.includes(x.id), x.id)).join("")}</fieldset>`,
            )
            .join(""),
        k,
        i,
      );
    }
    case "force":
      return dialog(
        "Buộc dừng ngay?",
        `<p>Worker đang chạy sẽ bị ngắt. Các nick còn lại sẽ bị hủy. Thao tác này được ghi vào nhật ký quản trị.</p>`,
        k,
        i,
        "Force Stop",
      );
    case "stop":
      return dialog(
        "Dừng lượt chạy?",
        `<p>Cho phép nick hiện tại hoàn tất rồi hủy các nick đang chờ.</p>`,
        k,
        i,
        "Dừng sau nick này",
      );
    case "maintenance":
      return dialog(
        s.maintenance ? "Kết thúc bảo trì?" : "Bật bảo trì?",
        "<p>Trong thời gian bảo trì, Central tạm ngừng nhận Run mới.</p>",
        k,
        i,
        "Xác nhận",
      );
    case "pause":
    case "resume":
      return submit({ action: k, id: i });
    case "test":
      return submit({ action: k });
    default:
      if (k.startsWith("del-"))
        return dialog("Xác nhận xóa?", "<p>Không thể hoàn tác thao tác này.</p>", k, i, "Xóa");
  }
}
async function api(b) {
  const res = await fetch(
    "/api/managed" + (b ? "" : "?run=" + encodeURIComponent(selected)),
    b
      ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) }
      : { cache: "no-store" },
  );
  if (res.status === 401) throw Error("Phiên Authentik đã hết hạn. Tải lại trang để đăng nhập.");
  const v = await res.json();
  if (!res.ok) throw Error(v.error || "Không kết nối được tới Central");
  return v;
}
let version = 0;
async function load(force = false) {
  if (busy && !force) return;
  const v = ++version;
  busy = true;
  try {
    const next = await api();
    if (v !== version) return;
    $("#sync").textContent = "Đã kết nối";
    $("#sync").className = "good";
    if (next.policy.status !== "active" && $("#modal").open) $("#modal").close();
    const changed = JSON.stringify(next) !== JSON.stringify(s);
    if (!force && document.activeElement?.matches("#page select")) return;
    s = next;
    if (force || changed) render();
  } catch (e) {
    $("#sync").textContent = "Mất kết nối";
    $("#sync").className = "bad";
    if (!s) $("#error").textContent = e.message;
  } finally {
    if (v === version) busy = false;
  }
}
async function submit(b) {
  if (saving) return;
  saving = true;
  try {
    const response = await api(b);
    $("#modal").close();
    if (b.action === "start") {
      chosen.clear();
      selected = response.id;
      location.hash = "runs";
    }
    if (b.action === "delete") chosen.delete(b.id);
    await load(true);
    if (response.token)
      dialog(
        "Khóa kết nối cluster",
        `<p>Chỉ hiển thị một lần. Lưu khóa riêng trên máy chủ.</p><code>MANAGED_TOKEN=${esc(response.token)}</code>`,
        "",
      );
    if (b.action === "test")
      dialog("Đã gửi tin thử", "<p>Kiểm tra cuộc trò chuyện Telegram của bạn.</p>", "");
  } catch (e) {
    $($("#modal").open ? "#editor [role=alert]" : "#error").textContent = e.message;
  } finally {
    saving = false;
  }
}
$("#editor").onsubmit = (e) => {
  e.preventDefault();
  const f = e.target,
    d = new FormData(f),
    b = Object.fromEntries(d);
  b.action = f.dataset.key;
  if (f.dataset.id) b.id = f.dataset.id;
  for (const el of f.querySelectorAll("[type=number]")) b[el.name] = el.valueAsNumber;
  for (const el of f.querySelectorAll("[type=checkbox]")) b[el.name] = el.checked;
  if (b.action === "policy") for (const key of ["vip", "direct", "grants"]) b[key] = d.getAll(key);
  if (b.action === "schedule") b.accounts = d.getAll("accounts");
  if (b.action === "start") b.accounts = [...chosen];
  if (b.action === "maintenance") b.enabled = !s.maintenance;
  if (b.action.startsWith("del-")) {
    b.type = b.action.slice(4);
    b.action = "delete";
  }
  submit(b);
};
$("#modal").onclose = () => {
  if (!$("#modal").open) $("#editor").replaceChildren();
};
document.addEventListener("change", (e) => {
  const el = e.target;
  if (el.dataset.account) {
    if (el.checked) chosen.add(el.dataset.account);
    else chosen.delete(el.dataset.account);
    $('[data-do="start"]').textContent = `Chạy đã chọn (${chosen.size})`;
  }
  if (el.id === "group") {
    group = el.value;
    chosen.clear();
    render();
  }
});
document.addEventListener("click", (e) => {
  const target = e.target.closest("[data-do]");
  if (!target) return;
  const k = target.dataset.do,
    i = target.dataset.id;
  $("#error").textContent = "";
  if (k === "close") return $("#modal").close();
  if (k === "view") {
    selected = i;
    return load(true);
  }
  if (k === "all" || k === "none") {
    chosen.clear();
    if (k === "all")
      own()
        .filter((a) => !group || a.grp === group)
        .forEach((a) => chosen.add(a.id));
    render();
    return;
  }
  try {
    edit(k, i);
  } catch (e) {
    $("#error").textContent = e.message;
  }
});
window.onhashchange = () => {
  if (s) render();
};
load(true);
const source = new EventSource("/api/managed/events");
source.addEventListener("refresh", () => load());
setInterval(() => load(), 1000);
