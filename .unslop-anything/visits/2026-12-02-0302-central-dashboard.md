Dr. Unslopovich's diagnosis
Verdict: The main console knows what it is, but two image dropzones ignore the keyboard, initial fetch failures stall without recovery, and the login page wandered in from a 2023 prism template.
Stack: Plain HTML, CSS, and vanilla ES2022 JS web app (`reward-dashboard-back/public`, Node 24 server, no frontend framework)
Reviewed: Dashboard Central (`/login`, `#home`, `#accounts`, `#rewards`, `#clusters`, `#settings`, `/caculate`); top tasks: monitor multi-cluster point health & next reward redemption, manage reward groups/wishlist & record redemptions; reviewed from code only (no local browser/Playwright binary available to screenshot the running app)
Score: 15/24 Admitted  Task path 3 · Truth 3 · Native fit ~2 · States ~2 · Access ~2 · Specificity 3
Performance: Not profiled. Static leads: `<img>` tags without `width`/`height` attributes (`app.js:306,332,1157,1318,1366,1397`) risking layout shift where CSS does not lock dimensions; full `innerHTML` re-renders on polling every 15s (`app.js:2180-2185`) and unvirtualized tables/calendars for large account/2030 lists.

Critical
- `reward-dashboard-back/public/app.js:328,407` and `app.js:1314,1529-1536` `<div id="grpDropzone" class="wl-dropzone" tabindex="0">` and `<div id="wlDropzone" class="wl-dropzone" tabindex="0">` handle `click` to open the hidden `<input type="file">`, but have no `role="button"`, no `aria-label`, and no `keydown` handler for `Enter`/`Space` — keyboard-only users tab onto the dropzone and pressing Enter/Space does nothing. -> Replace the clickable container with a `<button type="button">` (or add `role="button"`, `aria-label`, and `Enter`/`Space` keydown activation).
- `reward-dashboard-back/public/app.js:469,2120-2125` and `app.js:2147-2167` `loadAllGroupsSummary()` silently swallows errors (`catch {}`), leaving Home's Next Reward panel stuck on "Loading..." forever if `/api/reward-plan/summary` fails; if the initial `/api/dashboard` call fails, `dashboard` stays `null` and `renderCurrentView()` never runs, leaving `#homeView` blank under `#globalError` with no inline retry control. -> Store and render an explicit error state with a Retry button in `#homeView` and the Next Reward panel.
- `reward-dashboard-back/public/index.html:42-45` and `reward-dashboard-back/public/app.css:186-196` The topbar `.connection` status indicator shows only a 9px green or red dot visually (`#connection` text is `.sr-only`), so sighted color-blind and touch users rely on color alone to tell Connected vs Offline. -> Pair the dot with a short visible status label or distinct icon/shape (e.g. hollow ring or slash icon when offline).

Noticeable
- `reward-dashboard-back/public/login.css:47,75,101,134,230` (`slop-gradient`, 5 hits) Multi-hue cyan/violet/pink gradients on the backdrop, 4-sided card border, brand mark, active language toggle, and submit button clash with the app's own Graphite Hairline Console palette and `DESIGN.md:117` ("The State-Only Accent Rule"). -> Align `/login` with the flat `--canvas`/`--surface`/`--border`/`--blue` system used inside the app.
- `reward-dashboard-back/public/app.js:67-97` Sub-view state (`rewardsSubTab`, `activeGroupId`, `calYear`/`calMonth`, `wlCategoryFilter`, `accountQuery`, `accountStatusFilter`, `accountSortBy`) is kept only in memory or `localStorage`, not the URL, so browser Back/Refresh loses the active sub-tab and filters. -> Sync key view state (sub-tab, group, filters) into URL hash/query params.
- `reward-dashboard-back/public/app.css:1352-1360,2007-2008` On viewports `<= 720px`, calendar cells hide text labels and show only 6px colored dots (`.cal-dot`), with `.is-basic` (`#3fb950`) and `.is-done` (`#8ee8a6`) differentiated only by shade of green. -> Differentiate event types by shape (e.g. square/diamond/check) or compact text tag on mobile cells.
- `reward-dashboard-back/public/login.css:176` and `reward-dashboard-back/public/app.css:46` Form inputs inherit `14px` font size, which triggers automatic zoom-on-focus in iOS Safari. -> Set input/select font size to `16px` on touch/small viewports (`@media (max-width: 720px)`).
- `reward-dashboard-back/public/app.css:140,178,208` and `login.css:122` Primary mobile touch targets are below 44px (`lang-btn` 26px tall, `central-nav a` 30px tall, `.connection` 34px). -> Increase tap target min-height to `40-44px` inside `@media (max-width: 720px)`.
- `reward-dashboard-back/public/app.js:306,332,1157,1318,1366,1397` (suspected performance/CLS) `<img>` elements omit `width` and `height` attributes, which can cause layout shifts while images decode. -> Add explicit `width`/`height` attributes matching their rendered box sizes.

Minor
- `reward-dashboard-back/public/app.css:55` `:is(button, input, select, summary, a, [tabindex="0"]):focus-visible` omits `textarea` (low immediate impact since no `<textarea>` is currently rendered, but fragile if added). -> Include `textarea` in the `:focus-visible` selector.
- `reward-dashboard-back/public/app.css:330,664,755,1227` (`tracked-caps-label`, 4 hits) Small uppercase tracked labels (`0.06em`) on `.metric-label`, `th`, `.cluster-stat label`, and calendar weekdays; matches `DESIGN.md:31-36`, though sentence-case labels on `.metric-label` and `.cluster-stat label` scan faster in Vietnamese diacritics. -> Consider sentence case with `letter-spacing: 0` for Vietnamese readability.
- `reward-dashboard-back/public/app.js:381,837,1641,1821,1832` Destructive actions rely on native `window.confirm()`, which works reliably but blocks the browser thread and cannot show custom undo/detail styling. -> Optional upgrade to native `<dialog>` confirmation or toast undo.

Ask first
- `reward-dashboard-back/public/app.css:2` and `login.css:2` Both stylesheets hardcode `color-scheme: dark` with no light mode, whereas `DESIGN.md:87` documents Dark and Light mode support. -> Add a light theme (`prefers-color-scheme: light` or theme toggle) only if you want light mode on Central.
- `reward-dashboard-back/public/login.css:37-79,230` Replacing the vibrant prism/gradient login page with the flat Graphite Hairline Console theme changes the visual identity of `/login` (which was intentionally redesigned earlier). -> Confirm whether to keep the vibrant `/login` look (and record it in `.unslop-anything/chart.md`) or unify it with `app.css`.

Worth keeping
- Cohesive Graphite Hairline Console layout (`app.css`) with tabular numerals (`font-variant-numeric: tabular-nums`), hairline seams, and zero marketing fluff inside the app.
- Semantic HTML fundamentals: real `<a href>` route tabs, `<button type="button">` actions, `<details>/<summary>` cluster accordions, `<label>`-wrapped form fields, `alt` text on every image, `prefers-reduced-motion: reduce`, and explicit confirmation on every destructive action.
- Draft state preservation while pasting/dropping images (`app.js:1553`) and bilingual VI/EN support with `aria-pressed` toggles.

Not checked
- Live rendered screenshots at 375, 768, 1280, and 1920 px, dark/light emulation, 200% browser zoom, computed contrast ratios, and live Tab-order walkthrough (no local Chromium/Playwright binary on this host; `Native fit`, `States`, and `Access` scores are estimated with `~`).
- Performance not profiled (no Lighthouse or DevTools Performance trace run).
- `.unslop-anything/chart.md` does not exist yet (no project waivers or standing brand decisions recorded).
