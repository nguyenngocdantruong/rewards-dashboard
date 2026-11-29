---
version: 1
slug: "reward-dashboard-back-public-index-html"
primary_target: "reward-dashboard-back/public/index.html"
related_targets: ["reward-dashboard-back/server.js"]
---

# Surface Brief — Rewards Central

- **Scope**: Central multi-cluster aggregation dashboard and REST ingestion service, deployable independently from the cluster dashboard and bot.
- **Visitor Mode**: Operate
- **Audience & Job**: Self-hosted operator responsible for multiple bot clusters who needs one protected responsive view of cluster state and combined account, point, run, and task results.
- **Constraints**: Deployable without the bot or cluster dashboard. Provide a dedicated username/password login page with an expiring secure session cookie; accept cluster snapshots only with the configured Bearer token. REST only; persist the latest snapshot from each named cluster.

## Direction contract

- **THESIS**: Extend the Graphite Hairline Console into a central operations ledger, replacing cluster-local controls with combined cross-cluster, account, points, run, and task data.
- **OWN-WORLD**: Flat layered surfaces, crisp hairline rules, tabular numeric data, and state colors from the established dashboard system.
- **STORY**: Read combined totals and cluster scope first, expand a cluster to inspect its accounts, then inspect account points, task activity, status, and latest run details.
- **FIRST VIEWPORT**: The protected login screen pairs concise central-dashboard context with a focused sign-in form. After login, show a compact masthead and connection state, four combined metrics, then the list of received clusters with accounts available in expandable rows.
- **FORM**: Responsive operational table with a clear no-data state and per-task disclosure.
- **FINISH**: Account values and task labels remain readable at desktop and mobile sizes. The dashboard remains behind Basic Auth when configured, and REST ingestion requires the Bearer token. Finish review disposition is **ship** (scored fix only); synthetic samples are screenshot-only and visibly labeled.
