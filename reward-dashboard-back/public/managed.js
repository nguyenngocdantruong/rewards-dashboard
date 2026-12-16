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
  busy = false,
  saving = false;

const { icon, PATHS } = window.ICONS;
Object.assign(PATHS, {
  filter: '<path d="M3 4h18l-7 8v6l-4 2v-8z"/>',
  sort: '<path d="M7 20V4m-4 4 4-4 4 4m6-4v16m-4-4 4 4 4-4"/>',
  up: '<path d="M12 21V3m-7 7 7-7 7 7"/>',
  down: '<path d="M12 3v18m-7-7 7 7 7-7"/>',
  minus: '<path d="M5 12h14"/>',
  journal: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/>',
  send: '<path d="M3 10 21 3l-4 18-6-6-4 3 1-6-5-2zm5 2 8-5-5 8"/>',
  play: '<path d="M6 4.7Q6 3 7.6 4l12 7q1.8 1 0 2l-12 7Q6 21 6 19.3Z" fill="currentColor" stroke="none"/>',
  pause: '<path d="M8 5v14M16 5v14" stroke-width="3"/>',
  stop: '<rect x="5" y="5" width="14" height="14" rx="2"/>',
  transfer: '<path d="M3 7h17l-4-4m5 14H4l4 4"/>',
  bulk: '<path d="M3 4h16M3 10h9M3 16h5m3 5 1-4L20 9l3 3-8 8z"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/>',
  moon: '<path d="M21 13A9 9 0 0 1 11 3 9.1 9.1 0 1 0 21 13Z"/>',
});
const actionIcons = {
  view: "clock",
  none: "minus",
  start: "play",
  bulk: "bulk",
  all: "check",
  transfer: "transfer",
  schedule: "edit",
  pause: "pause",
  resume: "play",
  stop: "stop",
  force: "stop",
  maintenance: "settings",
  test: "activity",
  telegram: "settings",
  policy: "shield",
};
const navIcons = { accounts: "accounts", runs: "activity", settings: "settings", admin: "shield" };
function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const next = theme === "light" ? "tối" : "sáng";
  const button = $("#theme");
  button.title = "Chuyển sang giao diện " + next;
  button.setAttribute("aria-label", button.title);
  button.innerHTML = icon(theme === "light" ? "moon" : "sun");
}
function initTheme() {
  let theme;
  try {
    theme = localStorage.getItem("rewards.appearance");
  } catch {}
  setTheme(
    ["light", "dark"].includes(theme)
      ? theme
      : matchMedia("(prefers-color-scheme: light)").matches
        ? "light"
        : "dark",
  );
  $("#theme").onclick = () => {
    const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
    setTheme(next);
    try {
      localStorage.setItem("rewards.appearance", next);
    } catch {}
  };
  $("#logout").insertAdjacentHTML("afterbegin", icon("logout"));
}
initTheme();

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
function status(k) {
  const good = ["active", "completed"].includes(k),
    bad = ["failed", "suspended", "blocked", "rejected"].includes(k);
  return flag(
    names[k] || k,
    good ? "check" : bad ? "alert" : k === "running" ? "activity" : k === "paused" ? "pause" : "clock",
    good ? "good" : bad ? "bad" : k === "running" ? "live" : "warm",
  );
}
const action = (k, text, i = "", style = "") => {
  const glyph =
    actionIcons[k] ||
    (["account", "profile", "proxy", "cluster"].includes(k)
      ? i
        ? "edit"
        : "plus"
      : k.startsWith("del-")
        ? "trash"
        : null);
  return `<button type="button" class="${style}" data-do="${k}" data-id="${esc(i)}">${glyph ? icon(glyph) : ""}${esc(text)}</button>`;
};
const option = (v, t, current) =>
  `<option value="${esc(v)}" ${current === v ? "selected" : ""}>${esc(t)}</option>`;
const check = (name, title, value = false, v = "1") =>
  `<label class="check"><input type="checkbox" name="${name}" value="${esc(v)}" ${value ? "checked" : ""}>${esc(title)}</label>`;
const input = (name, title, value = "", type = "text", extra = "") =>
  `<label>${esc(title)}<input name="${name}" type="${type}" value="${esc(value)}" ${extra}></label>`;
const select = (name, title, options) =>
  `<label>${esc(title)}<select name="${name}">${options}</select></label>`;
const panel = (title, inside, tools = "", glyph = "settings") =>
  `<section class="panel"><div class="tools row spread"><h2>${icon(glyph)}${title}</h2>${tools}</div>${inside}</section>`;
const user = (i) => esc(s.users?.find((u) => u.id === i)?.username || "Tôi");
const own = () => s.accounts.filter((a) => a.uid === s.policy.uid);
const proxies = () => [
  ...s.proxies,
  ...s.clusters.flatMap((c) =>
    c.proxies.map((p) => ({ ...p, name: `${c.name} / ${p.name}${p.online ? "" : " · Ngoại tuyến"}` })),
  ),
  ...(s.clusters.some((c) => c.direct) ? [{ id: "direct", name: "IP trực tiếp" }] : []),
];
const getProfile = (current) =>
  select(
    "profile",
    "Cấu hình dùng chung",
    option("", "Mặc định", current) + s.profiles.map((p) => option(p.id, p.name, current)).join(""),
  );

let period = 7;
const when = (d) => d.slice(8, 10) + "/" + d.slice(5, 7);
function activityChart() {
  const points = new Map();
  for (const account of shown) {
    for (const [date, gained] of Object.entries(account.history ?? {}))
      points.set(date, (points.get(date) ?? 0) + gained);
  }
  const end = Date.parse(s.day + "T00:00:00Z");
  const days = Array.from({ length: period }, (_, i) => {
    const day = new Date(end - (period - i - 1) * 86400000).toISOString().slice(0, 10);
    return { day, value: points.get(day) };
  });
  const today = days.at(-1).value;
  const hasData = days.some((x) => x.value != null);
  const total = days.reduce((sum, x) => sum + (x.value ?? 0), 0);
  const peak = Math.max(...days.map((d) => d.value ?? 0), 1);
  const bars = days
    .map(({ day, value }, i) => {
      const label = when(day);
      const show = period === 7 || i === 0 || i === 29 || i % 6 === 0;
      const height = Math.max(0, ((value ?? 0) / peak) * 91);
      const detail = `${i === period - 1 ? "Hôm nay" : label} · ${value == null ? "Chưa có dữ liệu" : fmt(value) + " điểm"}`;
      return `<button type="button" class="column${i === period - 1 ? " today" : ""}" aria-label="${esc(detail)}" data-day="${i}" tabindex="${i === period - 1 ? 0 : -1}">
    ${period === 7 ? `<span class="bar-value">${fmt(value)}</span>` : ""}
    <svg viewBox="0 0 32 100" preserveAspectRatio="none" aria-hidden="true">
      ${height > 0 ? `<rect x="1" y="${100 - height}" width="30" height="${height}" rx="2" ry="2"/>` : `<path class="baseline" d="M2 99H30" ${value == null ? 'stroke-dasharray="2 3"' : ""}/>`}
    </svg>
    <span class="tick">${show ? label : ""}</span></button>`;
    })
    .join("");
  return `<section class="panel activity">
   <div class="row spread"><h2>${icon("chart")} Điểm đã nhận</h2>
     <div role="group" aria-label="Khoảng thống kê" class="range">${[7, 30].map((n) => `<button type="button" aria-pressed="${period === n}" data-do="range" data-id="${n}">${n} ngày</button>`).join("")}</div>
   </div>
   <div class="row spread totals"><div><strong>${hasData ? fmt(total) : "—"}</strong> <span class="muted">${esc(chartCaption)}</span></div>
   <output id="readout">${today != null ? "Hôm nay · " + fmt(today) + " điểm" : when(days[0].day) + " – " + when(s.day)}</output></div>
   ${hasData ? `<div class="plot days-${period}" role="group" aria-label="Điểm từng ngày. Dùng phím mũi tên để xem từng ngày.">${bars}</div>` : `<p class="empty">Chưa ghi nhận điểm trong ${period} ngày này.</p>`}
 </section>`;
}
function schedulePanel() {
  const enabled = !!s.schedule;
  const profile = s.profiles.find((p) => p.id === s.schedule?.profile);
  return `<section class="panel agenda">
   <div class="row spread"><h2>${icon("calendar")} Lịch hằng ngày</h2>${action("schedule", "Chỉnh lịch", "", "link")}</div>
   <div class="row scheduleTime">${icon("clock")}<strong>${enabled ? esc(s.schedule.time) : "Chưa bật"}</strong>${enabled ? `<span class="muted">Giờ Việt Nam</span>` : ""}</div>
   ${enabled ? `<div class="agendaDetails">${s.schedule.accounts.length} tài khoản · ${esc(profile?.name || "Cấu hình mặc định")}</div>` : ""}
   <p>${enabled ? "Bỏ qua tài khoản đã hoàn tất hôm nay hoặc đang chạy." : "Chọn giờ và tài khoản để chạy tự động một lần mỗi ngày."}</p>
 </section>`;
}

let shown = [],
  chartCaption = "";
const username = (id) =>
  s.users?.find((x) => x.id === id)?.username || (id === s.policy.uid ? "Tôi" : "Không khả dụng");
const machine = (id) => s.clusters.find((c) => c.id === id)?.name || (id ? "Không khả dụng" : "Tự chọn");
const filter = (key, label, get, opts = {}) => ({ key, label, get, ...opts });
const stateTitle = (k) => names[k] || k;
const bounds = (label, get) => [
  filter("min", "Tối thiểu " + label, get, { type: "min" }),
  filter("max", "Tối đa " + label, get, { type: "max" }),
];
const grids = managedTables.create({
  esc,
  option,
  icon,
  render,
  onSearch(id) {
    if (id !== "accounts") return;
    const chart = $(".activity");
    if (chart) chart.outerHTML = activityChart();
    syncSelection();
  },
});
const table = grids.table;
function accounts() {
  const byProxy = new Map(proxies().map((p) => [p.id, p]));
  const gains = new Map(s.stats.map((r) => [r.id, r.gained]));
  const rows = s.accounts.map((a) => {
    const p = byProxy.get(a.proxy);
    const shared = a.proxy.startsWith("ts:");
    const personal = !shared && a.proxy !== "direct";
    const privateName = personal && a.uid !== s.policy.uid;
    const node = shared ? s.clusters.find((c) => c.proxies.some((x) => x.id === a.proxy)) : null;
    const name =
      node?.proxies.find((x) => x.id === a.proxy)?.name ??
      (privateName ? "Proxy cá nhân" : (p?.name ?? "Chưa khả dụng"));
    const warn = (!p && !privateName) || p?.online === false;
    return {
      ...a,
      owner: username(a.uid),
      today: gains.get(a.id) ?? 0,
      connection: shared ? "Tailscale" : personal ? "Proxy cá nhân" : "IP trực tiếp",
      network: name,
      server: node?.name,
      alert: warn ? (p ? "Ngoại tuyến" : "Chưa khả dụng") : "",
      host: a.home ? machine(a.home) : "Chưa có phiên",
      session: !a.home ? "Chưa có phiên" : a.offline ? "Máy không khả dụng" : "Đã có phiên",
    };
  });
  const ownerList = [...new Set(rows.map((a) => a.uid))]
    .filter((id) => id !== s.policy.uid)
    .map((id) => [id, username(id)]);
  const accountTable = table({
    id: "accounts",
    label: "Tài khoản",
    rows,
    placeholder: "Tìm email, nhóm, proxy…",
    filters: [
      filter("group", "Nhóm", (a) => a.grp || "Chưa chia nhóm", { main: true, all: "Tất cả các nhóm" }),
      ...(s.admin
        ? [
            filter("owner", "Chủ sở hữu", (a) => a.uid, {
              main: true,
              all: "Tất cả tài khoản",
              initial: s.policy.uid,
              options: [[s.policy.uid, "Admin sở hữu"], ...ownerList],
            }),
          ]
        : []),
      filter("connection", "Loại kết nối", (a) => a.connection),
      filter("proxy", "Proxy", (a) => a.network),
      filter("host", "Máy có phiên", (a) => a.host),
      filter("session", "Trạng thái phiên", (a) => a.session),
      filter("availability", "Trạng thái kết nối", (a) => a.alert || "Không có cảnh báo"),
      filter("earned", "Điểm hôm nay", (a) => (a.today > 0 ? "Đã nhận điểm" : "Chưa nhận điểm")),
      ...bounds("tổng điểm", (a) => a.points),
    ],
    extra: (a) => [a.grp || "Chưa chia nhóm", a.connection, a.alert, a.server, a.owner, a.session].join(" "),
    columns: [
      [
        "",
        null,
        (a) =>
          a.uid === s.policy.uid
            ? `<input type="checkbox" aria-label="${esc(a.email)}" data-account="${esc(a.id)}" ${chosen.has(a.id) ? "checked" : ""}>`
            : "",
      ],
      [
        "Tài khoản",
        (a) => a.email,
        (a) =>
          `<strong>${esc(a.email)}</strong><small>${esc(a.grp || "Chưa chia nhóm")}</small>${s.admin && grids.state("accounts").owner !== s.policy.uid ? `<small class="owner-line">${icon("users")}${esc(a.owner)}</small>` : ""}`,
      ],
      ["Tổng điểm", (a) => a.points, (a) => `<span class="balance">${fmt(a.points)}</span>`],
      [
        "Hôm nay",
        (a) => a.today,
        (a) =>
          `<span class="${a.today > 0 ? "good" : "muted"}">${a.today > 0 ? "+" : ""}${fmt(a.today)}</span>`,
      ],
      [
        "Kết nối",
        (a) => a.network,
        (a) =>
          `<span class="network ${a.alert ? "warm" : ""}">${icon(a.alert ? "alert" : a.proxy === "direct" ? "globe" : "share")}<span>${esc(a.network)}${a.server ? `<small>${esc(a.server)}</small>` : ""}${a.alert && a.alert !== a.network ? `<small class="warm">${esc(a.alert)}</small>` : ""}</span></span>`,
      ],
      [
        "Máy có phiên",
        (a) => a.host,
        (a) =>
          a.home
            ? `<span class="machine ${a.offline ? "warm" : ""}">${icon(a.offline ? "alert" : "clusters")}<span><span class="mobileLabel">Phiên tại </span>${esc(a.host)}</span></span>${a.offline ? '<small class="warm">Máy không khả dụng</small>' : ""}`
            : '<span class="muted">Chưa có phiên</span>',
      ],
      [
        "Thao tác",
        null,
        (a) =>
          `${action("account", "Sửa", a.id, "link")} ${s.admin ? action("transfer", "Chuyển", a.id, "link") : ""}`,
      ],
    ],
    tools: `<div class="tools row spread">
   <div class="row group-tools">${action("all", "Chọn tất cả")}${action("none", "Bỏ chọn", "", "link")}</div>
   <div class="row selection">${action("bulk", "Sửa hàng loạt")}${action("start", "Chạy đã chọn", "", "primary")}</div>
  </div>`,
    onRows(visible, state) {
      shown = visible;
      chartCaption = [
        state.group || "Tất cả các nhóm",
        s.admin
          ? state.owner === s.policy.uid
            ? "Admin sở hữu"
            : state.owner
              ? username(state.owner)
              : "Tất cả chủ sở hữu"
          : "",
        `${visible.length} tài khoản`,
      ]
        .filter(Boolean)
        .join(" · ");
      const ids = new Set(visible.filter((a) => a.uid === s.policy.uid).map((a) => a.id));
      for (const id of chosen) if (!ids.has(id)) chosen.delete(id);
    },
    empty: "Thêm tài khoản để bắt đầu. Bạn có thể chọn proxy cá nhân hoặc proxy được cấp.",
  });
  return `<div class="row spread heading"><div><h1>Tài khoản kiếm điểm</h1><p>${s.admin ? `${s.accounts.length} tài khoản · ${own().length} của bạn` : `${own().length} tài khoản · ${s.manual}/${s.policy.manual} lượt chạy tay hôm nay`}</p></div>${action("account", "Thêm tài khoản", "", "primary")}</div>
 <div class="overview">${activityChart()}${schedulePanel()}</div>
 <section class="panel roster">${accountTable}</section>`;
}

function syncSelection() {
  const start = $('[data-do="start"]');
  if (!start) return;
  start.innerHTML = icon("play") + `Chạy đã chọn (${chosen.size})`;
  const count = shown.filter((a) => a.uid === s.policy.uid).length;
  const all = $('[data-do="all"]');
  all.disabled = !count;
  all.innerHTML = icon("check") + (s.admin && shown.length > count ? "Chọn của tôi" : "Chọn tất cả");
  start.disabled = !chosen.size || s.maintenance;
  $('[data-do="bulk"]').disabled = !chosen.size;
  $('[data-do="none"]').hidden = !chosen.size;
}
function bulkForm() {
  const groups = [
    ...new Set(
      own()
        .map((x) => x.grp)
        .filter(Boolean),
    ),
  ];
  return dialog(
    `Sửa ${chosen.size} tài khoản`,
    `<p>Chỉ các trường bạn chọn mới thay đổi.</p>` +
      select(
        "groupMode",
        "Nhóm",
        option("keep", "Giữ nguyên nhóm") +
          option("change", "Chọn hoặc tạo nhóm") +
          option("clear", "Bỏ khỏi nhóm"),
      ) +
      `<label id="groupField" hidden>Tên nhóm<input name="group" list="existingGroups" maxlength="100" disabled><datalist id="existingGroups">${groups.map((g) => option(g, g)).join("")}</datalist></label>` +
      select(
        "proxy",
        "Proxy hoặc IP trực tiếp",
        option("", "Giữ nguyên kết nối") +
          proxies()
            .map((p) => option(p.id, p.name))
            .join(""),
      ) +
      `<details><summary>Xem ${chosen.size} tài khoản đã chọn</summary><ul>${own()
        .filter((a) => chosen.has(a.id))
        .map((a) => `<li>${esc(a.email)}</li>`)
        .join("")}</ul></details>`,
    "bulk",
    "",
    "Áp dụng",
  );
}
function updateChart(el) {
  if (!el) return;
  const readout = $("#readout");
  readout.textContent = el.getAttribute("aria-label");
  for (const b of document.querySelectorAll(".column")) {
    b.classList.toggle("inspected", el === b);
    b.tabIndex = el === b ? 0 : -1;
  }
}
document.addEventListener("pointerover", (e) => updateChart(e.target.closest(".column")));
document.addEventListener("focusin", (e) => updateChart(e.target.closest(".column")));
document.addEventListener("keydown", (e) => {
  const bar = e.target.closest(".column");
  if (!bar || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
  e.preventDefault();
  const i = Number(bar.dataset.day);
  const index = e.key === "Home" ? 0 : e.key === "End" ? period - 1 : i + (e.key === "ArrowLeft" ? -1 : 1);
  $(`[data-day="${index}"]`)?.focus();
});

const flag = (text, glyph, tone = "muted") => `<span class="flag ${tone}">${icon(glyph)}${esc(text)}</span>`;
const yesNo = (v) => (v ? "Bật" : "Tắt");
const toggleFlag = (v) => flag(yesNo(v), v ? "check" : "minus", v ? "good" : "muted");
const nodeTitle = (c) => (c.maintenance ? "Bảo trì" : c.online ? "Online" : "Ngoại tuyến");
const nodeStatus = (c) =>
  flag(
    nodeTitle(c),
    c.maintenance ? "settings" : c.online ? "check" : "alert",
    c.maintenance ? "warm" : c.online ? "good" : "bad",
  );
const typeTitle = (c) => (c.priority ? "Ưu tiên" : "Thường");
const accessTitle = (c) => (c.vip ? "VIP" : "Chung");
const proxyNames = (c) => c.proxies.map((p) => p.name);
const nodeFilters = () => [
  filter("status", "Trạng thái", nodeTitle),
  filter("tier", "Phân loại", typeTitle),
  filter("access", "Quyền sử dụng", accessTitle),
  filter("proxy", "Proxy Tailscale", proxyNames),
  filter("health", "Tình trạng proxy", (c) => c.proxies.map((p) => (p.online ? "Online" : "Ngoại tuyến"))),
];
const proxyList = (c) =>
  `<div class="multi">${c.proxies.map((p) => flag(p.name + (p.online ? "" : " · Ngoại tuyến"), p.online ? "share" : "alert", p.online ? "good" : "warm")).join("") || "—"}</div>`;
const dateLabel = (t) => new Date(t).toLocaleDateString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" });
const modeLabel = (x) => (x.kind === "auto" ? "Tự động" : "Thủ công");
function logRows(r) {
  const byTask = new Map(r.tasks.map((t) => [t.id, t.account]));
  const emails = new Map(s.accounts.map((a) => [a.id, a.email]));
  return (
    s.logs
      .map(
        (l) =>
          `<div><time>${clock(l.t)}</time><span>${esc(emails.get(byTask.get(l.task)) || "Đã chuyển hoặc xóa")}</span> ${esc(l.message)}</div>`,
      )
      .join("") || "Chưa có log cho lượt này."
  );
}
function runs() {
  const r = s.runs.find((x) => x.id === s.selected);
  const active = r && ["waiting", "running", "paused", "draining", "stopping"].includes(r.state);
  const emails = new Map(s.accounts.map((a) => [a.id, a.email]));
  const who = (t) => emails.get(t?.account) || "Đã chuyển hoặc xóa";
  const states = filter("state", "Trạng thái", (x) => stateTitle(x.state));
  const history = table({
    id: "runs",
    label: "Các lượt chạy",
    placeholder: "Tìm lượt chạy, tài khoản…",
    rows: s.runs,
    empty: "Bạn chưa có lượt chạy nào.",
    filters: [
      states,
      filter("kind", "Cách chạy", modeLabel),
      filter("day", "Ngày chạy", (x) => x.day),
      ...(s.admin ? [filter("user", "Người chạy", (x) => username(x.uid))] : []),
    ],
    columns: [
      [
        "Bắt đầu",
        (x) => x.created,
        (x) =>
          action("view", clock(x.created), x.id, "link") +
          `<small>${esc(dateLabel(x.created))}</small><small>${modeLabel(x)}</small>`,
      ],
      [
        "Người chạy",
        (x) => username(x.uid),
        (x) =>
          `${user(x.uid)}<small>${x.tasks.filter((t) => t.state === "completed").length}/${x.tasks.length} hoàn tất</small>`,
      ],
      ["Trạng thái", (x) => stateTitle(x.state), (x) => status(x.state)],
    ],
    selected: (x) => x.id === r?.id,
    extra: (x) =>
      [x.day, dateLabel(x.created), clock(x.created), modeLabel(x), ...x.tasks.map(who)].join(" "),
  });
  let detail = "";
  if (r) {
    const tasks = table({
      id: "tasks",
      label: "Tài khoản trong lượt chạy",
      rows: r.tasks,
      placeholder: "Tìm tài khoản, máy chủ…",
      filters: [
        states,
        filter("cluster", "Cluster", (t) => machine(t.cluster)),
        ...bounds("điểm", (t) => t.gained),
      ],
      columns: [
        ["Tài khoản", who],
        ["Cluster", (t) => machine(t.cluster)],
        ["Trạng thái", (t) => stateTitle(t.state), (t) => status(t.state)],
        ["Điểm nhận", (t) => t.gained, (t) => fmt(t.gained)],
      ],
    });
    const controls = active
      ? `<div class="row">${s.admin && ["waiting", "running", "paused"].includes(r.state) ? (r.state === "paused" ? action("resume", "Tiếp tục", r.id) : action("pause", "Tạm dừng", r.id)) : ""}${!["draining", "stopping"].includes(r.state) ? action("stop", "Dừng sau nick này", r.id) : ""}${s.admin && r.state !== "stopping" ? action("force", "Force Stop", r.id, "danger") : ""}</div>`
      : "";
    detail = panel(
      `${user(r.uid)} · ${clock(r.created)}`,
      tasks +
        `<div class="tools row spread"><h3>${icon("journal")} Nhật ký</h3>${status(r.state)}</div><div class="logs">${logRows(r)}</div>`,
      controls,
      "activity",
    );
  }
  return `<h1>${s.admin ? "Điều phối lượt chạy" : "Lịch sử chạy"}</h1><p>Giờ Việt Nam · Cập nhật tự động</p><div class="split">${panel("Các lượt chạy", history, "", "clock")}<div>${detail}</div></div>`;
}
const searchRange = (p) => [p.min, p.max];
const accountRange = (p) => [p.delayMin ?? p.delay, p.delayMax ?? p.delay];
const duration = (range) => range.join("–") + " giây";
function settings() {
  const usage = (p) => own().filter((a) => a.proxy === p.id).length;
  return (
    `<h1>Thiết lập chạy</h1>` +
    panel(
      "Cấu hình",
      table({
        id: "profiles",
        label: "Cấu hình",
        rows: s.profiles,
        placeholder: "Tìm cấu hình…",
        filters: [
          filter("desktop", "Desktop", (p) => yesNo(p.desktop)),
          filter("mobile", "Mobile", (p) => yesNo(p.mobile)),
          filter("daily", "Daily set", (p) => yesNo(p.daily)),
        ],
        columns: [
          ["Tên", (p) => p.name],
          ["Desktop", (p) => yesNo(p.desktop), (p) => toggleFlag(p.desktop)],
          ["Mobile", (p) => yesNo(p.mobile), (p) => toggleFlag(p.mobile)],
          ["Daily set", (p) => yesNo(p.daily), (p) => toggleFlag(p.daily)],
          ["Giữa các tìm kiếm", searchRange, (p) => duration(searchRange(p))],
          ["Giữa hai tài khoản", accountRange, (p) => duration(accountRange(p))],
          ["", null, (p) => action("profile", "Sửa", p.id, "link")],
        ],
      }),
      action("profile", "Thêm cấu hình"),
      "settings",
    ) +
    panel(
      "Proxy cá nhân",
      table({
        id: "personal",
        label: "Proxy cá nhân",
        rows: s.proxies,
        placeholder: "Tìm proxy…",
        filters: [filter("usage", "Sử dụng", (p) => (usage(p) ? "Đã gán" : "Chưa gán"))],
        columns: [
          ["Tên", (p) => p.name],
          ["Tài khoản sử dụng", usage],
          ["", null, (p) => action("del-proxy", "Xóa", p.id, "link")],
        ],
      }),
      action("proxy", "Thêm proxy"),
      "share",
    ) +
    panel(
      "Máy chủ và proxy đã cấp",
      table({
        id: "machines",
        label: "Máy chủ và proxy",
        rows: s.clusters,
        placeholder: "Tìm máy chủ, proxy…",
        filters: [
          ...nodeFilters(),
          filter("direct", "IP trực tiếp", (c) => (c.direct ? "Cho phép" : "Không")),
        ],
        columns: [
          [
            "Máy chủ",
            (c) => c.name,
            (c) => esc(c.name) + (c.vip ? `<small>${flag("VIP", "crown", "warm")}</small>` : ""),
          ],
          ["Trạng thái", nodeTitle, nodeStatus],
          ["Proxy Tailscale", proxyNames, proxyList],
          [
            "IP trực tiếp",
            (c) => (c.direct ? "Cho phép" : "Không"),
            (c) => (c.direct ? flag("Cho phép", "check", "good") : flag("Không", "minus")),
          ],
        ],
      }),
      "",
      "clusters",
    ) +
    panel(
      "Telegram",
      `<div class="pad"><p>${s.telegram ? "Đang gửi kết quả sau mỗi tài khoản." : "Nhận kết quả từng tài khoản qua bot Telegram của bạn."}</p><details><summary>Cách lấy Bot Token và Chat ID</summary><p>Trong Telegram, mở @BotFather, gửi /newbot và làm theo hướng dẫn. Lưu token ở nơi riêng tư. Mở bot vừa tạo và bấm Start.</p><p>Gọi getUpdates của bot trên máy cá nhân và tìm message.chat.id trong tin nhắn bạn vừa gửi. Không chia sẻ phản hồi, URL chứa token hoặc ảnh chụp token.</p><code>curl -s "https://api.telegram.org/bot$BOT_TOKEN/getUpdates"</code></details></div>`,
      `<div class="row">${s.telegram ? action("test", "Gửi thử") : ""}${action("telegram", "Cấu hình Telegram")}</div>`,
      "send",
    )
  );
}

function admin() {
  const users = table({
    id: "users",
    label: "Duyệt và cấp quyền",
    rows: s.users.filter((u) => u.id !== "admin"),
    placeholder: "Tìm người dùng…",
    filters: [
      filter("status", "Trạng thái", (u) => stateTitle(u.status)),
      filter("vip", "Cluster VIP", (u) => (u.vip.length ? "Đã cấp" : "Chưa cấp")),
      filter("direct", "IP trực tiếp", (u) => (u.direct.length ? "Đã cấp" : "Chưa cấp")),
      filter("grant", "Proxy Tailscale", (u) => (u.grants.length ? "Đã cấp" : "Chưa cấp")),
    ],
    columns: [
      ["Authentik", (u) => u.username],
      ["Trạng thái", (u) => stateTitle(u.status), (u) => status(u.status)],
      ["Lượt tay / ngày", (u) => u.manual],
      ["Tài khoản", (u) => u.accounts],
      ["Worker", (u) => u.workers],
      ["Proxy Tailscale", (u) => u.grants.length],
      ["", null, (u) => action("policy", "Phân quyền", u.id)],
    ],
    empty: "Chưa có người dùng đăng nhập lần đầu.",
  });
  const nodes = table({
    id: "clusters",
    label: "Cluster",
    rows: s.clusters,
    placeholder: "Tìm cluster, proxy…",
    filters: [...nodeFilters(), filter("capacity", "Worker", (c) => (c.free > 0 ? "Còn chỗ" : "Hết chỗ"))],
    columns: [
      ["Tên", (c) => c.name],
      [
        "Phân loại",
        (c) => [typeTitle(c), accessTitle(c)],
        (c) =>
          `<div class="multi">${flag(typeTitle(c), c.priority ? "star" : "clusters", c.priority ? "warm" : "muted")}${flag(accessTitle(c), c.vip ? "crown" : "users", c.vip ? "warm" : "muted")}</div>`,
      ],
      ["Trạng thái", nodeTitle, nodeStatus],
      [
        "Worker trống",
        (c) => [c.free, c.slots],
        (c) => flag(`${c.free}/${c.slots}`, "activity", c.free ? "good" : "muted"),
      ],
      ["Proxy Tailscale", proxyNames, proxyList],
      ["", null, (c) => action("cluster", "Sửa", c.id)],
    ],
  });
  const audit = table({
    id: "audit",
    label: "Nhật ký quản trị",
    rows: s.audit,
    placeholder: "Tìm người, thao tác, đối tượng…",
    filters: [
      filter("actor", "Người thực hiện", (a) => a.actor),
      filter("action", "Thao tác", (a) => a.action),
      filter("day", "Ngày", (a) => dateLabel(a.t)),
    ],
    extra: (a) => dateLabel(a.t) + " " + clock(a.t),
    columns: [
      ["Thời gian", (a) => a.t, (a) => `${clock(a.t)}<small>${dateLabel(a.t)}</small>`],
      ["Người thực hiện", (a) => a.actor],
      ["Thao tác", (a) => a.action],
      ["Đối tượng", (a) => a.target],
    ],
  });
  return (
    `<div class="row spread"><h1>Quản trị</h1>${action("maintenance", s.maintenance ? "Kết thúc bảo trì" : "Bật bảo trì")}</div>` +
    panel("Duyệt và cấp quyền", users, "", "shield") +
    panel("Cluster", nodes, action("cluster", "Thêm cluster"), "clusters") +
    panel("Nhật ký quản trị", audit, "", "journal")
  );
}

function render() {
  if (s.accounts) for (const i of chosen) if (!own().some((x) => x.id === i)) chosen.delete(i);
  const page = $("#page");
  page.setAttribute("aria-busy", "false");
  if (s.policy.status !== "active") {
    grids.clear();
    shown = [];
    chosen.clear();
    $("#nav").innerHTML = "";
    page.innerHTML = `<h1>${status(s.policy.status)}</h1><p>Liên hệ quản trị viên để kích hoạt quyền sử dụng Rewards Central.</p>`;
    return;
  }
  const views = {
    accounts: ["Tài khoản", accounts],
    runs: ["Lượt chạy", runs],
    settings: ["Thiết lập", settings],
    ...(s.admin ? { admin: ["Quản trị", admin] } : {}),
  };
  tab = Object.hasOwn(views, location.hash.slice(1)) ? location.hash.slice(1) : "accounts";
  $("#nav").innerHTML =
    Object.entries(views)
      .map(
        ([k, [label]]) =>
          `<a href="#${k}" ${k === tab ? 'aria-current="page"' : ""}>${icon(navIcons[k])}${label}</a>`,
      )
      .join("") + (s.admin ? `<a href="/">${icon("home")}Tổng quan</a>` : "");
  const focused = document.activeElement;
  const caret = focused?.type === "search" ? [focused.selectionStart, focused.selectionEnd] : null;
  const selector =
    focused?.id && focused.closest("[data-grid]")
      ? "#" + CSS.escape(focused.id)
      : focused?.matches("[data-day],[data-account],[data-do]")
        ? Object.entries(focused.dataset)
            .map(([k, v]) => `[data-${k}="${CSS.escape(v)}"]`)
            .join("")
        : null;
  const old = $(".logs"),
    bottom = !old || old.scrollHeight - old.scrollTop - old.clientHeight < 40,
    top = old?.scrollTop;
  const scroll = [...document.querySelectorAll(".scroll")].map((x) => [x.scrollLeft, x.scrollTop]);
  page.innerHTML =
    (s.maintenance ? '<div class="note">Đang bảo trì. Các Run hiện tại được phép hoàn tất.</div>' : "") +
    views[tab][1]();
  syncSelection();
  if (selector && !$("#modal").open) {
    const element = page.querySelector(selector);
    element?.focus({ preventScroll: true });
    if (caret) element?.setSelectionRange(...caret);
  }
  if ($(".logs")) $(".logs").scrollTop = bottom ? $(".logs").scrollHeight : top;
  document.querySelectorAll(".scroll").forEach((x, i) => {
    if (scroll[i]) x.scrollTo(...scroll[i]);
  });
}

function dialog(title, body, k, i = "", submit = "Lưu") {
  const f = $("#editor");
  f.dataset.key = k;
  f.dataset.id = i;
  if (k === "bulk" || k === "start") f.dataset.accounts = JSON.stringify([...chosen]);
  else delete f.dataset.accounts;
  f.innerHTML = `<h2 id="dialogTitle">${esc(title)}</h2>${body}<div role="alert"></div><footer>${action("close", k ? "Hủy" : "Đóng")}${k ? `<button type="submit" class="${k === "force" ? "danger" : "primary"}">${submit}</button>` : ""}</footer>`;
  $("#modal").showModal();
}
function edit(k, i) {
  const a = s.accounts.find((x) => x.id === i),
    p = s.profiles.find((x) => x.id === i),
    c = s.clusters.find((x) => x.id === i),
    u = s.users?.find((x) => x.id === i);
  switch (k) {
    case "bulk":
      return bulkForm();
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
                    `${c.name} · ${c.priority ? "Ưu tiên" : "Thường"}${c.vip ? " · VIP" : ""}${!c.online ? " · Ngoại tuyến" : ""}`,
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
          `<fieldset><legend>Giữa các tìm kiếm</legend><div class="grid">${input("min", "Tối thiểu (giây)", p?.min ?? 30, "number", 'min="1" max="3600" required')}${input("max", "Tối đa (giây)", p?.max ?? 60, "number", 'min="1" max="3600" required')}</div></fieldset>` +
          `<fieldset><legend>Giữa hai tài khoản</legend><div class="grid">${input("delayMin", "Tối thiểu (giây)", p?.delayMin ?? p?.delay ?? 60, "number", 'min="0" max="3600" required')}${input("delayMax", "Tối đa (giây)", p?.delayMax ?? p?.delay ?? 180, "number", 'min="0" max="3600" required')}</div><small>Mỗi lần chuyển tài khoản, hệ thống chọn ngẫu nhiên trong khoảng này. Nhập hai số bằng nhau để chờ cố định.</small></fieldset>` +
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
function connection(online) {
  const sync = $("#sync");
  const state = online ? "good" : "bad";
  if (sync.className === state) return;
  sync.className = state;
  sync.title = online ? "Đã kết nối" : "Mất kết nối";
  sync.innerHTML = icon(online ? "check" : "alert") + sync.title;
}
let version = 0;
async function load(force = false) {
  if (busy && !force) return;
  const v = ++version;
  busy = true;
  try {
    const next = await api();
    if (v !== version) return;
    connection(true);
    if (next.policy.status !== "active" && $("#modal").open) $("#modal").close();
    // Keep table controls mounted during log-only refreshes.
    const visible = (snapshot) => {
      if (!snapshot) return snapshot;
      if (tab === "runs") return { ...snapshot, logs: undefined };
      if (tab === "admin") return { ...snapshot, logs: undefined, runs: undefined, selected: undefined };
      const { logs, runs, selected, audit, ...fields } = snapshot;
      return fields;
    };
    const changed = JSON.stringify(visible(next)) !== JSON.stringify(visible(s));
    const logsChanged = tab === "runs" && JSON.stringify(s?.logs) !== JSON.stringify(next.logs);
    s = next;
    if (force || changed) render();
    else if (logsChanged) {
      const pane = $(".logs"),
        run = s.runs.find((r) => r.id === s.selected);
      if (pane && run) {
        const bottom = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 40;
        pane.innerHTML = logRows(run);
        if (bottom) pane.scrollTop = pane.scrollHeight;
      }
    }
  } catch (e) {
    connection(false);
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
    if (b.action === "bulk") {
      chosen.clear();
      const filters = grids.state("accounts");
      if (filters.group && Object.hasOwn(b, "group")) filters.group = b.group;
      $("#feedback").textContent = `Đã cập nhật ${response.updated} tài khoản.`;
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
  if (b.action === "start" || b.action === "bulk") b.accounts = JSON.parse(f.dataset.accounts);
  const error = $("#editor [role=alert]");
  if (b.action === "bulk") {
    if (!b.proxy) delete b.proxy;
    if (b.groupMode === "clear") b.group = "";
    if (b.groupMode === "keep") delete b.group;
    delete b.groupMode;
    if (!Object.hasOwn(b, "group") && !b.proxy) {
      error.textContent = "Chọn nhóm hoặc kết nối cần thay đổi.";
      return;
    }
  }
  if (b.action === "profile" && (b.min > b.max || b.delayMin > b.delayMax)) {
    error.textContent = "Thời gian chờ tối đa phải bằng hoặc lớn hơn tối thiểu.";
    return;
  }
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
    syncSelection();
  }
  if (el.name === "groupMode") {
    const change = el.value === "change";
    $("#groupField").hidden = !change;
    const input = $("#groupField input");
    input.disabled = !change;
    input.required = change;
    if (change) input.focus();
  }
});
document.addEventListener("click", (e) => {
  updateChart(e.target.closest(".column"));
  const target = e.target.closest("[data-do]");
  if (!target) return;
  const k = target.dataset.do,
    i = target.dataset.id;
  $("#error").textContent = "";
  $("#feedback").textContent = "";
  if (k === "close") return $("#modal").close();
  if (k === "range") {
    period = Number(i);
    $(".activity").outerHTML = activityChart();
    $(`[data-do="range"][data-id="${period}"]`).focus({ preventScroll: true });
    return;
  }
  if (k === "view") {
    selected = i;
    return load(true);
  }
  if (k === "all" || k === "none") {
    chosen.clear();
    if (k === "all") shown.filter((a) => a.uid === s.policy.uid).forEach((a) => chosen.add(a.id));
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
  $("#feedback").textContent = "";
  if (s) render();
};
load(true);
const source = new EventSource("/api/managed/events");
source.addEventListener("refresh", () => load());
setInterval(() => load(), 1000);
