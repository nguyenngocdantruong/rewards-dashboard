import { escapeHtml, escapeAttr, fmtDuration, toast } from "../util.js";

const fields = [
  ["EMAIL", "Email", "email"],
  ["PASSWORD", "Password", "password"],
  ["TOTP_SECRET", "TOTP secret", "password"],
  ["RECOVERY_EMAIL", "Recovery email"],
  ["GEO_LOCALE", "Region (auto)"],
  ["LANG_CODE", "Language (en)"],
  ["PROXY_URL", "Proxy URL"],
  ["PROXY_PORT", "Port", "number"],
  ["PROXY_USERNAME", "Proxy username"],
  ["PROXY_PASSWORD", "Proxy password", "password"],
];
export function mountPool(root, ctx, refresh) {
  const host = root.querySelector("#pool");
  host.innerHTML = `<div class="pool-tools">
    <strong id="poolCount"></strong>
    <button type="button" class="btn btn-small" id="poolImport">Import .env</button>
    <button type="button" class="btn btn-small" id="poolRestore">Restore</button>
    <input type="file" hidden id="poolFile" accept=".vault">
    <button type="button" class="btn btn-small" id="poolBackup">Encrypted backup</button>
    <button type="button" class="btn btn-primary btn-small" id="poolAdd">Add account</button>
    </div><div id="poolJobs"></div>
    <dialog class="pool-dialog" aria-labelledby="poolTitle"><form>
      <h2 id="poolTitle"></h2>
      <div class="pool-fields">${fields
        .map(
          ([name, title, type]) => `<label>${title}
        <input type="${type || "text"}" name="${name}" autocomplete="${type === "password" ? "new-password" : "off"}" ${name === "EMAIL" ? "required" : ""}>
        </label>`,
        )
        .join("")}</div>
      <label class="check"><input type="checkbox" name="PROXY_HTTP"> Use proxy for HTTP requests</label>
      <p class="hint" id="poolHint">Leave passwords and TOTP blank to keep existing values.</p>
      <p role="alert"></p>
      <div class="pool-tools"><button type="button" class="btn btn-danger" id="poolDelete">Remove account</button>
        <button type="button" class="btn" id="poolClose">Cancel</button>
        <button type="submit" class="btn btn-primary">Save</button></div>
    </form></dialog>`;
  const dialog = host.querySelector("dialog");
  const form = dialog.querySelector("form");
  let index;
  const error = dialog.querySelector('[role="alert"]');
  async function save(data) {
    try {
      const res = await ctx.api.changeAccount(data);
      dialog.close();
      form.reset();
      if (res.imported != null) toast(`Imported ${res.imported} accounts`, "success");
      await refresh();
    } catch (e) {
      if (dialog.open) error.textContent = e.message;
      else toast(e.message, "error");
    }
  }
  host.querySelector("#poolBackup").onclick = async () => {
    try {
      const { backup } = await ctx.api.changeAccount({ action: "backup" });
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob([backup], { type: "application/octet-stream" }));
      link.download = "accounts.vault";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    } catch (e) {
      toast(e.message, "error");
    }
  };
  const file = host.querySelector("#poolFile");
  host.querySelector("#poolRestore").onclick = () => file.click();
  file.onchange = async () => {
    if (!file.files.length) return;
    if (confirm("Add missing accounts from this backup? Existing accounts will stay unchanged.")) {
      await save({ action: "restore", values: await file.files[0].text() });
    }
    file.value = "";
  };
  host.querySelector("#poolImport").onclick = () => save({ action: "import" });
  host.querySelector("#poolClose").onclick = () => dialog.close();
  host.querySelector("#poolDelete").onclick = () => {
    if (confirm("Remove this account from the roster? History and sessions will remain."))
      save({ action: "delete", index });
  };
  root.addEventListener("click", async (e) => {
    const button = e.target.closest("[data-edit-account],#poolAdd,[data-cancel-job]");
    if (!button) return;
    try {
      if (button.dataset.cancelJob) {
        if (confirm("Stop this job and keep the other workers running?"))
          await ctx.api.cancelJob(button.dataset.cancelJob);
        return;
      }
      index = Number(button.dataset.editAccount) || null;
      const row = index ? (await ctx.api.pool()).accounts.find((a) => a.index === index) : null;
      if (index && !row) throw Error("Account no longer available");
      form.reset();
      error.textContent = "";
      for (const [name] of fields) form.elements[name].value = row?.fields[name] || "";
      form.elements.EMAIL.readOnly = !!index;
      form.elements.PROXY_HTTP.checked = row?.fields.PROXY_HTTP === "true";
      host.querySelector("#poolTitle").textContent = index ? "Edit account" : "Add account";
      host.querySelector("#poolDelete").hidden = !index;
      host.querySelector("#poolHint").hidden = !index;
      dialog.showModal();
    } catch (e) {
      toast(e.message, "error");
    }
  });
  form.onsubmit = (e) => {
    e.preventDefault();
    const values = Object.fromEntries(new FormData(form));
    values.PROXY_HTTP = String(form.elements.PROXY_HTTP.checked);
    for (const [name, , type] of fields) if (type === "password" && !values[name]) delete values[name];
    if (!values.PROXY_URL.trim()) {
      Object.assign(values, {
        PROXY_HTTP: "false",
        PROXY_USERNAME: "",
        PROXY_PASSWORD: "",
        PROXY_PORT: "0",
      });
    }
    save({ action: index ? "edit" : "add", index, values });
  };
}
export function updatePool(root, pool) {
  const host = root.querySelector("#pool");
  host.hidden = !pool;
  root.querySelector("#envNote").hidden = !!pool;
  if (!pool) return;
  const active = pool.jobs.filter((j) => j.phase !== "queued").length;
  host.querySelector("#poolCount").textContent =
    `Workers  ${active}/${pool.slots} active · ${pool.jobs.length - active} queued`;
  const jobs = host.querySelector("#poolJobs");
  const key = JSON.stringify(pool.jobs);
  if (jobs.dataset.key !== key) {
    jobs.dataset.key = key;
    jobs.innerHTML = pool.jobs
      .map(
        (j) => `<div class="pool-job">
      <span>${escapeHtml(j.emails.join(", "))}</span>
      <strong>${escapeHtml(j.phase)}</strong><span>${j.completed}/${j.emails.length} · ${j.gained} pts</span>
      <time></time><button type="button" class="btn btn-small" data-cancel-job="${escapeAttr(j.id)}" ${j.phase === "cleanup" ? "disabled" : ""}>Stop</button>
      </div>`,
      )
      .join("");
  }
  jobs.querySelectorAll("time").forEach((el, i) => {
    const job = pool.jobs[i];
    el.textContent = fmtDuration(
      Math.max(0, Math.floor((Date.now() - (job.started || job.created)) / 1000)),
    );
  });
}
