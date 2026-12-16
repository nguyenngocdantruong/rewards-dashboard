# Rewards Dashboard

A companion dashboard for [microsoft-rewards-script](https://github.com/thenetsky/microsoft-rewards-script), driven entirely over HTTP by the bot's [Control API](https://github.com/thenetsky/microsoft-rewards-script/tree/v4/scripts/api) (`API_MODE=true`). It shows account status, point totals, and trends at `http://<host-ip>:8890`, and can start/stop/schedule runs and edit the bot's config.

For multi-user runs with a dashboard-managed account roster, see the [opt-in worker pool](docs/worker-pool.md). The existing stack keeps its single-bot behavior.
[Hướng dẫn chuyển dữ liệu và vận hành Worker Pool trên máy này](docs/migrate-worker-pool.vi.md)

[Multi-user Central, quyền Authentik, điều phối và chuyển 9 tài khoản](docs/managed-central.vi.md)

[Cập nhật dashboard cluster và bot trên máy từ xa, không build Central](docs/update-clusters.vi.md)

## Screenshots

| Desktop | Mobile |
| --- | --- |
| ![Desktop screenshot](./docs/Screenshot-dash.png) | ![Mobile screenshot](./docs/Screenshot-mobile.png) |

## Features
- **Local only** - all data is stored locally, your account data is your own.
- **Account overview** — points per account, run status, and error highlights
- **Point accumulation bars** — see trends and errors at a glance with daily blocks per account, with weekly dividers; hover for exact date/points/total
- **Passwordless codes** — displays passwordless two-digit codes with a live 60-second countdown so you never miss them in the logs
- **History** — parsed events stored in a local SQLite db so data survives restarts, independent of the bot's own in-memory log buffer
- **Theme support** — Includes themes: Nord, Dracula, Catppuccin, Gruvbox, Tokyo Night, and more!
- **Responsive** - Features a simplified mobile view

## Same-server Docker stack (Rewards Script v4.3.2 + cluster dashboard)

The root `compose.yaml` starts the upstream Rewards Script **v4.3.2** and this cluster dashboard as one Docker project. The dashboard connects to the bot's Control API over the private Compose network; port `3010` is not published on the host. Persistent script config/sessions are in `bot-config/` and `bot-sessions/`, and dashboard history is in a named Docker volume.

```bash
cp .env.example .env
# Set API_TOKEN to a long random value.
# Add the Rewards Script account variables (ACCOUNT_1_EMAIL, etc.) described in the upstream v4.3.2 README.
docker compose up -d --build
```

Open `http://<host-ip>:8890`. The cluster dashboard does not require a browser login. `RUN_ON_START` is false so the bot will not begin running tasks on deployment; start it from the dashboard or configure the upstream schedule when ready. The API token is shared only between the script and dashboard.

To run only a cluster dashboard against a bot installed elsewhere, use `compose.cluster.yaml` with `.env.cluster` as described below.

> [!CAUTION]
> The dashboard can edit and reveal the bot's config and change its schedule. The Compose stack enables the matching Control API permissions so those dashboard controls work. Keep the API token private.

## Multi-cluster setup (two separate deployments)

The cluster dashboard and central dashboard are separate Docker projects. Put them on the same server or on different servers; only the central server needs to be reachable from the cluster dashboards.

### A. Cluster server — bot dashboard that sends snapshots

`compose.cluster.yaml` runs only the cluster dashboard. The bot's Control API can be in another container/network or on another host. Give the dashboard a network path to `CONTROL_API_URL` and keep `CONTROL_API_TOKEN` equal to the bot's `API_TOKEN`.

```bash
cp cluster.env.example .env.cluster
# Edit .env.cluster: set CONTROL_API_URL and CONTROL_API_TOKEN.
docker compose --env-file .env.cluster -f compose.cluster.yaml up -d --build
```

Open **Cluster sync** in the cluster dashboard and enter:

- **Cluster name**: a stable unique name for this server, such as `home-vps`.
- **Backend endpoint**: `https://rewards.dantruong.cv` (or the central server's private URL).
- **Port**: leave empty for the HTTPS tunnel/default port, or enter the private backend port when using HTTP directly.
- **Backend API token**: the `AGGREGATOR_API_TOKEN` configured on the central server.

Press **Test connection** before **Save configuration**. Saving sends the first full snapshot. Later full snapshots are sent when a bot run completes or when an operator presses **Send snapshot now** in **Cluster sync**. While sync is enabled, the sender also posts a small heartbeat to `POST /api/ping` every 15 minutes. The heartbeat updates presence without replacing the stored snapshot. Each full snapshot includes the account roster, current and last-run points, recent runs, task results, and daily activity/balance summaries for the last 30 Rewards days.

Each cluster dashboard keeps a stable **Cluster ID** in its local configuration. Keep that ID when changing the cluster name so the central dashboard updates the same cluster. To reserve a cluster in Rewards Central first, register it there and paste its ID into the sender's Cluster ID field.

### B. Central server — receives and combines clusters

The central project lives in `reward-dashboard-back/` and does not need the bot or the cluster dashboard installed. On that server:

```bash
cd reward-dashboard-back
cp .env.example .env
# Set long random values for all three credentials in .env.
docker compose up -d --build
```

The compose file binds the app to `127.0.0.1:18084` on the host and persists received snapshots in a named Docker volume. Set up the Cloudflare Tunnel (or another HTTPS reverse proxy) to forward the hostname to `http://127.0.0.1:18084`. Place the service behind Authentik forward auth. Strip client-supplied identity headers at the edge and forward verified username, UID and groups. Only admin users can access the legacy dashboard. Other users land on the managed workspace after approval. Cluster POSTs use `AGGREGATOR_API_TOKEN` as a Bearer token.

### REST API

The receiver offers:

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/test` | Validate connectivity and the Bearer token before saving a cluster configuration. |
| `POST` | `/api/ingest` | Receive and replace the latest snapshot for a `clusterName`. Requires the Bearer token. |
| `POST` | `/api/ping` | Refresh cluster presence without uploading or replacing snapshot data. Requires the Bearer token and a registered `clusterId`. |
| `GET`, `POST` | `/api/managed` | User workspace and admin controls. Requires Authentik. |
| `POST` | `/api/agent` | Managed worker communication. Requires a cluster-specific token. |
| `POST` | `/api/logout` | End the current browser session. |
| `GET` | `/api/session` | Return the current browser session status. |
| `GET` | `/api/dashboard` | Read combined cluster/account data, online state, daily gains, account status counts, and point history. Requires a browser session. |
| `GET` | `/api/cluster/{name}` | Read one cluster snapshot. Requires a browser session. |
| `POST` | `/api/clusters` | Register a pending cluster; optionally provide its stable `clusterId`. Requires a browser session. |
| `PATCH` | `/api/clusters/{id}` | Change a cluster's display name. Requires a browser session. |
| `POST` | `/api/clusters/{id}/approve` | Approve a pending cluster. Its next snapshot is retained. Requires a browser session. |
| `DELETE` | `/api/clusters/{id}` | Delete a cluster and revoke its sender ID. Requires a browser session. |
| `GET` | `/api/health` | Container health check. |

The central dashboard and its REST receiver store account emails and activity details. Keep tokens private and use HTTPS. Keep the origin accessible only to the trusted reverse proxy.

Central rejects local password login. Managed clusters use the same SSO requirement. Legacy deployments retain their existing cluster authentication.

Rewards Central considers a cluster online when it has received a heartbeat or snapshot in the last 30 minutes. New dashboards send heartbeats every 15 minutes; legacy dashboards remain compatible because every accepted `/api/ingest` snapshot also refreshes presence. Clusters go offline when neither signal arrives for 30 minutes. Central also shows today's and yesterday's Rewards-day gains and a combined point-balance chart for 7 or 30 days. It summarizes account outcomes and supports email search, status filtering, sorting by points or last run, a 15-second page refresh toggle, error-detail tooltips, and expand/collapse all clusters. Daily gains and history use the activity summaries sent with full snapshots.

New cluster IDs appear under **Awaiting approval**. Their account details are not stored or included in combined totals until approved. Existing clusters are kept approved during the database migration. Rewards Central can register a pending cluster, rename an existing cluster, approve a new cluster, and delete/revoke a cluster ID.

> [!WARNING]
> Both services need to share a Docker network so the dashboard can reach the Control API by container name. 
> The easiest way to do this is copy the full rewards-dashboard service into your script's compose.yaml. See [sample-stack-compose.yaml](sample-stack-compose.yaml)
> Alternatively, create a docker network (e..g, `rewards`), and add the following to both the script and the dash compose.yaml

```yaml
  networks:
    - rewards

networks:
  rewards:
    driver: bridge
    external: true

```

## Quick start (Bare metal)
Requires Node 22.13+ (uses the built-in `node:sqlite`). Zero npm packages.

```bash
# in the bot repo
API_TOKEN=some-long-random-string node scripts/api/server.js
```

Then point the dashboard at it - `CONTROL_API_TOKEN` must equal the API's `API_TOKEN`:

```bash
cp .env.example .env      # edit CONTROL_API_URL + CONTROL_API_TOKEN
npm start                 # http://localhost:8890
```

## Authentication
The cluster dashboard does not require browser login. Its connection to the
Rewards Script Control API still uses `CONTROL_API_TOKEN`, which must match the
API's `API_TOKEN` when the Control API requires a token.


## Optional API flags

Two features are gated on the _API_ side, and are off by default:

| Set on the Control API         | What it unlocks                                                                                                       |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `API_ALLOW_CONFIG_WRITE=true`  | The **Config** tab can save changes. Without it, config is read-only and saving returns a 403 (the tab tells you so). |
| `API_ALLOW_CONFIG_REVEAL=true` | The **Config** tab's "reveal secrets" toggle. Without it, webhook URLs and tokens stay `***REDACTED***`.              |

---

## Tabs

**Overview** - stat cards (accounts, combined balance, last run, accounts in error, next scheduled run), a live run panel with a progress bar and per-account rows while the bot is working, and a recent-activity feed.

**Accounts** - every configured account, joined with what the logs actually observed: current balance, daily accumulation bars, today's gain, success/error state, current streak, streak protection status and remaining protection days, and a details drawer (slot, geo, language, TOTP, recovery email, proxy, lifetime collected). Accounts live in the bot's `.env`, so this tab reports on them rather than editing them.

**Logs** - live log viewer over SSE. Level filter, text search, pause (buffers while paused), autoscroll, load-more, download, clear.

**Runs** - points collected per day (14/30/90-day views) plus a run history table, and a collapsible list of process exits pulled from the API - which catches crashes that never made it to a `RUN-END` line. A run that dies mid-flight is closed out and marked **Crashed** with its exit code, instead of sitting at "running" forever.

**Schedule** - the dashboard's own cron. Presets, a live-validated cron field with a plain-English description, account exclusions, missed-run recovery, "skip if already running", next/last run times and the last result. It's stored in the dashboard's database and fires a run by pressing Start on the API for you.

**Config** - the bot's `config.json`. Quick toggles for the common booleans, plus a raw JSON editor. Saving sends a **PATCH of only the fields you changed**, never a full document - so the redacted webhook secrets in your view can't be written over the real ones. If you do edit a redacted field, the save is refused with an explanation. Validation errors from the bot's own validator come back inline.

**Diagnostics** - the bot's error captures. Error text, screenshot, and the HTML dump, streamed through the dashboard.

Above the tabs, a control strip is always visible: **Start**, **Stop**, **Restart**, and behind the ⋮ menu, **Force stop** and **Shut down API**. Login approval codes appear at the top of the page the moment they show up in the logs, with a countdown.

---

## How it works

**One SSE connection, fanned out.** The server holds a single event stream to the Control API and broadcasts to every open tab (`lib/eventHub.js`), with `Last-Event-ID` resume and reconnect backoff. Ten tabs open still means one connection to the bot.

**Two data paths.** Log lines go to the browser live, _and_ through the parser into SQLite (`lib/store.js`). The API keeps a 2,000-line in-memory buffer that dies with the process; the dashboard's point history, run records, activity and schedule survive restarts of both.

**Live points.** The bot prints its balance and every gain as it earns them, and the API folds those lines into a running tally (`GET /points`). So the Overview shows points climbing _during_ a run, not just the final total. When an account finishes, the live tally is replaced by the authoritative `ACCOUNT-END` numbers.

**Separate authentication layers.** `CONTROL_API_TOKEN` is sent only from the dashboard to the Control API as a Bearer token and must match the API's `API_TOKEN`. Browser access uses the optional `DASHBOARD_USERNAME` and `DASHBOARD_PASSWORD` pair instead.

**No dependencies.** Charts are hand-rolled inline SVG (`public/charts.js`) that read their colors from CSS variables, so they follow the theme and work offline. The 14 themes from the original dashboard are untouched.

---

## Environment

| Variable              | Default                                |                                                                                           |
| --------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------- |
| `CONTROL_API_URL`     | `http://microsoft-rewards-script:3010` | Where the Control API listens                                                             |
| `CONTROL_API_TOKEN`   | -                                      | Bearer token sent to the Control API; must match the API's `API_TOKEN`                    |
| `PORT`                | `8890`                                 |                                                                                           |
| `TZ`                  | `UTC`                                  | Buckets points into days - set it                                                         |
| `DASHBOARD_TITLE`     | `Microsoft Rewards`                    | Header title                                                                              |
| `POLL_MS`             | `5000`                                 | Status poll interval (logs are streamed)                                                  |
| `LOG_REPLAY`          | `300`                                  | Log lines to replay when the stream connects                                              |
| `DATA_DIR`            | `./data`                               | Where `dashboard.sqlite` lives - the only folder anything writes to. Docker sets `/data`. |

---

## Troubleshooting

**"Control API unreachable"** - the dashboard can't open a TCP connection. Check `CONTROL_API_URL`. In Docker, `localhost` means the dashboard's own container: use the API's service name, or `host.docker.internal` with `extra_hosts`.

**"Control API rejected our token"** - `CONTROL_API_TOKEN` ≠ `API_TOKEN`.

**Saving config returns 403** - the API was started without `API_ALLOW_CONFIG_WRITE=true`.

**Daily bars roll over at the wrong time** - `TZ` isn't set.

**A scheduled run didn't fire** - check the Schedule tab's missed-run policy, excluded accounts, and "Last result".

## Support

If you've found this project helpful and would like to support further development, please consider donating. Thank you:

[![Donate with PayPal](https://img.shields.io/badge/PayPal-00457C?logo=paypal&logoColor=white)](https://www.paypal.com/cgi-bin/webscr?cmd=_donations&business=R4QX73RWYB3ZA)
[![Liberapay](https://img.shields.io/badge/Liberapay-F6C915?logo=liberapay&logoColor=black)](https://liberapay.com/cammarata.m/)
[![Ko-fi](https://img.shields.io/badge/Ko--fi-FF5E5B?logo=ko-fi&logoColor=white)](https://www.ko-fi.com/mgrimace)
[![Buy Me A Coffee](https://img.shields.io/badge/Buy%20Me%20A%20Coffee-FFDD00?logo=buymeacoffee&logoColor=black)](https://www.buymeacoffee.com/cammaratam)

### Rewards Central reward planning

The central dashboard now includes **Kế hoạch đổi quà**: opt-in cluster wallets, four editable reward/income defaults, persisted SQLite configuration, forecast schedules, support bounds, long-term simulation, strategy and risk comparisons, and a ledger for confirmed external transactions. Forecast income never changes real balances. No clusters are enrolled automatically and no provider redemption API is called.

See [the planner assumptions, proof, API, and verified sample](docs/reward-planner.md). Run `npm test` in `reward-dashboard-back/` for the planner and persistence checks.
