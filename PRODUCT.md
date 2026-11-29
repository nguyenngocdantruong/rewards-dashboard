# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Self-hosted individual operator running `microsoft-rewards-script` in Docker on a desktop workstation, keeping the dashboard open in a large-screen browser tab to monitor multiple Microsoft Rewards accounts, live runs, point trends, errors, and passwordless login approval codes.

## Product Purpose

Companion operations dashboard for `microsoft-rewards-script` driven over HTTP and SSE by the bot's Control API (`API_MODE=true`). Cluster dashboards monitor and control one bot cluster and can send periodic REST snapshots of accounts, point totals, runs, and task activity to a separately deployed `reward-dashboard-back` service. The central dashboard combines those snapshots across clusters.

## Positioning

Self-hosted, zero-npm-dependency Node.js companion app backed by built-in `node:sqlite` and a single fanned-out SSE connection to the bot's Control API. Cluster data persists locally and can be sent to the authenticated REST collector; the central dashboard stores the latest snapshot for each cluster.

## Operating Context

- Desktop-first monitoring workflow for cluster operators, with a separate central view for operators responsible for multiple servers.
- Runs in Docker alongside `microsoft-rewards-script` on the shared `rewards-dashboard_default` network (`CONTROL_API_URL=http://microsoft-rewards-script:3010`), timezone `Asia/Ho_Chi_Minh`, persisting SQLite history in `/data`.
- Eight cluster sections: **Overview**, **Accounts**, **Logs**, **Runs**, **Schedule**, **Config**, **Diagnostics**, and **Cluster sync**, plus persistent run controls and the urgent passwordless login code banner.
- The central receiver and dashboard are separately deployable without the bot or cluster dashboard.

## Capabilities and Constraints

- Existing Control API endpoints, SSE handlers, scheduler rules, config PATCH/redaction safeguards, and interactive controls remain intact.
- Preserve the 14-theme selector and add cluster export as a separate dashboard preference.
- Zero npm runtime dependencies in `rewards-dashboard/`; inline SVG charts (`public/charts.js`) read colors from CSS variables and work offline.
- `reward-dashboard-back/` uses only Node.js built-ins, a dedicated username/password sign-in page with session cookies for the web dashboard, and Bearer-token auth for REST ingestion.
- Docker replacement must preserve existing SQLite data, `CONTROL_API_TOKEN`, `TZ=Asia/Ho_Chi_Minh`, and network connectivity to `microsoft-rewards-script`.

## Evidence on Hand

- Existing codebase in `rewards-dashboard/` (`server.js`, `lib/`, `public/`, `public/views/`, `public/themes/`).
- Live bot Control API and existing SQLite data running in Docker on port `8890`.

## Product Principles

- Operational clarity over decoration: every number, status, and control must be scannable at a glance on a desktop monitor.
- Zero interruption to control: run controls and urgent 60-second login approval codes stay immediately reachable from every tab.
- Theme-agnostic structural craft: layout, hierarchy, typography, and component geometry carry the redesign cleanly across all 14 themes in both light and dark modes.
- Strict separation of UI and logic: all DOM hooks, IDs, event bindings, and data flows remain functionally identical.
