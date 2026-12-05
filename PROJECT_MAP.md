# Aysara Cloud Bridge — Project Map & Architecture

**Last Updated:** 2026-12-05 23:02 IST  
**Server:** Oracle Cloud Ubuntu (`aysara`, `127.0.0.1` / `ens3`)  
**Outlet ID:** `LVwE8FWEnLRHMhvqd2ijgltguAI2`

---

## 1. Active PM2 Services

| PM2 Name | Path | Port / Endpoint | Purpose |
| :--- | :--- | :--- | :--- |
| `aysara-service-a-aggregators` | `/home/ubuntu/aysara-cloud-bridge/src/serviceA_aggregators.js` | Firestore Listeners | Swiggy & Zomato Order Capture, Tamil KOT Print Queue, Catalog Sync, Store Toggle, OTP Login/Logout |
| `aysara-service-b-whatsapp` | `/home/ubuntu/aysara-cloud-bridge/src/serviceB_whatsapp.js` | Baileys Session | WhatsApp Bot, Smart Knowledge Base, 5-Step Razorpay Confirmation |
| `aysara-service-c-health` | `/home/ubuntu/aysara-cloud-bridge/src/serviceC_health.js` | System Monitor | Cloud Bridge Health & Heartbeat Monitor |
| `aysara-mcp` | `/home/ubuntu/aysara-mcp/server.js` | `127.0.0.1:8787` (`/mcp`) | OAuth 2.1 MCP Bridge for Gemini (`run_shell`, `read_file`, `write_file`) |
| `aysara-mcp-tunnel` | Cloudflared Quick Tunnel | `https://two-softball-runtime-citysearch.trycloudflare.com/mcp` | Public HTTPS tunnel exposing port `8787` |

---

## 2. Network & Session Architecture

* **Cloudflare WARP Proxy:** `warp-svc` active on `socks5://127.0.0.1:40000` (required for Zomato & Swiggy Partner requests).
* **Session Files (`/home/ubuntu/aysara-cloud-bridge/sessions/`):**
  * `zomato-auth.json` — Netscape/Playwright cookie JSON for Zomato Partner Direct WARP API.
  * `swiggy-auth.json` — Playwright storageState JSON for `partner.swiggy.com`.
  * `whatsapp-auth/` — Baileys multi-file auth state.
* **Business Schedule (IST):** `18:00` (6:00 PM) to `23:00` (11:00 PM). Outside this window, Zomato diagnostics automatically report `OFFLINE (Outside 6:00 PM - 11:00 PM Schedule)`.

---

## 3. Firestore Collections & Listeners

* `outlets/{OUTLET_ID}/aggregator_auth_sessions/ZOMATO` — Supports `SEND_OTP`, `RESEND_OTP`, `VERIFY_OTP`, `LOGOUT`.
* `outlets/{OUTLET_ID}/aggregator_auth_sessions/SWIGGY` — Supports `SEND_OTP`, `RESEND_OTP`, `VERIFY_OTP`, `LOGOUT`.
* `outlets/{OUTLET_ID}/aggregator_commands` — Listens for `PENDING` commands (`PULL_CATALOG`, `SYNC_STORE`, `STORE_ONLINE_TOGGLE`, `TEST_ORDER`, `ACCEPT_ORDER`, `REJECT_ORDER`, `MARK_READY`, menu stock/price updates).
* `outlets/{OUTLET_ID}/settings/cloud_bridge_health` — Live diagnostics & recent logs heartbeat.
* `outlets/{OUTLET_ID}/aggregator_menu` & `print_queue` — Synced dishes with Tamil translations & Raster KOT jobs.

---

## 4. Golden Rules (SOP)

1. **Targeted Edits Only:** Never blindly overwrite unrelated services (`serviceB`, `serviceC`, or existing order/menu flows).
2. **No `pm2 restart` Inside JS:** Always restart PM2 from shell and verify with `pm2 logs`.
3. **Update `PROJECT_MAP.md` & Git:** Commit clean changes after verifying services online.
