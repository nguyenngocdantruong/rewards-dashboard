# Project Chart — Rewards Central

- **Product:** Central multi-cluster Microsoft Rewards operations console (`reward-dashboard-back/public`), managing cluster health, account point ledgers, multi-group reward schedules through 2030, and wishlist voucher optimization.
- **Platforms:** Web app (desktop primary + mobile responsive).
- **Stack:** Plain HTML, CSS, vanilla ES2022 JS served by Node 24 (`reward-dashboard-back/server.js`).
- **Design system:** Graphite Hairline Console (`DESIGN.md`) — dark-first operational console, 1px hairline seams, tabular monospace numbers, State-Only Accent Rule (`#58a6ff` / `#1f6feb` primary, `#3fb950` healthy, `#d29922` warning, `#f85149` error).
- **Top tasks:**
  1. Check cluster/account health and next scheduled reward redemption (`#home`, `#accounts`).
  2. Plan/record reward redemptions and optimize wishlist purchases per reward group (`#rewards`, `#settings`).
- **Accepted exceptions:**
  - The legacy admin overview uses dark mode. The managed console at `/runs` follows the system theme on first visit and remembers a manual light or dark choice.
  - Semantic status dots (`.dot`, `.online-badge::before`, `.status::before`, `.cal-dot`) paired with visible text labels or distinct shapes.
