# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Self-hosted individual operator running `microsoft-rewards-script` in Docker on a desktop workstation, keeping the dashboard open in a large-screen browser tab to monitor multiple Microsoft Rewards accounts, live runs, point trends, errors, and passwordless login approval codes.

## Product Purpose

Companion operations dashboard for `microsoft-rewards-script` driven entirely over HTTP and SSE by the bot's Control API (`API_MODE=true`). It lets the operator monitor account balances, daily accumulation trends, streaks, live run progress, logs, crash history, diagnostics, schedules, and bot configuration, while starting, stopping, restarting, or force-stopping runs from any view.

## Positioning

Local-only, zero-npm-dependency Node.js companion app backed by built-in `node:sqlite` and a single fanned-out SSE connection to the bot's Control API, combining live point tallies and urgent 60-second login approval codes with persistent historical tracking that survives bot restarts.

## Operating Context

- Desktop-first, large-screen monitoring workflow (tab kept open continuously during and between scheduled runs).
- Runs in Docker alongside `microsoft-rewards-script` on the shared `rewards-dashboard_default` network (`CONTROL_API_URL=http://microsoft-rewards-script:3010`), timezone `Asia/Ho_Chi_Minh`, persisting SQLite history in `/data`.
- Seven operational sections: **Overview**, **Accounts**, **Logs**, **Runs**, **Schedule**, **Config**, and **Diagnostics**, plus a persistent run-control bar (**Start**, **Stop**, **Restart**, **Force stop**, **Shut down API**) and urgent passwordless login code banner.

## Capabilities and Constraints

- Zero functional changes allowed: every API endpoint, SSE event handler, SQLite query, scheduler rule, config PATCH/redaction safeguard, and interactive control must remain intact.
- Preserve all 7 tabs, Dark/Light mode toggle, and the full 14-theme selector (every theme must map cleanly onto the redesigned layout and component system).
- Zero npm runtime dependencies in `rewards-dashboard/`; inline SVG charts (`public/charts.js`) read colors from CSS variables and work offline.
- Docker replacement must preserve existing SQLite data, `CONTROL_API_TOKEN`, `TZ=Asia/Ho_Chi_Minh`, and network connectivity to `microsoft-rewards-script`.

## Evidence on Hand

- Existing codebase in `rewards-dashboard/` (`server.js`, `lib/`, `public/`, `public/views/`, `public/themes/`).
- Live bot Control API and existing SQLite data running in Docker on port `8890`.

## Product Principles

- Operational clarity over decoration: every number, status, and control must be scannable at a glance on a desktop monitor.
- Zero interruption to control: run controls and urgent 60-second login approval codes stay immediately reachable from every tab.
- Theme-agnostic structural craft: layout, hierarchy, typography, and component geometry carry the redesign cleanly across all 14 themes in both light and dark modes.
- Strict separation of UI and logic: all DOM hooks, IDs, event bindings, and data flows remain functionally identical.
