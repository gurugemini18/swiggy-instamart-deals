# NOICE Store Watchlist (`noice-watch`)

Minimal, stealth-hardened Telegram alert worker for **Swiggy Instamart — The NOICE Store** (strictly the **16 collection IDs** from `swiggy-hunter-v4.js`). Designed to deploy cleanly on **Dokploy** running on an **Oracle `VM.Standard.A1.Flex` (ARM64) VM in India**.

## Features
- **Single dependency**: `puppeteer-core` only (Telegram uses Node 22 built-in `fetch()` — no `node-telegram-bot-api` or legacy `request`).
- **ARM64 Docker ready**: `node:22-bookworm-slim` + Debian `chromium` + `tini` + non-root `node` user + `TZ=Asia/Kolkata`.
- **Tiered stealth scraping**:
  1. Tries direct HTTP against `instamart.in` and `www.swiggy.com` first (`SCRAPE_MODE=auto`).
  2. Automatically falls back to **stealth headless Chromium** with a persistent profile (`/app/data/browser-profile`), dynamic Chromium version UA/Client Hints alignment, `en-IN` / `Asia/Kolkata` locale & timezone, randomized collection pacing (`1.5–3.2s`), WAF circuit breaking, and automatic profile rotation after repeated blocks.
  3. Supports optional `SWIGGY_COOKIE` and `PROXY_URL` (HTTP/SOCKS, with proxy auth handled via Chromium) if Oracle Cloud IPs get challenged.
- **Reliable dedup & delivery**:
  - Default `NOICE_MIN_DISCOUNT=70`, `INTERVAL_MINUTES=30` (with 0–120s jitter), active window `09:00–23:59 IST`.
  - Atomic JSON cache (`/app/data/deals_cache_noice.json`) — **committed only after** Telegram confirms delivery, so failed sends retry next cycle instead of disappearing.
  - Strict price validation (`mrp > 0`, `price > 0`, `price <= mrp`) to prevent bogus `100% OFF` alerts.
  - Single-instance lock (`run.lock`), Docker `HEALTHCHECK` via `heartbeat.json`, and cooldown-throttled Telegram health warning after 3 consecutive failed runs (+ recovery notice).

## The 16 NOICE Collections
Copied verbatim from `swiggy-hunter-v4.js` (`The NOICE Store`):
`408822`, `377503`, `377513`, `377515`, `395522`, `377517`, `377520`, `377510`, `377514`, `377516`, `365176`, `377519`, `285297`, `377521`, `359943`, `290645`.

## Deploy on Dokploy (Oracle `VM.Standard.A1.Flex`, India)

### Option A: Dokploy Compose (recommended)
1. Push this repo branch to GitHub (or select it in Dokploy).
2. In Dokploy → **Create Service → Compose**.
3. Set **Compose Path** to `noice-watch/docker-compose.yml` (Build Context resolves to `noice-watch/`).
4. In the **Environment** tab, add the required variables (see `.env.example`):
   ```env
   TELEGRAM_BOT_TOKEN=<token from @BotFather>
   TELEGRAM_CHAT_ID=<id from @userinfobot or channel id>
   SWIGGY_STORE_ID=<storeId from Instamart category URL>
   SWIGGY_PRIMARY_STORE_ID=<same as storeId>
   SWIGGY_SECONDARY_STORE_ID=<optional secondaryStoreId>
   NOICE_MIN_DISCOUNT=70
   INTERVAL_MINUTES=30
   ```
5. Click **Deploy**. The named volume `noice_watch_data` persists cache, device ID, and Chromium profile across redeploys.

### Option B: Dokploy Application (Dockerfile)
- **Build Type**: `Dockerfile`
- **Build Path / Context**: `noice-watch`
- **Dockerfile Path**: `noice-watch/Dockerfile`
- **Volume Mount**: Named volume → `/app/data`
- **Environment**: Same variables as above.

No inbound port needs to be exposed.

## First-Run Verification (on your Oracle VM)
Run these inside the container terminal (or via `docker compose exec noice-watch ...`):

```bash
# 1. Check whether direct HTTP or Chromium works best from your OCI IP (1 collection only)
docker compose exec noice-watch npm run probe

# 2. Dry run all 16 collections without sending Telegram messages or mutating cache
docker compose exec noice-watch npm run dry-run

# 3. Optional: force direct or browser mode based on probe output
# SCRAPE_MODE=direct  (fastest, lowest RAM)
# SCRAPE_MODE=browser (if direct gets 202/403/429 WAF challenge)
```

## Notes
- `REFRESH_CYCLE=weekly` (default, resets Monday IST) matches the repo's `swiggy-telegram-bot/config.json`. Set `REFRESH_CYCLE=daily` if you want all active ≥70% deals re-sent every morning at `ACTIVE_START_HOUR`.
- Keep `SWIGGY_COOKIE` blank unless the probe reports both direct HTTP and headless Chromium are blocked.
- For local unit tests: `npm test` (uses Node's built-in test runner, no network required).
