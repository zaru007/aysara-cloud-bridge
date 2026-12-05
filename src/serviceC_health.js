const os = require("os");
const { db, admin, OUTLET_ID } = require("./firebase");

async function reportHealthAndPreventIdle() {
  try {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMemPct = Math.round(((totalMem - freeMem) / totalMem) * 100);
    const loadAvg = os.loadavg()[0].toFixed(2);
    const uptimeHours = (os.uptime() / 3600).toFixed(1);

    let checksum = 0;
    for (let i = 0; i < 250000; i++) checksum += Math.sqrt(i);

    await db.collection("outlets").doc(OUTLET_ID).collection("settings").doc("cloud_bridge_health").set({
      status: "ONLINE",
      ramUsedPercent: usedMemPct,
      cpuLoad1m: Number(loadAvg),
      uptimeHours: Number(uptimeHours),
      lastHeartbeat: admin.firestore.FieldValue.serverTimestamp(),
      pulseChecksum: Math.round(checksum)
    }, { merge: true });

    console.log(`💓 Health Pulse OK | RAM: ${usedMemPct}% | CPU: ${loadAvg} | Uptime: ${uptimeHours}h`);
  } catch (e) {
    console.error("⚠️ Health pulse error:", e.message);
  }
}

reportHealthAndPreventIdle();
setInterval(reportHealthAndPreventIdle, 60000);
