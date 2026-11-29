import * as U from "../util.js";
import { api } from "../api.js";

let root = null;
let config = null;
let busy = false;
let message = "";
let messageKind = "";

function render() {
  if (!root || !config) return;
  root.innerHTML = `
    <section class="panel" aria-labelledby="export-heading">
      <div class="panel-head">
        <h2 id="export-heading">Send this cluster to the central dashboard</h2>
        <span class="panel-sub">REST API · snapshots every 60 seconds</span>
      </div>
      <p class="export-intro">Account balances, point history, recent runs, and task activity are sent to your central <code>reward-dashboard-back</code> instance.</p>
      <form id="exportForm" class="export-form">
        <label class="export-enabled"><input id="exportEnabled" type="checkbox" ${config.enabled ? "checked" : ""}> Enable automatic snapshots</label>
        <label>Cluster name<input class="input" id="exportName" maxlength="120" required value="${U.escapeAttr(config.clusterName || "")}" placeholder="e.g. home-server"></label>
        <div class="export-endpoint">
          <label>Backend endpoint<input class="input" id="exportEndpoint" type="url" value="${U.escapeAttr(config.endpoint || "")}" placeholder="https://rewards.dev8084.io.vn" required></label>
          <label class="export-port">Port <span class="export-optional">optional</span><input class="input" id="exportPort" inputmode="numeric" value="${U.escapeAttr(config.port || "")}" placeholder="443"></label>
        </div>
        <label>Backend API token<input class="input" id="exportToken" type="password" autocomplete="new-password" placeholder="${config.tokenConfigured ? "Saved · leave blank to keep current token" : "Paste the token from the backend .env"}"></label>
        <p class="export-help">For HTTPS tunnel URLs, leave Port empty. Use <code>http://host</code> and the backend's exposed port when both services are on a private network.</p>
        <div class="form-actions export-actions">
          <button type="button" class="btn" id="exportTest" ${busy ? "disabled" : ""}>Test connection</button>
          <button type="submit" class="btn btn-primary" ${busy ? "disabled" : ""}>Save configuration</button>
          <span id="exportFeedback" class="export-feedback" data-kind="${messageKind}" role="status" aria-live="polite">${U.escapeHtml(message)}</span>
        </div>
      </form>
    </section>`;

  const values = () => ({
    enabled: U.$("#exportEnabled", root).checked,
    clusterName: U.$("#exportName", root).value.trim(),
    endpoint: U.$("#exportEndpoint", root).value.trim(),
    port: U.$("#exportPort", root).value.trim(),
    apiToken: U.$("#exportToken", root).value,
  });
  const setBusy = (on) => root.querySelectorAll("#exportTest, #exportForm button[type=submit]").forEach((button) => { button.disabled = on; });
  U.$("#exportTest", root).addEventListener("click", async () => {
    const submitted = values();
    busy = true; setBusy(true);
    try {
      const result = await api.testClusterExport(submitted);
      message = result.message || "Connection verified."; messageKind = "success";
    } catch (error) {
      message = error.message; messageKind = "error";
    } finally { busy = false; setBusy(false); renderFeedback(); }
  });
  U.$("#exportForm", root).addEventListener("submit", async (event) => {
    event.preventDefault();
    const submitted = values();
    busy = true; setBusy(true);
    try {
      config = await api.saveClusterExport(submitted);
      message = "Configuration saved. The first snapshot is being sent."; messageKind = "success";
      render();
    } catch (error) {
      message = error.message; messageKind = "error";
      renderFeedback();
    } finally { busy = false; setBusy(false); }
  });
}

function renderFeedback() {
  const el = root && U.$("#exportFeedback", root);
  if (!el) return;
  el.textContent = message;
  el.dataset.kind = messageKind;
}

export default {
  id: "export",
  label: "Cluster sync",
  interval: 0,
  async mount(el) {
    root = el;
    try { config = await api.clusterExport(); render(); }
    catch (error) { root.innerHTML = `<p class="notice notice--error">${U.escapeHtml(error.message)}</p>`; }
  },
  unmount() { root = null; },
};
