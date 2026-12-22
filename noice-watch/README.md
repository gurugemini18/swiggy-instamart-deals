# Instamart Watchlist (`noice-watch`)

Minimal, stealth-hardened Telegram alert worker for **Swiggy Instamart** synced from `swiggy-hunter-v4.js` (**36 categories / 474 tasks**), configured with **Stage 1 + Stage 2** defaults for **Dokploy** on an **Oracle `VM.Standard.A1.Flex` (ARM64) VM in India**.

## Default Stage 1 + Stage 2 Groups
| Group | Scope | Default | Interval | Cycle | Min Discount | Tasks |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| `noice` | The NOICE Store (16 IDs from `v4.js`) | ON | 30m | `weekly` (Mon) | `70%` | 16 |
| `topDeals` | 13 other `Top Deals` / `Crazy Deals` shortcuts | ON | 30m | `daily` | Tiered (`60`/`70`/`89%`) | 13 |
| `bazaar` | Wednesday Bazaar (`397320`, Wed IST only) | ON | 60m | `daily` | `60%` | 1 |
| `fresh` | Fresh Produce, Dairy & Meat (excl. Top Deals) | ON | 120m* | `daily` | `60%` | 46 |
| `grocery` | Atta/Rice/Dal, Masalas, Oils/Ghee, Breakfast (excl. Top Deals) | ON | 120m* | `daily` | `60%` | 53 |
| `snacks` | Snacks, Treats & Beverages (Stage 3 opt-in) | OFF | 180m* | `daily` | `70%` | 150 |
| `beauty` | Beauty, Personal & Baby Care (Stage 3 opt-in) | OFF | 240m* | `daily` | `70%` | 79 |
| `household` | Home, Cleaning & Electronics (Stage 3 opt-in) | OFF | 360m* | `weekly` | `85%` | 116 |

*\*`MAX_WARM_GROUPS_PER_TICK=1` staggers `fresh` and `grocery` onto alternating ticks inside one shared Chromium session, keeping average traffic around ~1.8 req/min on a single OCI IP.*

## Key Capabilities
- **Single dependency**: `puppeteer-core` only (Telegram uses Node 22 built-in `fetch()`).
- **Generated catalog & filters**: Run `npm run sync-catalog` whenever `swiggy-hunter-v4.js` or `swiggy-telegram-bot/config.json` changes to refresh `src/catalog.json` (preserving exact `cName` values where display keys use `&`) and `src/filters.json` (162 `brandThresholds` + `brandMaxPrices`).
- **Dual-endpoint scraper**: Supports both `GET /api/instamart/collection/items` (NOICE, Wednesday Bazaar) and `POST /api/instamart/category-listing/filter/v2` (aisles) with **Smart Page 2 expansion** (only fetches Page 2 when Page 1 has ≥15 items and tail discounts remain `>= threshold`).
- **Stealth hardening**: Direct HTTP probe first, automatic fallback to stealth headless Chromium with persistent profile (`/app/data/browser-profile`), dynamic UA/Client Hints matching installed Chromium (`Linux`/`arm` on ARM64), `en-IN` / `Asia/Kolkata`, randomized `1.5–3.2s` pacing, WAF circuit breaker, and profile rotation.
- **Anti-noise filters**: Synced `brandThresholds` (with word-boundary matching + guards for `Capsicum`, `ANT`, `Noise`, `Plush`, and lighting-only brands), `brandMaxPrices` (`NVR ≤ ₹10`), and 30-day static-price cooldown for decor/cables/smartwatches/jewelry/footwear/inflated-MRP brands.
- **Per-group atomic caches**: Stored in `/app/data/cache/<group>.json` (auto-reads legacy `/app/data/deals_cache_noice.json` for seamless migration). Commits alerted state **only after** Telegram confirms delivery.
- **Built-in Admin Dashboard**: Zero-dependency Node HTTP control plane (`0.0.0.0:${PORT:-3000}`) with Overview telemetry & inline SVG chart, Deals browser & safe CSV export, Groups & Catalog explorer, Run History & Probe report viewer, live SSE Logs console, hot-reloaded Runtime Config editor (`/app/data/runtime-config.json`), pause/resume scheduler, manual/dry-run triggers, and HMAC-cookie / Bearer auth (`DASHBOARD_PASSWORD`).

## Deploy on Dokploy (Dockerfile)
- **Branch**: `arena/39a8d190-swiggy-instamart-deals`
- **Build Path**: `/`
- **Build Type**: `Dockerfile`
- **Dockerfile Path**: `noice-watch/Dockerfile`
- **Docker Context Path**: `noice-watch`
- **Volume Mount**: Named volume `noice_watch_data` → `/app/data`
- **Domain Port**: Route your Dokploy domain to container port `3000` (for the Admin Dashboard)
- **Required Env**: `DASHBOARD_PASSWORD` (strongly recommended before exposing publicly), plus `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `SWIGGY_STORE_ID` (which can also be set or hot-reloaded from the dashboard Config tab).
- **Optional**: Set `DASHBOARD_ENABLED=false` to run headless without the HTTP server.

## Useful Commands
```bash
npm run groups                           # inspect all groups, cadences & task counts
npm run probe                            # test 1 collection + 1 filter-v2 call from OCI IP
npm run dry-run                          # dry-run due groups (no Telegram / no cache write)
node src/index.js --once --dry-run --groups=noice,topDeals
node src/index.js --no-dashboard         # run scheduler without HTTP dashboard
npm run sync-catalog                     # regenerate src/catalog.json & src/filters.json
npm test                                 # run unit tests
```
