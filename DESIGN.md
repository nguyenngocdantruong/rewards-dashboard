---
name: Rewards Dashboard
description: Graphite Hairline Console for local Microsoft Rewards automation monitoring.
colors:
  graphite-canvas: "#0d1117"
  graphite-surface: "#161b22"
  graphite-inset: "#1c2128"
  graphite-hover: "#21262d"
  hairline-border: "#30363d"
  hairline-strong: "#484f58"
  ink-primary: "#e6edf3"
  ink-muted: "#8b949e"
  signal-blue: "#1f6feb"
  signal-blue-hover: "#388bfd"
  signal-green: "#3fb950"
  signal-amber: "#d29922"
  signal-red: "#f85149"
  signal-purple: "#a371f7"
typography:
  title:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif"
    fontSize: "0.9375rem"
    fontWeight: 600
    lineHeight: 1.4
    letterSpacing: "-0.015em"
  body:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif"
    fontSize: "0.6875rem"
    fontWeight: 600
    lineHeight: 1.4
    letterSpacing: "0.06em"
  metric:
    fontFamily: "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace"
    fontSize: "1.5rem"
    fontWeight: 600
    lineHeight: 1.15
    letterSpacing: "-0.02em"
rounded:
  xs: "3px"
  sm: "4px"
  md: "6px"
  pill: "999px"
spacing:
  xs: "6px"
  sm: "10px"
  md: "16px"
  lg: "20px"
  xl: "28px"
components:
  button-primary:
    backgroundColor: "{colors.signal-blue}"
    textColor: "#ffffff"
    rounded: "{rounded.md}"
    padding: "0 12px"
    height: "32px"
  button-secondary:
    backgroundColor: "{colors.graphite-inset}"
    textColor: "{colors.ink-primary}"
    rounded: "{rounded.md}"
    padding: "0 12px"
    height: "32px"
  button-danger:
    backgroundColor: "transparent"
    textColor: "{colors.signal-red}"
    rounded: "{rounded.md}"
    padding: "0 12px"
    height: "32px"
  panel:
    backgroundColor: "{colors.graphite-surface}"
    rounded: "{rounded.md}"
    padding: "16px 18px"
---

# Design System: Rewards Dashboard

## Overview

**Creative North Star: "Graphite Hairline Console"**

Rewards Dashboard is a dark-first operational console modeled on precision developer workspaces like GitHub. Surfaces are layered strictly through tonal steps and crisp 1px hairline seams rather than drop shadows or nested cards, keeping multi-account point balances, daily accumulation heatmaps, live SSE logs, and run controls effortless to scan on a desktop monitor.

All 14 built-in themes (Default, Nord, Dracula, Catppuccin, Gruvbox, Tokyo Night, and more) in both Dark and Light modes drive the exact same semantic CSS custom properties (`--canvas`, `--surface`, `--surface-alt`, `--border`, `--accent`, `--positive`, `--warning`, `--negative`), so the structural grammar stays coherent regardless of palette.

**Key Characteristics:**
- Persistent 248px left navigation rail with eight operational sections, paired with a sticky 54px run-control command bar
- Zero nested cards: hairline-divided KPI ledger strips and ruled account rows
- Tabular monospace numerals (`tabular-nums`) for every balance, delta, duration, and log timestamp
- Deliberate spatial + hairline isolation for destructive controls (`Force stop`, `Shut down API`)
- Cluster export settings and the central multi-cluster ledger extend the same restrained, theme-aware operations language

## Colors

Restrained graphite neutrals carry the workspace while syntax-derived semantic accents communicate run state, gains, warnings, and errors.

### Primary
- **Signal Blue**: Primary run trigger (`Start run`), active segmented controls, active nav icon tint, and focus rings.

### Neutral
- **Graphite Canvas**: Main workspace and log console ground.
- **Graphite Surface**: Left navigation rail, sticky command bar, and panel containers.
- **Graphite Inset**: Panel headers, secondary buttons, and code tags.
- **Hairline Border**: 1px structural seams separating sidebar, command bar, KPI cells, and ledger rows.
- **Ink Primary / Muted**: Primary data values and secondary metadata.

### Semantic
- **Signal Green**: Connected API status, positive point gains, completed runs, and contribution heatmap levels.
- **Signal Amber**: Urgent 60-second login approval codes, warnings, and interrupted/stopped states.
- **Signal Red**: Failed accounts, error captures, and isolated destructive controls.
- **Signal Purple**: Pending/sleeping countdown states.

### Named Rules
**The State-Only Accent Rule.** Saturated hues appear strictly on primary actions, active selections, data series, and live status indicators—never as decorative chrome.

## Typography

**UI Font:** System sans stack (`-apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif`)
**Data & Mono Font:** System monospace (`ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace`)

**Character:** Compact, neutral, high-DPI UI sans for labels and navigation paired with tabular monospace exclusively for figures, balances, durations, cron expressions, and logs.

### Hierarchy
- **Title** (`600`, `0.9375rem`, `1.4`): Brand lockup and section titles.
- **Panel Header / Label** (`600`, `0.6875rem`, uppercase, `0.06em` tracking): Small-caps panel headers and KPI labels.
- **Metric** (`600`, `1.5rem`, monospace, `tabular-nums`): KPI figures and account point totals.
- **Body** (`400`, `0.875rem`, `1.5`): Descriptions, notices, and form controls.

### Named Rules
**The Tabular Numerals Rule.** Every changing numeric readout uses `font-variant-numeric: tabular-nums` so live SSE updates never cause horizontal jitter.

## Layout

Two-column desktop shell: a sticky `248px` left navigation rail (`--sidebar-width`) and a fluid right workspace (`minmax(0, 1fr)`) with a sticky `54px` command bar (`--topbar-height`) and a `1380px` max-width main content column (`24px 28px` padding, `20px` section gap).

Responsive fallback collapses to a single column below `900px` with horizontal scrollable tabs and stacked control-strip rows, and stacks KPI cells to 3 columns (`<=1200px`) and 2 columns (`<=600px`).

## Elevation & Depth

Surfaces are flat by default. Hierarchy comes from tonal surface contrast (`--canvas` vs `--surface` vs `--surface-alt`) and `1px solid var(--border)` hairline seams. Drop shadows (`--shadow-raised`) are restricted solely to floating overlays (the danger dropdown menu and toast notifications).

### Named Rules
**The Hairline Seam Rule.** Adjacent sibling metrics and rows share 1px hairline dividers (`gap: 1px; background: var(--border)`) instead of floating as separate shadowed boxes.

## Shapes

Crisp engineered corners: `6px` (`--radius-md`) for panels, buttons, and inputs; `4px` (`--radius-sm`) for inline code and segmented tabs; `999px` (`--radius-pill`) for status pills and toggle switches. Every icon comes from Phosphor Icons (`ph-*`) in a single regular stroke weight—zero emoji or unicode icon glyphs.

## Components

### Buttons
- **Shape:** Gently squared (`6px` radius), `32px` standard height (`28px` compact).
- **Primary:** Signal Blue fill (`--accent`), white inverse text, 4.85:1 contrast.
- **Secondary:** Inset surface (`--surface-alt`) with 1px hairline border (`--border`).
- **Danger:** Outlined red (`--negative`) isolated behind a 1px vertical separator (`.ctl-sep`) from standard run controls.

### Navigation Rail
- Full-height sticky sidebar (`248px`) housing brand header, eight icon-labeled operational sections, live Control API badge, theme/mode controls, and monospaced version footer. The active section uses `--surface-alt`, a full 1px `--border`, and an `--accent` icon.

### KPI Ledger Strip
- Unified 6-column bordered strip separated by 1px hairline seams, showing label + status icon above tabular metric and unit.

### Accounts Overview Ledger
- Full-width hairline-divided rows pairing the Timeline/Heatmap visualization on the left with a hairline-separated right panel displaying tabular balance, status pill, daily delta, streak, error quarantine box, and `Run only` / `Trend` triggers.

### Cluster Sync and Central Ledger
- The cluster sync view uses the shared theme tokens for endpoint, cluster name, and token fields, with distinct **Test connection** and **Save configuration** actions. The central dashboard carries the same hairline and tabular-data language into combined cluster, account, points, run, and task information.

## Do's and Don'ts

### Do:
- **Do** derive all component colors from the theme CSS variables (`--canvas`, `--surface`, `--border`, `--accent`, etc.) so all 14 themes in Dark and Light mode work seamlessly.
- **Do** keep destructive actions (`Force stop`, `Shut down API`, `Delete account`, `Clear sessions`) visually isolated from routine controls.
- **Do** use Phosphor icons (`ph-*`) consistently across navigation, controls, and status indicators.

### Don't:
- **Don't** add drop shadows to resting panels or nest cards inside cards.
- **Don't** place one-sided accent bars on rounded containers; use full 1px borders or subtle surface fills.
- **Don't** use auto-scrolling marquees or decorative animations that compete with live operational telemetry.
