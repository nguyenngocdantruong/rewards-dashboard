---
version: 1
slug: "rewards-dashboard-public-index-html"
primary_target: "rewards-dashboard/public/index.html"
related_targets: ["rewards-dashboard/public/style.css"]
---

# Surface Brief — Rewards Dashboard

- **Scope**: `rewards-dashboard/public/index.html`, `rewards-dashboard/public/style.css`, and all 7 operational view templates (`overview`, `accounts`, `logs`, `runs`, `schedule`, `config`, `diagnostics`)
- **Visitor Mode**: Operate
- **Audience & Job**: Desktop-only self-hosted operator keeping the dashboard open on a large monitor to track Microsoft Rewards account balances, daily accumulation trends, streaks, live runs, 60-second login approval codes, logs, schedules, and bot config.
- **Constraints**: Zero functional changes. Preserve all DOM IDs, event hooks, SSE stream handlers, 7 tabs, Dark/Light mode toggle, and all 14 themes.

## Direction contract

- **THESIS**: Replace the generic top-nav + boxed-cards dashboard with a precision **Graphite Hairline Console** inspired by GitHub's engineered operational density—flat layered surfaces separated strictly by 1px hairline seams, compact sans + tabular mono figures, small-caps panel headers, syntax-derived state accents, and deliberate spatial isolation for destructive actions.
- **OWN-WORLD**: Graphite/canvas layered ground (`--canvas`, `--surface`, `--surface-alt`) with crisp 1px `--border` seams instead of heavy drop shadows, GitHub-inspired refined Default theme palette while preserving full CSS-variable compatibility across all 14 themes in both dark and light modes, monospaced tabular numerals (`tabular-nums`) on every balance/delta/timer, and an isolated danger zone for Force Stop and Shut Down API.
- **STORY**: On a desktop monitor, the operator immediately reads live run state and urgent 60-second login codes at the top, sees combined balance and per-account daily accumulation heatmaps/deltas in one glance without scrolling, and switches seamlessly between all 7 operational views via a persistent left navigation rail.
- **FIRST VIEWPORT**: Fixed 236px left navigation rail (brand header, grouped 7-section nav with active hairline accent bar, bottom API connection badge + theme selector + dark/light toggle) beside a fluid workspace: sticky 56px top command bar (run status pill + detail on left; primary Start Run, Stop, Restart grouped with a vertical hairline divider isolating the danger menu on right), urgent login-codes banner slot immediately beneath, followed by a seamless hairline-divided 5-column KPI ledger bar, live run progress ribbon, and full-width Accounts Ledger with inline heatmaps/timelines, deltas, streaks, balances, and action triggers.
- **FORM**: `digital-design-canon-dark-first-developer-console` (Graphite Hairline Console, winning challenger in Reroll Round 1; `seed:a3853bbfcc725b25`).
- **FINISH**: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.
