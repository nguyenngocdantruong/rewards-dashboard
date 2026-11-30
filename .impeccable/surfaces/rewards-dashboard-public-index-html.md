---
version: 1
slug: "rewards-dashboard-public-index-html"
primary_target: "rewards-dashboard/public/index.html"
related_targets: ["rewards-dashboard/public/style.css"]
---

# Surface Brief — Rewards Dashboard

- **Scope**: `rewards-dashboard/public/index.html`, `rewards-dashboard/public/style.css`, and all 8 operational view templates (`overview`, `accounts`, `logs`, `runs`, `schedule`, `config`, `diagnostics`, `export`)
- **Visitor Mode**: Operate
- **Audience & Job**: Self-hosted operator using the cluster dashboard to track Microsoft Rewards balances, daily accumulation trends, streaks, live runs, 60-second login approval codes, logs, schedules, bot config, and export status.
- **Constraints**: Preserve existing DOM IDs, event hooks, SSE stream handlers, Dark/Light mode toggle, and all 14 themes. The **Cluster sync** view configures a named cluster's central REST endpoint and Bearer token. **Test connection** checks the unsaved settings; **Save configuration** persists them and sends an initial snapshot. Later full snapshots go after run completion or on operator request; lightweight heartbeats go every 15 minutes. Keep this separate from the bot config editor.

## Direction contract

- **THESIS**: Replace the generic top-nav + boxed-cards dashboard with a precision **Graphite Hairline Console** inspired by GitHub's engineered operational density—flat layered surfaces separated strictly by 1px hairline seams, compact sans + tabular mono figures, small-caps panel headers, syntax-derived state accents, and deliberate spatial isolation for destructive actions.
- **OWN-WORLD**: Graphite/canvas layered ground (`--canvas`, `--surface`, `--surface-alt`) with crisp 1px `--border` seams instead of heavy drop shadows, GitHub-inspired refined Default theme palette while preserving full CSS-variable compatibility across all 14 themes in both dark and light modes, monospaced tabular numerals (`tabular-nums`) on every balance/delta/timer, and an isolated danger zone for Force Stop and Shut Down API.
- **STORY**: On a desktop monitor, the operator immediately reads live run state and urgent 60-second login codes at the top, sees combined balance and per-account daily accumulation heatmaps/deltas in one glance without scrolling, and switches between all 8 operational views via a persistent left navigation rail. Cluster sync gives a separate test-before-save flow for export settings.
- **FIRST VIEWPORT**: Fixed 236px left navigation rail (brand header, grouped 8-section nav with active hairline accent bar, bottom API connection badge + theme selector + dark/light toggle) beside a fluid workspace: sticky 56px top command bar (run status pill + detail on left; primary Start Run, Stop, Restart grouped with a vertical hairline divider isolating the danger menu on right), urgent login-codes banner slot immediately beneath, followed by a seamless hairline-divided 5-column KPI ledger bar, live run progress ribbon, and full-width Accounts Ledger with inline heatmaps/timelines, deltas, streaks, balances, and action triggers.
- **FORM**: `digital-design-canon-dark-first-developer-console` (Graphite Hairline Console, winning challenger in Reroll Round 1; `seed:a3853bbfcc725b25`).
- **FINISH**: Finish review disposition is **ship** (scored fix only). Synthetic samples are screenshot-only and visibly labeled; they are not production dashboard data.
