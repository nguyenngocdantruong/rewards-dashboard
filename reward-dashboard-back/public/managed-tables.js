"use strict";
// Each table owns its filters. Only raw, explicitly selected display fields are searched.
const managedTables = (() => {
  const collator = new Intl.Collator("vi", { numeric: true, sensitivity: "base" });
  const fold = (x) =>
    String(x ?? "")
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replaceAll("đ", "d");
  function compare(a, b, dir) {
    if (a == null || b == null) return Number(a == null) - Number(b == null);
    if (Array.isArray(a) && Array.isArray(b)) {
      for (let i = 0; i < Math.max(a.length, b.length); i++) {
        const result = compare(a[i], b[i], dir);
        if (result) return result;
      }
      return 0;
    }
    return dir * (typeof a === "number" && typeof b === "number" ? a - b : collator.compare(a, b));
  }
  function matching({ rows, columns, filters, extra }, state) {
    const terms = fold(state.q).trim().split(/\s+/).filter(Boolean);
    const checks = filters.filter((f) => state[f.key] !== "");
    const result = rows.filter((row) => {
      for (const { key, get, type } of checks) {
        const value = get(row),
          filter = state[key];
        if (type === "min" || type === "max") {
          if (value == null || (type === "min" ? value < Number(filter) : value > Number(filter)))
            return false;
        } else if (Array.isArray(value) ? !value.includes(filter) : String(value) !== filter) return false;
      }
      if (!terms.length) return true;
      const text = fold([...columns.map(([, get]) => get?.(row)), extra?.(row)].join(" "));
      return terms.every((word) => text.includes(word));
    });
    const key = columns[state.sort]?.[1];
    if (key) result.sort((a, b) => compare(key(a), key(b), state.dir));
    return result;
  }
  function create({ esc, option, icon, render, onSearch }) {
    const states = new Map(),
      models = new Map();
    const choices = (label, entries, value) =>
      option("", label, value) + entries.map(([id, text]) => option(id, text, value)).join("");
    function control(id, f, state) {
      const attrs = `id="${f.key === "group" ? "group" : id + "-" + f.key}" data-filter="${f.key}" aria-label="${esc(f.label)}"`;
      if (f.type)
        return `<label>${esc(f.label)}<input type="number" min="0" inputmode="numeric" ${attrs} value="${esc(state[f.key])}"></label>`;
      const input = `<select ${attrs}>${choices(f.all || "Tất cả", f.options, state[f.key])}</select>`;
      return f.main ? input : `<label>${esc(f.label)}${input}</label>`;
    }
    function results(model, state, visible) {
      const { id, rows, columns, empty, selected } = model;
      if (!visible.length)
        return `<div class="empty">${rows.length ? "Không có kết quả phù hợp. Thử đổi từ khóa hoặc bộ lọc." : esc(empty || "Chưa có dữ liệu")}</div>`;
      const heads = columns.map(([title, get], i) => {
        if (!get) return `<th scope="col">${esc(title)}</th>`;
        const sort = state.sort === i ? (state.dir === 1 ? "ascending" : "descending") : "none";
        return `<th scope="col" aria-sort="${sort}"><button type="button" id="${id}-sort-${i}" data-order="${i}" title="Sắp xếp theo ${esc(title)}">${esc(title)}${icon(sort === "none" ? "sort" : sort === "ascending" ? "up" : "down")}</button></th>`;
      });
      const body = visible
        .map(
          (row) =>
            `<tr${selected?.(row) ? ' class="picked"' : ""}>${columns.map(([, get, cell]) => `<td>${cell ? cell(row) : esc(get(row))}</td>`).join("")}</tr>`,
        )
        .join("");
      return `<div class="scroll"><table aria-label="${esc(model.label)}"><thead><tr>${heads.join("")}</tr></thead><tbody>${body}</tbody></table></div>`;
    }
    function table(model) {
      const { id, rows, columns, label, filters = [], tools = "", placeholder } = model;
      model.filters = filters;
      models.set(id, model);
      const state = states.get(id) ?? { q: "", sort: -1, dir: 1, open: false };
      states.set(id, state);
      for (const f of filters) {
        if (!f.type && !f.options) {
          const values = rows
            .flatMap((r) => f.get(r))
            .filter((v) => v != null && v !== "")
            .map(String);
          f.options = [...new Set(values)].sort(collator.compare).map((v) => [v, v]);
        }
        state[f.key] ??= f.initial ?? "";
        // A live refresh can remove the last match. Keep the filter until the user resets it.
        if (!f.type && state[f.key] && !f.options.some(([value]) => value === state[f.key])) {
          f.options.push([state[f.key], f.key === "owner" ? "Chủ sở hữu không còn tài khoản" : state[f.key]]);
        }
      }
      const advanced = filters.filter((f) => !f.main);
      const quick = filters.filter((f) => f.main);
      const active = advanced.filter((f) => state[f.key] !== "").length;
      const visible = matching(model, state);
      model.onRows?.(visible, state);
      const narrowOrder = columns.flatMap(([title, get], i) =>
        get
          ? [
              ["+" + i, title + " ↑"],
              ["-" + i, title + " ↓"],
            ]
          : [],
      );
      const order = state.sort < 0 ? "" : (state.dir === 1 ? "+" : "-") + state.sort;
      return `<div class="data-grid" data-grid="${id}">
       <div class="findbar">
        <label class="findbox">${icon("search")}<input type="search" id="${id}-search" data-filter="q" aria-label="Tìm trong ${esc(label)}" placeholder="${esc(placeholder || "Tìm kiếm…")}" value="${esc(state.q)}" autocomplete="off"></label>
        ${quick.map((f) => control(id, f, state)).join("")}
        ${advanced.length ? `<button type="button" id="${id}-expand" data-grid-action="expand" aria-expanded="${state.open}" aria-controls="${id}-more">${icon("filter")}Bộ lọc<span class="filter-total" ${active ? "" : "hidden"}>${active}</span></button>` : ""}
        <select class="mobile-order" id="${id}-order" aria-label="Sắp xếp ${esc(label)}" data-mobile-order>${choices("Sắp xếp", narrowOrder, order)}</select>
        <div class="summary"><span class="count" aria-live="polite">${visible.length}/${rows.length}</span><button type="button" id="${id}-reset" data-grid-action="reset" class="link" title="Đặt lại tìm kiếm, lọc và sắp xếp" aria-label="Đặt lại ${esc(label)}">${icon("refresh")}</button></div>
       </div>
       ${advanced.length ? `<div class="filter-fields" id="${id}-more" ${state.open ? "" : "hidden"}>${advanced.map((f) => control(id, f, state)).join("")}</div>` : ""}
       ${tools}<div class="result">${results(model, state, visible)}</div>
      </div>`;
    }
    function handle(e) {
      const target = e.target.closest("button,input,select");
      const grid = target?.closest("[data-grid]");
      if (!grid) return;
      const id = grid.dataset.grid,
        state = states.get(id),
        model = models.get(id);
      const { filter, order, gridAction, mobileOrder } = target.dataset;
      if (e.type === "click") {
        if (gridAction === "reset") states.delete(id);
        else if (gridAction === "expand") state.open = !state.open;
        else if (order != null) {
          const index = Number(order);
          state.dir = state.sort === index ? -state.dir : 1;
          state.sort = index;
        } else return;
      } else if (e.type === "change" && target.tagName === "SELECT") {
        if (mobileOrder != null) {
          state.sort = target.value ? Number(target.value.slice(1)) : -1;
          state.dir = target.value.startsWith("-") ? -1 : 1;
        } else if (filter) state[filter] = target.value;
        else return;
      } else if (e.type === "input" && filter && target.tagName === "INPUT") {
        state[filter] = target.value;
        // Leave the input in the DOM while typing, including Vietnamese IME composition.
        const visible = matching(model, state);
        model.onRows?.(visible, state);
        const result = grid.querySelector(".result"),
          left = result.querySelector(".scroll")?.scrollLeft;
        result.innerHTML = results(model, state, visible);
        if (left && result.firstElementChild) result.firstElementChild.scrollLeft = left;
        grid.querySelector(".count").textContent = visible.length + "/" + model.rows.length;
        const badge = grid.querySelector(".filter-total");
        if (badge) {
          const count = model.filters.filter((f) => !f.main && state[f.key] !== "").length;
          badge.hidden = !count;
          badge.textContent = count;
        }
        onSearch(id);
        return;
      } else return;
      render();
    }
    for (const type of ["click", "change", "input"]) document.addEventListener(type, handle);
    return {
      table,
      state: (id) => states.get(id),
      clear: () => {
        states.clear();
        models.clear();
      },
    };
  }
  return { create, matching };
})();
if (typeof module !== "undefined") module.exports = managedTables;
