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
- **STORY**: Read cluster presence and combined Rewards-day gains first, compare the 7- or 30-day combined points history, scan account outcome counts, then filter/sort accounts and expand clusters or task details to investigate.
- **FIRST VIEWPORT**: The protected login screen pairs concise central-dashboard context with a focused sign-in form. After login, show the masthead with refresh state and auto-refresh control; combined cluster, account, current-points, Today gains, and Yesterday gains metrics; the 7/30-day points chart; account outcome summary; then the filterable cluster and account ledger. Cluster count includes approved/pending status context and Online/Offline presence is visible on each approved cluster.
- **FORM**: Responsive operational ledger. Today and Yesterday gains use each sender's Rewards-day key; the 7/30-day point-history chart is built from the incoming 30-day activity summaries. Account outcomes summarize success, error, running, and other states; account rows support email/status filtering and points/last-run sorting. Auto-refresh can be toggled. Keyboard-focusable error details expose the account error message, and one control expands or collapses all clusters. Refresh preserves which clusters and account task disclosures are expanded. Cluster ID help remains an accessible, keyboard-focusable tooltip linked to its button; the favicon uses the central dashboard's matching monogram and graphite/blue palette.
- **FINISH**: Cluster presence, Rewards-day totals, history, account outcome counts, filters, sorting, and disclosures remain legible and usable across the responsive layout. Error details can be reached by keyboard. Cluster and task disclosures retain their expanded state across refresh. The dashboard uses the dedicated login flow and expiring secure session cookie; REST ingestion requires the Bearer token. Finish review disposition is **ship** (scored fix only); synthetic samples are screenshot-only and visibly labeled.
