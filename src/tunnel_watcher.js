const fs = require("fs");
const path = require("path");
const { db, admin, OUTLET_ID } = require("./firebase");

const TUNNEL_ERR_LOG = "/home/ubuntu/.pm2/logs/aysara-mcp-tunnel-error.log";
const TUNNEL_OUT_LOG = "/home/ubuntu/.pm2/logs/aysara-mcp-tunnel-out.log";
const PROJECT_MAP_PATH = path.join(__dirname, "../PROJECT_MAP.md");

let lastSyncedUrl = "";

function extractLatestTunnelUrl() {
  let latestUrl = "";
  for (const logPath of [TUNNEL_ERR_LOG, TUNNEL_OUT_LOG]) {
    try {
      if (!fs.existsSync(logPath)) continue;
      const content = fs.readFileSync(logPath, "utf8");
      const matches = content.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/gi);
      if (matches && matches.length > 0) {
        latestUrl = matches[matches.length - 1];
      }
    } catch (_) {}
  }
  return latestUrl;
}

async function syncTunnelUrl() {
  const url = extractLatestTunnelUrl();
  if (!url || url === lastSyncedUrl) return;

  const mcpEndpoint = `${url}/mcp`;
  lastSyncedUrl = url;

  try {
    await db.collection("outlets").doc(OUTLET_ID).collection("settings").doc("cloud_bridge_health").set({
      mcpTunnelUrl: mcpEndpoint,
      mcpBaseUrl: url,
      mcpUpdatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    console.log(`🔗 Synced MCP Tunnel URL to Firestore: ${mcpEndpoint}`);
  } catch (e) {
    console.error("⚠️ Firestore tunnel URL sync error:", e.message);
  }

  try {
    if (fs.existsSync(PROJECT_MAP_PATH)) {
      let md = fs.readFileSync(PROJECT_MAP_PATH, "utf8");
      if (md.includes("**Current MCP URL:**")) {
        md = md.replace(/\*\*Current MCP URL:\*\* `[^`]+`/, `**Current MCP URL:** \`${mcpEndpoint}\``);
      } else {
        md = md.replace("| `aysara-mcp-tunnel` | Cloudflared Quick Tunnel | `*.trycloudflare.com` |", `| \`aysara-mcp-tunnel\` | Cloudflared Quick Tunnel | \`${mcpEndpoint}\` |`);
      }
      fs.writeFileSync(PROJECT_MAP_PATH, md, "utf8");
    }
  } catch (_) {}
}

syncTunnelUrl();
setInterval(syncTunnelUrl, 15000);
