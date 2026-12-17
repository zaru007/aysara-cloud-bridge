const os = require("os");
const fs = require("fs");
const { rtdb, OUTLET_ID } = require("./firebase");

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

    await rtdb.ref(`outlets/${OUTLET_ID}/live/bridge_health`).update({
      status: "ONLINE",
      ramUsedPercent: usedMemPct,
      cpuLoad1m: Number(loadAvg),
      uptimeHours: Number(uptimeHours),
      whatsappBot: waStatus,
      whatsappBotStatus: waStatus,
      "services/whatsappBot": waStatus,
      lastSeenMs: nowMs,
      lastHeartbeatMs: nowMs,
      updatedAt: new Date(nowMs).toISOString()
    });

    console.log(`💓 Health Synced (RTDB only, 0 Firestore) | RAM: ${usedMemPct}% | WA: ${waStatus}`);
  } catch (e) {
    console.error("⚠️ RTDB Health error:", e.message);
  }
}

reportHealth();
setInterval(reportHealth, 30000);
