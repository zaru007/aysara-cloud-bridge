const os = require("os");
const fs = require("fs");
const { db, rtdb, admin, OUTLET_ID } = require("./firebase");

async function reportHealth() {
  try {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMemPct = Math.round(((totalMem - freeMem) / totalMem) * 100);
    const loadAvg = os.loadavg()[0].toFixed(2);
    const uptimeHours = (os.uptime() / 3600).toFixed(1);
    const hasWhatsapp = fs.existsSync("/home/ubuntu/aysara-cloud-bridge/sessions/whatsapp-auth/creds.json");
    const nowMs = Date.now();
    const waStatus = hasWhatsapp ? "ACTIVE" : "NEEDS_QR";

    await rtdb.ref(`outlets/${OUTLET_ID}/live/bridge_health`).set({
      status: "ONLINE",
      ramUsedPercent: usedMemPct,
      cpuLoad1m: Number(loadAvg),
      uptimeHours: Number(uptimeHours),
      whatsappBot: waStatus,
      whatsappBotStatus: waStatus,
      services: { whatsappBot: waStatus },
      lastSeenMs: nowMs,
      lastHeartbeatMs: nowMs,
      updatedAt: new Date(nowMs).toISOString()
    });

    if (!global.__fsQuotaBlockedUntil || Date.now() > global.__fsQuotaBlockedUntil) {
      try {
        await db.collection("outlets").doc(OUTLET_ID).collection("settings").doc("cloud_bridge_health").set({
          status: "ONLINE",
          ramUsedPercent: usedMemPct,
          cpuLoad1m: Number(loadAvg),
          uptimeHours: Number(uptimeHours),
          whatsappBot: waStatus,
          whatsappBotStatus: waStatus,
          services: { whatsappBot: waStatus },
          lastHeartbeat: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
      } catch (fsErr) {
        const msg = String(fsErr && fsErr.message || fsErr || "");
        if (msg.includes("Quota limit exceeded") || msg.includes("RESOURCE_EXHAUSTED")) {
          global.__fsQuotaBlockedUntil = Date.now() + 15 * 60 * 1000;
        }
      }
    }

    console.log(`💓 Health Synced | RAM: ${usedMemPct}% | WA: ${waStatus}`);
  } catch (e) {
    console.error("⚠️ RTDB Health error:", e.message);
  }
}

reportHealth();
setInterval(reportHealth, 30000);
