# Aysara Cloud Bridge — Project Map & Architecture

**Last Updated:** 2026-12-06 05:48 IST
**Server:** Oracle Cloud Ubuntu (`aysara`, `127.0.0.1` / `ens3`)
**Outlet ID:** `LVwE8FWEnLRHMhvqd2ijgltguAI2`
**Current MCP URL:** `https://two-softball-runtime-citysearch.trycloudflare.com/mcp`

---

## 1. Active PM2 Services (Managed via `ecosystem.config.js`)

| PM2 Name | Path | Port / Endpoint | Purpose |
| :--- | :--- | :--- | :--- |
| `aysara-service-a-aggregators` | `/home/ubuntu/aysara-cloud-bridge/src/serviceA_aggregators.js` | Firestore Listeners | Swiggy & Zomato Order Capture, Tamil KOT Print Queue, Catalog Sync, Store Toggle, OTP Login/Logout |
| `aysara-service-b-whatsapp` | `/home/ubuntu/aysara-cloud-bridge/src/serviceB_whatsapp.js` | Baileys Session | WhatsApp Bot, Smart Knowledge Base, 5-Step Razorpay Confirmation & Reconnect Order Replay |
| `aysara-service-c-health` | `/home/ubuntu/aysara-cloud-bridge/src/serviceC_health.js` | System Monitor | Server RAM, CPU & Uptime Pulse Monitor |
| `aysara-mcp` | `/home/ubuntu/aysara-mcp/server.js` | `127.0.0.1:8787` (`/mcp`) | OAuth 2.1 MCP Bridge for Gemini (`run_shell`, `read_file`, `write_file`) |
| `aysara-mcp-tunnel` | Cloudflared Quick Tunnel | `*.trycloudflare.com` | Public HTTPS tunnel exposing port `8787` |
| `aysara-tunnel-watcher` | `/home/ubuntu/aysara-cloud-bridge/src/tunnel_watcher.js` | Auto-Sync Watcher | Auto-detects latest `trycloudflare.com` URL and syncs to Firestore `cloud_bridge_health.mcpTunnelUrl` & `PROJECT_MAP.md` |

---

## 2. GitHub Repositories & Auto-Deploy

* **Cloud Bridge Repo:** `zaru007/aysara-cloud-bridge` (`/home/ubuntu/aysara-cloud-bridge`)
* **Main POS Web Repo:** `zaru007/Aysara-Restaurant-SaaS` (`/home/ubuntu/aysara-pos-web`)
* **Auto-Deploy CI/CD:** GitHub Actions (`.github/workflows/deploy.yml` & `build.yml`) is configured on `Aysara-Restaurant-SaaS` — every push to `main` automatically builds and deploys to Firebase Hosting (`aysarapos`, `fathimahotel`, `aysaratesting`).
* **Render Backend & UptimeRobot Keep-Alive:** Render Singapore backend (`aysara-restaurant-pos.onrender.com/api/health`) is monitored by **UptimeRobot (Free Tier)** pinging every **5 minutes** to prevent Render free-tier cold starts/sleep and send email downtime alerts.

---

## 3. Network & Session Architecture

* **Cloudflare WARP Proxy:** `warp-svc` active on `socks5://127.0.0.1:40000` (required for Zomato & Swiggy Partner requests).
* **Session Files (`/home/ubuntu/aysara-cloud-bridge/sessions/`):**
  * `zomato-auth.json` — Netscape/Playwright cookie JSON for Zomato Partner Direct WARP API (`zat` + `csrf` header support).
  * `swiggy-auth.json` — Playwright storageState JSON for `partner.swiggy.com`.
  * `whatsapp-auth/` — Baileys multi-file auth state (resolved via absolute `path.join(__dirname, "../sessions/whatsapp-auth")`).
* **Business Schedule (IST):** `18:00` (6:00 PM) to `23:00` (11:00 PM). Outside this window, Zomato diagnostics automatically report `OFFLINE (Outside 6:00 PM - 11:00 PM Schedule)`.

---

## 4. Firestore Collections & Listeners

* `outlets/{OUTLET_ID}/aggregator_auth_sessions/ZOMATO` — Supports `SEND_OTP`, `RESEND_OTP`, `VERIFY_OTP`, `LOGOUT` (auto-clears `action` field after execution).
* `outlets/{OUTLET_ID}/aggregator_auth_sessions/SWIGGY` — Supports `SEND_OTP`, `RESEND_OTP`, `VERIFY_OTP`, `LOGOUT` (auto-clears `action` field after execution).
* `outlets/{OUTLET_ID}/aggregator_commands` — Listens for `PENDING` commands (`PULL_CATALOG`, `SYNC_STORE`, `STORE_ONLINE_TOGGLE`, `TEST_ORDER`, `ACCEPT_ORDER`, `REJECT_ORDER`, `MARK_READY`, menu stock/price updates).
* `outlets/{OUTLET_ID}/settings/cloud_bridge_health` — Live diagnostics, recent logs heartbeat & `mcpTunnelUrl`.
* `outlets/{OUTLET_ID}/aggregator_menu` & `print_queue` — Synced dishes with Tamil translations & Raster KOT jobs.

---

## 5. Golden Rules & Recurring SOPs

1. **GitHub Commit & Push on Every Change:** After every modification, commit with a clear descriptive message and push to `origin main` (Firebase Hosting auto-deploys via GitHub Actions).
2. **Update `PROJECT_MAP.md`:** Record every architectural, endpoint, service, or URL change immediately in `PROJECT_MAP.md`.
3. **Targeted Edits Only:** Never blindly overwrite unrelated services or existing order/menu flows.
4. **No `pm2 restart` Inside JS:** Always restart PM2 from shell and verify with `pm2 logs`.
5. **WARP Proxy (`127.0.0.1:40000`) & `zat` Cookie:** Ensure aggregator requests route through WARP SOCKS5 proxy with valid session headers.
6. **Print Queue & Aggregator Status Display Rules:** Unprinted/failed print queue jobs auto-clear after **1 hour (60 mins)** to prevent stale slips from printing late; already-printed KOTs never auto-reprint; header/pill shows compact `Swiggy Offline` / `Zomato Offline` while full schedule/timing details appear inside the Hub.

---

## 6. Pending / Upcoming Tasks

* [ ] **TASK-13 (WhatsApp Interactive Menu & Click-to-Order Flow):** Upgrade `serviceB_whatsapp.js` welcome message ("வணக்கம் பாத்திமா ஹோட்டல்!") with compact clickable buttons / WhatsApp Click-to-Chat (`wa.me`) quick-reply links & interactive list/cart flow so customers can tap to view menu and tap items to order effortlessly.
* [ ] **TASK-14 (Android App Development & Native Bridge Setup):** Build and configure the Aysara POS Android App (Capacitor / native bridge integration, background permissions, thermal printer & floating alert bridge — awaiting user specs).
* [ ] **TASK-15 (Sandbox / Staging Environment Setup):** Configure `aysaratesting.web.app` + `sandbox` Git branch + isolated `SANDBOX_TEST_OUTLET` Firestore document and sandbox Cloud Bridge folder so new features can be tested safely before deploying to live production.
* [ ] **TASK-16 (24x7 Server Auto-Healer & WhatsApp Alert Watchdog):** Upgrade `serviceC_health.js` to monitor PM2 processes & error logs 24x7, auto-restart crashed services, and send instant WhatsApp alerts to `9025047472`.
* [x] **TASK-17 (POS Mobile Full-Screen Order Mode & 3D High-Visibility Tiles):** Auto-hide POS headers on mobile during active table/parcel orders, enlarge side categories & 3-column 3D elevated dish tiles, and add optional `# No.` input toggle (`Aysara-Restaurant-SaaS` commit `4b17f9c`).
