const fs = require("fs");
const os = require("os");

const LOCK_FILE = "/tmp/aysara_shell_busy.lock";
const MAX_LOCK_AGE_MS = 15 * 60 * 1000;

function isShellBusy() {
  try {
    if (!fs.existsSync(LOCK_FILE)) return false;
    const stats = fs.statSync(LOCK_FILE);
    if (Date.now() - stats.mtimeMs > MAX_LOCK_AGE_MS) {
      fs.unlinkSync(LOCK_FILE);
      return false;
    }
    return true;
  } catch (e) {
    return false;
  }
}

function runKeepAlivePulse() {
  if (isShellBusy()) {
    console.log("⏸️ Keep-Alive Paused: Shell lock active");
    return;
  }
  let acc = 0;
  for (let i = 0; i < 400000; i++) {
    acc += Math.sqrt(i % 1000);
  }
  const load = os.loadavg()[0].toFixed(2);
  const freeMb = Math.round(os.freemem() / 1024 / 1024);
  console.log(`💓 Keep-Alive Active | Load: ${load} | Free RAM: ${freeMb}MB | Acc: ${Math.round(acc)}`);
}

console.log("🚀 Service D: Smart Auto-Pause/Resume Keep-Alive Started");
runKeepAlivePulse();
setInterval(runKeepAlivePulse, 60000);
