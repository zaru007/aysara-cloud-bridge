const os = require("os");
const fs = require("fs");
const { db, admin, OUTLET_ID } = require("./firebase");

async function reportHealthAndPreventIdle() {
  try {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMemPct = Math.round(((totalMem - freeMem) / totalMem) * 100);
    const loadAvg = os.loadavg()[0].toFixed(2);
    const uptimeHours = (os.uptime() / 3600).toFixed(1);

    const hasSwiggy = fs.existsSync("./sessions/swiggy-auth.json");
    const hasZomato = fs.existsSync("./sessions/zomato-auth.json");
    const hasWhatsapp = fs.existsSync("./sessions/whatsapp-auth/creds.json");

    // Light anti-idle compute + network heartbeat so Oracle never marks VM idle
    let checksum = 0;
    for (let i = 0; i < 250000; i++) checksum += Math.sqrt(i);

    await db.collection("outlets").doc(OUTLET_ID).collection("settings").doc("cloud_bridge_health").set({
      status: "ONLINE",
      ramUsedPercent: usedMemPct,
      cpuLoad1m: Number(loadAvg),
      uptimeHours: Number(uptimeHours),
      services: {
        whatsappBot: hasWhatsapp ? "ACTIVE" : "NEEDS_QR",
        swiggyBridge: hasSwiggy ? "ACTIVE" : "NEEDS_LOGIN",
        zomatoBridge: hasZomato ? "ACTIVE" : "NEEDS_LOGIN"
      },
      lastHeartbeat: admin.firestore.FieldValue.serverTimestamp(),
      pulseChecksum: Math.round(checksum)
    }, { merge: true });

    console.log(`💓 Health Pulse OK | RAM: ${usedMemPct}% | Uptime: ${uptimeHours}h | WA:${hasWhatsapp} SWG:${hasSwiggy} ZMT:${hasZomato}`);
  } catch (e) {
    console.error("⚠️ Health pulse error:", e.message);
  }
}

reportHealthAndPreventIdle();
setInterval(reportHealthAndPreventIdle, 60000); // Every 1 minute
