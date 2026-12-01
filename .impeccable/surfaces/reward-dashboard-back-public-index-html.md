---
version: 1
slug: "reward-dashboard-back-public-index-html"
primary_target: "reward-dashboard-back/public/index.html"
related_targets: ["reward-dashboard-back/server.js", "reward-dashboard-back/public/planner.js", "reward-dashboard-back/public/planner.css", "reward-dashboard-back/lib/planner-store.js", "reward-dashboard-back/lib/planner.js"]
---

# Surface Brief — Rewards Central

- **Scope**: Central multi-cluster aggregation dashboard, reward planner, and REST ingestion service, deployable independently from the cluster dashboard and bot.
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


## Reward planner extension

- **Mode & placement**: Operate. The planner sits after the combined metrics and before points history in the protected central dashboard. Start with reward costs, duration, and default daily income; disclose reserve, budget, and reward-catalog settings; then explicitly select participating clusters and confirm their individual wallet balances.
- **Persistence & truth**: Valid configuration edits and cluster participation settings save to SQLite and recalculate the server forecast. Participation is opt-in. Manual wallet balances and their confirmation timestamps remain separate from account snapshot totals and forecast earnings. Producing, active, and redeemable controls express distinct constraints; aggregate balances are statistics, not a shared spendable wallet.
- **Reports & actions**: Show forecast metrics, the first 60 days of planned redemptions, strategy comparisons, risk scenarios, and the assumptions and limits of proof. Keep support-budget limits and uncertainty visible. A separate disclosed ledger records successful transactions already completed externally, with an actual pre-transaction balance and confirmation reference. The dashboard never automatically redeems rewards or calls a provider redemption API.
- **Visual continuity**: Reuse the host's graphite custom properties, system typography, tabular numerals, flat surfaces, hairline divisions, restrained blue focus/selection states, and amber warnings. No new global tokens or design-system changes are introduced.
- **Responsive behavior**: Configuration fields move from four columns to two and then one; report metrics move from three columns to two and then one. Cluster, forecast, comparison, and transaction tables remain horizontally scrollable tables inside their own containers. Keep the second column and all other cells as table cells at mobile widths, overriding the account ledger's separate card transformation.
- **Finish evidence**: Reviewed desktop and mobile planner and report captures (`/tmp/planner-desktop.png`, `/tmp/planner-mobile.png`, `/tmp/planner-report-desktop.png`, `/tmp/planner-report-mobile.png`). The finish reviewer's scored mobile second-column defect is resolved; disposition is **ship**. Demo cluster names in captures identify synthetic review data.
