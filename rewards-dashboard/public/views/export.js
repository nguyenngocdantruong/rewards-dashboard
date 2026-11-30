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
    <section class="export-page" aria-labelledby="export-heading">
      <header class="export-page-head">
        <div>
          <h2 id="export-heading">Cluster sync</h2>
          <p>Send this cluster’s account and activity data to your central dashboard.</p>
        </div>
        <span class="export-state" data-enabled="${config.enabled ? "true" : "false"}">
          <span class="export-state-dot" aria-hidden="true"></span>
          ${config.enabled ? "Cluster sync enabled" : "Cluster sync disabled"}
        </span>
      </header>
      <div class="export-layout">
        <form id="exportForm" class="export-form">
          <div class="export-toggle-row">
            <div class="export-toggle-copy">
              <strong>Cluster sync</strong>
              <span>Send a small heartbeat every 15 minutes. Full snapshots go after runs finish or on request.</span>
            </div>
            <label class="export-switch" aria-label="Enable cluster sync">
              <input id="exportEnabled" type="checkbox" ${config.enabled ? "checked" : ""}>
              <span class="export-switch-track" aria-hidden="true"></span>
            </label>
          </div>

          <div class="export-fields">
            <label class="export-field">
              <span>Cluster name</span>
              <input class="input" id="exportName" maxlength="120" required value="${U.escapeAttr(config.clusterName || "")}" placeholder="e.g. home-server">
              <small>The label shown in Rewards Central. You can change it later without creating another cluster.</small>
            </label>
            <label class="export-field">
              <span>Cluster ID</span>
              <input class="input input--mono" id="exportId" maxlength="120" required value="${U.escapeAttr(config.clusterId || "")}" autocomplete="off" spellcheck="false">
              <small>Keep this ID to update the same cluster when its name changes. Paste an ID here if you reserved the cluster in Rewards Central.</small>
            </label>
            <div class="export-endpoint">
              <label class="export-field">
                <span>Backend endpoint</span>
                <input class="input" id="exportEndpoint" type="url" value="${U.escapeAttr(config.endpoint || "")}" placeholder="https://rewards.example.com" required>
                <small>Enter the central dashboard’s URL.</small>
              </label>
              <label class="export-field export-port">
                <span>Port <em>optional</em></span>
                <input class="input" id="exportPort" inputmode="numeric" value="${U.escapeAttr(config.port || "")}" placeholder="443">
                <small>Leave blank for HTTPS.</small>
              </label>
            </div>
            <label class="export-field">
              <span>Backend API token</span>
              <input class="input" id="exportToken" type="password" autocomplete="new-password" placeholder="${config.tokenConfigured ? "Saved · leave blank to keep current token" : "Paste AGGREGATOR_API_TOKEN"}">
              <small>Use the <code>AGGREGATOR_API_TOKEN</code> from the central backend’s <code>.env</code>.</small>
            </label>
          </div>

          <div class="export-actions">
            <div class="export-buttons">
              <button type="button" class="btn" id="exportTest" ${busy ? "disabled" : ""}><i class="ph ph-plugs-connected" aria-hidden="true"></i> Test connection</button>
              <button type="button" class="btn" id="exportSend" ${busy || !config.enabled ? "disabled" : ""}><i class="ph ph-paper-plane-tilt" aria-hidden="true"></i> Send snapshot now</button>
              <button type="submit" class="btn btn-primary" ${busy ? "disabled" : ""}><i class="ph ph-floppy-disk" aria-hidden="true"></i> Save configuration</button>
            </div>
            <span id="exportFeedback" class="export-feedback" data-kind="${messageKind}" role="status" aria-live="polite">${U.escapeHtml(message)}</span>
          </div>
        </form>

        <aside class="export-summary" aria-labelledby="export-summary-heading">
          <h3 id="export-summary-heading">Snapshot contents</h3>
          <p>Each full snapshot includes:</p>
          <ul>
            <li><i class="ph ph-users-three" aria-hidden="true"></i><span>Account roster and point totals</span></li>
            <li><i class="ph ph-chart-line-up" aria-hidden="true"></i><span>Point history, up to one year</span></li>
            <li><i class="ph ph-clock-counter-clockwise" aria-hidden="true"></i><span>Recent runs and task results</span></li>
            <li><i class="ph ph-calendar-check" aria-hidden="true"></i><span>30-day activity summaries</span></li>
          </ul>
          <div class="export-summary-foot">
            <i class="ph ph-arrows-clockwise" aria-hidden="true"></i>
            <span>Saving sends the first snapshot. Later snapshots follow completed runs or a manual send; lightweight heartbeats keep online status current.</span>
          </div>
        </aside>
      </div>
    </section>`;

  const values = () => ({
    enabled: U.$("#exportEnabled", root).checked,
    clusterName: U.$("#exportName", root).value.trim(),
    clusterId: U.$("#exportId", root).value.trim(),
    endpoint: U.$("#exportEndpoint", root).value.trim(),
    port: U.$("#exportPort", root).value.trim(),
    apiToken: U.$("#exportToken", root).value,
  });
  const setBusy = (on) => root.querySelectorAll("#exportTest, #exportSend, #exportForm button[type=submit]").forEach((button) => { button.disabled = on || (button.id === "exportSend" && !config.enabled); });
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
  U.$("#exportSend", root).addEventListener("click", async () => {
    busy = true; setBusy(true);
    try {
      const result = await api.sendClusterSnapshot();
      if (result.approvalRequired) {
        message = "Snapshot sent. This cluster is waiting for approval in Rewards Central.";
        messageKind = "success";
      } else {
        message = "Snapshot sent to Rewards Central.";
        messageKind = "success";
      }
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
      if (config.snapshotResult?.approvalRequired) {
        message = "Configuration saved. This cluster is waiting for approval in Rewards Central.";
        messageKind = "success";
      } else if (config.snapshotResult?.error) {
        message = `Configuration saved, but the first snapshot failed: ${config.snapshotResult.error}`;
        messageKind = "error";
      } else {
        message = "Configuration saved. The first snapshot was sent.";
        messageKind = "success";
      }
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
  const icon = messageKind === "success" ? "ph-check-circle" : "ph-warning-circle";
  el.innerHTML = message ? `<i class="ph ${icon}" aria-hidden="true"></i><span>${U.escapeHtml(message)}</span>` : "";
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
