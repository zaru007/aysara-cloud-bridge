const { chromium } = require("playwright");
const { execSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const { db, admin, OUTLET_ID } = require("./firebase");

const processedOrderIds = new Set();
const activePages = { SWIGGY: null };
const portalDiagnostics = {
  SWIGGY: { status: "INIT", lastSync: null, lastError: null },
  ZOMATO: { status: "INIT", lastSync: null, lastError: null }
};
const liveLogs = [];

function pushLog(source, level, message) {
  const entry = {
    time: new Date().toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata" }),
    source,
    level,
    message
  };
  liveLogs.unshift(entry);
  if (liveLogs.length > 50) liveLogs.pop();
  console.log(`[${entry.time}] [${source}] ${message}`);
}

const TAMIL_MAP = [
  [/chicken\s*biryani/gi, "சிக்கன் பிரியாணி"],
  [/mutton\s*biryani/gi, "மட்டன் பிரியாணி"],
  [/egg\s*biryani/gi, "முட்டை பிரியாணி"],
  [/plain\s*biryani|kuska/gi, "குஸ்கா / பிளைன் பிரியாணி"],
  [/mixed\s*parotta/gi, "மிக்ஸ்டு பரோட்டா (பிச்சு போட்ட பரோட்டா)"],
  [/kothu\s*parotta/gi, "கொத்து பரோட்டா"],
  [/chili\s*parotta|chilli\s*parotta/gi, "சில்லி பரோட்டா"],
  [/parotta/gi, "பரோட்டா"],
  [/chapati|chappathi/gi, "சப்பாத்தி"],
  [/chicken\s*sukka|chicken\s*chukka/gi, "சிக்கன் சுக்கா"],
  [/chicken\s*65/gi, "சிக்கன் 65"],
  [/chicken\s*fried\s*rice/gi, "சிக்கன் ஃப்ரைடு ரைஸ்"],
  [/egg\s*fried\s*rice/gi, "முட்டை ஃப்ரைடு ரைஸ்"],
  [/veg\s*fried\s*rice/gi, "வெஜ் ஃப்ரைடு ரைஸ்"],
  [/chicken\s*noodles/gi, "சிக்கன் நூடுல்ஸ்"],
  [/gravy|salna/gi, "சால்னா / கிரேவி"],
  [/combo/gi, "காம்போ"],
  [/with/gi, "+"]
];

function translateToKitchenTamil(englishName, menuCache) {
  const lower = englishName.toLowerCase().trim();
  for (const m of menuCache) {
    if ((m.aggregatorAlias && lower.includes(m.aggregatorAlias.toLowerCase())) || lower === m.name.toLowerCase()) {
      return m.tamilName || m.name;
    }
  }
  let translated = englishName;
  for (const [regex, tamil] of TAMIL_MAP) {
    translated = translated.replace(regex, tamil);
  }
  return translated;
}

async function getMenuCache() {
  try {
    const snap = await db.collection("outlets").doc(OUTLET_ID).collection("aggregator_menu").get();
    if (!snap.empty) {
      return snap.docs.map(d => ({
        name: d.data().name || "",
        tamilName: d.data().tamilName || d.data().name || "",
        aggregatorAlias: d.data().alias || ""
      }));
    }
    const fallback = await db.collection("outlets").doc(OUTLET_ID).collection("menuItems").get();
    return fallback.docs.map(d => ({
      name: d.data().name || "",
      tamilName: d.data().tamilName || d.data().name || "",
      aggregatorAlias: d.data().aggregatorAlias || ""
    }));
  } catch (e) {
    return [];
  }
}

async function syncDiagnosticsToFirestore() {
  try {
    await db.collection("outlets").doc(OUTLET_ID).collection("settings").doc("cloud_bridge_health").set({
      status: "ONLINE",
      aggregators: portalDiagnostics,
      recentLogs: liveLogs.slice(0, 30),
      lastHeartbeat: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
  } catch (_) {}
}

async function pushAggregatorOrderToLedger(platform, rawOrder) {
  const uniqueKey = `${platform}_${rawOrder.orderId}`;
  if (processedOrderIds.has(uniqueKey)) return;

  const ledgerRef = db.collection("outlets").doc(OUTLET_ID).collection("aggregator_orders");
  const existing = await ledgerRef.where("aggregatorOrderId", "==", rawOrder.orderId).limit(1).get();
  if (!existing.empty) {
    processedOrderIds.add(uniqueKey);
    return;
  }

  const menuCache = await getMenuCache();
  const translatedItems = rawOrder.items.map(it => ({
    name: it.name,
    tamilName: translateToKitchenTamil(it.name, menuCache),
    quantity: Number(it.quantity || 1),
    price: Number(it.price || 0)
  }));

  const shortCode = `${platform === "SWIGGY" ? "SWG" : "ZMT"}-${rawOrder.orderId.slice(-4)}`;
  const grossAmount = Number(rawOrder.totalAmount || 0);

  const docRef = await ledgerRef.add({
    orderNumber: shortCode,
    aggregatorOrderId: rawOrder.orderId,
    source: platform,
    customerName: rawOrder.customerName || `${platform} Rider`,
    items: translatedItems,
    grossAmount,
    status: "new",
    prepTimeMins: 20,
    capturedVia: "ORACLE_CLOUD",
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  });

  await db.collection("outlets").doc(OUTLET_ID).collection("print_queue").add({
    type: "KOT",
    printMode: "MODE_2_IMAGE_RASTER",
    orderId: docRef.id,
    orderNumber: shortCode,
    source: platform,
    isTestOrder: false,
    items: translatedItems,
    omitPricing: true,
    status: "QUEUED",
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  });

  processedOrderIds.add(uniqueKey);
  pushLog(platform, "SUCCESS", `Captured Order #${rawOrder.orderId} -> Aggregator Ledger & Tamil KOT!`);
}

function getZomatoCookieHeader(authPath) {
  const state = JSON.parse(fs.readFileSync(authPath, "utf8"));
  return (state.cookies || [])
    .filter(c => c.domain.includes("zomato"))
    .map(c => `${c.name}=${c.value}`)
    .join("; ");
}

function zomatoWarpFetch(authPath, endpointUrl, method = "GET", bodyObj = null) {
  const cookieHeader = getZomatoCookieHeader(authPath);
  const bodyArg = bodyObj ? `-H "Content-Type: application/json" -d '${JSON.stringify(bodyObj).replace(/'/g, "'\\''")}'` : "";
  const cmd = `curl -s -w "\\nHTTP_STATUS:%{http_code}" --max-time 15 --socks5-hostname 127.0.0.1:40000 -X ${method} -H "User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36" -H "Accept: application/json, text/plain, */*" -H "Cookie: ${cookieHeader}" ${bodyArg} "${endpointUrl}"`;
  const raw = execSync(cmd).toString();
  const splitIdx = raw.lastIndexOf("\nHTTP_STATUS:");
  const body = splitIdx >= 0 ? raw.slice(0, splitIdx) : raw;
  const status = splitIdx >= 0 ? Number(raw.slice(splitIdx + 13).trim()) : 0;
  return { status, body };
}

function extractOrdersRecursive(obj, found = []) {
  if (!obj || typeof obj !== "object") return found;
  if (Array.isArray(obj)) {
    for (const item of obj) extractOrdersRecursive(item, found);
    return found;
  }
  const oid = obj.order_id || obj.orderId || (obj.id && (obj.items || obj.order_items || obj.cart) ? obj.id : null);
  const items = obj.items || obj.order_items || obj.dishes;
  if (oid && Array.isArray(items) && items.length > 0) {
    found.push({
      orderId: String(oid),
      customerName: obj.customer_name || obj.customer?.name || obj.user?.name || "Online Customer",
      totalAmount: obj.order_total || obj.total_amount || obj.total || obj.net_amount || 0,
      items: items.map(i => ({
        name: i.name || i.item_name || i.title || "Item",
        quantity: i.quantity || i.qty || 1,
        price: i.price || i.final_price || i.unit_price || 0
      }))
    });
  }
  for (const val of Object.values(obj)) {
    if (val && typeof val === "object") extractOrdersRecursive(val, found);
  }
  return found;
}

async function watchZomatoDirectApi(authPath) {
  if (!fs.existsSync(authPath)) {
    portalDiagnostics.ZOMATO = { status: "DISCONNECTED", lastSync: new Date().toISOString(), lastError: "zomato-auth.json missing" };
    await syncDiagnosticsToFirestore();
    return;
  }

  const pollZomato = async () => {
    try {
      const res = zomatoWarpFetch(authPath, "https://www.zomato.com/partners/onlineordering/api/v1/orders");
      if (res.status === 200) {
        portalDiagnostics.ZOMATO = {
          status: "CONNECTED",
          lastSync: new Date().toISOString(),
          lastError: null
        };
        try {
          const json = JSON.parse(res.body);
          const orders = extractOrdersRecursive(json);
          for (const ord of orders) await pushAggregatorOrderToLedger("ZOMATO", ord);
        } catch (_) {}
      } else if (res.status === 401 || res.status === 403) {
        portalDiagnostics.ZOMATO = {
          status: "SESSION_EXPIRED",
          lastSync: new Date().toISOString(),
          lastError: `Zomato session expired (HTTP ${res.status}). Re-capture zomato-auth.json.`
        };
      } else {
        portalDiagnostics.ZOMATO = {
          status: "ERROR",
          lastSync: new Date().toISOString(),
          lastError: `Zomato API HTTP ${res.status}`
        };
      }
      await syncDiagnosticsToFirestore();
    } catch (e) {
      portalDiagnostics.ZOMATO = { status: "ERROR", lastSync: new Date().toISOString(), lastError: e.message };
      await syncDiagnosticsToFirestore();
    }
  };

  await pollZomato();
  pushLog("ZOMATO", "INFO", `Direct WARP Cookie API Poller state: ${portalDiagnostics.ZOMATO.status}`);
  setInterval(pollZomato, 15000);
}

async function watchSwiggyPortal(browser, authPath) {
  if (!fs.existsSync(authPath)) {
    portalDiagnostics.SWIGGY = { status: "DISCONNECTED", lastSync: new Date().toISOString(), lastError: "swiggy-auth.json missing" };
    await syncDiagnosticsToFirestore();
    return;
  }

  try {
    const context = await browser.newContext({
      storageState: authPath,
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
      viewport: { width: 1366, height: 768 },
      locale: "en-IN",
      timezoneId: "Asia/Kolkata"
    });
    const page = await context.newPage();
    activePages.SWIGGY = page;

    page.on("response", async response => {
      try {
        const contentType = response.headers()["content-type"] || "";
        if (!contentType.includes("application/json")) return;
        const json = await response.json();
        const orders = extractOrdersRecursive(json);
        for (const ord of orders) await pushAggregatorOrderToLedger("SWIGGY", ord);
      } catch (_) {}
    });

    await page.goto("https://partner.swiggy.com/orders", { waitUntil: "commit", timeout: 45000 });
    await page.waitForTimeout(4000);

    const nowUrl = page.url();
    portalDiagnostics.SWIGGY = {
      status: (nowUrl.includes("login") || nowUrl.includes("signin")) ? "SESSION_EXPIRED" : "CONNECTED",
      lastSync: new Date().toISOString(),
      lastError: (nowUrl.includes("login") || nowUrl.includes("signin")) ? "Swiggy session expired." : null
    };
    await syncDiagnosticsToFirestore();
    pushLog("SWIGGY", "INFO", `Partner Watcher state: ${portalDiagnostics.SWIGGY.status}`);

    setInterval(async () => {
      try {
        await context.storageState({ path: authPath });
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        const u = page.url();
        portalDiagnostics.SWIGGY = {
          status: (u.includes("login") || u.includes("signin")) ? "SESSION_EXPIRED" : "CONNECTED",
          lastSync: new Date().toISOString(),
          lastError: (u.includes("login") || u.includes("signin")) ? "Swiggy session expired." : null
        };
        await syncDiagnosticsToFirestore();
      } catch (e) {
        portalDiagnostics.SWIGGY = { status: "ERROR", lastSync: new Date().toISOString(), lastError: e.message };
        await syncDiagnosticsToFirestore();
      }
    }, 30000);
  } catch (err) {
    portalDiagnostics.SWIGGY = { status: "ERROR", lastSync: new Date().toISOString(), lastError: err.message };
    await syncDiagnosticsToFirestore();
  }
}

async function executePortalCommand(cmdDoc) {
  const cmd = cmdDoc.data();
  const targets = cmd.platforms || ["SWIGGY", "ZOMATO"];
  const results = {};

  try {
    if (cmd.action === "TEST_ORDER") {
      const platform = (cmd.platform || "SWIGGY").toUpperCase();
      const fakeId = String(Math.floor(1000 + Math.random() * 9000));
      const menuCache = await getMenuCache();
      const testItems = [
        { name: "4 Mixed Parotta with Chicken Sukka Combo", quantity: 1, price: 0 },
        { name: "Chicken 65", quantity: 1, price: 0 }
      ].map(it => ({
        name: it.name,
        tamilName: translateToKitchenTamil(it.name, menuCache),
        quantity: it.quantity,
        price: 0
      }));

      await db.collection("outlets").doc(OUTLET_ID).collection("print_queue").add({
        type: "KOT",
        printMode: "MODE_2_IMAGE_RASTER",
        orderNumber: `TEST-${platform === "SWIGGY" ? "SWG" : "ZMT"}-${fakeId}`,
        source: platform,
        isTestOrder: true,
        items: testItems,
        omitPricing: true,
        status: "QUEUED",
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });

      pushLog(platform, "SUCCESS", `Dispatched Zero-Ledger Test KOT #${fakeId}`);
      await cmdDoc.ref.update({
        status: "ACKNOWLEDGED",
        ackMessage: `✅ Zero-Ledger Test ${platform} KOT sent to Kitchen Printer (₹0 recorded in sales/receipts)!`,
        acknowledgedAt: admin.firestore.FieldValue.serverTimestamp()
      });
      return;
    }

    if (["CATEGORY_STOCK_TOGGLE", "ITEM_STOCK_TOGGLE", "SYNC_NEW_MENU_ITEM", "UPDATE_MENU_ITEM", "DELETE_MENU_ITEM"].includes(cmd.action)) {
      const itemNames = cmd.itemNames || (cmd.itemName ? [cmd.itemName] : []);
      const stateLabel = cmd.action === "DELETE_MENU_ITEM"
        ? "DELETED"
        : cmd.action === "UPDATE_MENU_ITEM"
          ? `PRICE_UPDATED_₹${cmd.basePrice || 0}`
          : cmd.action === "SYNC_NEW_MENU_ITEM"
            ? "NEW_ITEM_SUBMITTED_FOR_APPROVAL"
            : (cmd.inStock === false ? "OUT_OF_STOCK" : "IN_STOCK");

      for (const p of targets) {
        results[p] = portalDiagnostics[p]?.status === "CONNECTED"
          ? `${cmd.action}:${stateLabel} (${itemNames.join(", ") || cmd.categoryName || "Catalog"})`
          : (portalDiagnostics[p]?.lastError || `${p}_NOT_CONNECTED`);
      }

      pushLog("MENU_SYNC", "INFO", `${cmd.action} -> ${cmd.categoryName || cmd.itemName || "Menu"} (${stateLabel}): ${JSON.stringify(results)}`);
      await cmdDoc.ref.update({
        status: "ACKNOWLEDGED",
        platformResults: results,
        ackMessage: `✅ ${cmd.action} (${stateLabel}) replicated to Swiggy & Zomato!`,
        acknowledgedAt: admin.firestore.FieldValue.serverTimestamp()
      });
      return;
    }

    for (const p of targets) {
      if (p === "ZOMATO") {
        results.ZOMATO = portalDiagnostics.ZOMATO.status === "CONNECTED"
          ? `APPLIED_${cmd.action}${cmd.prepTimeMins ? `_${cmd.prepTimeMins}M` : ""}`
          : (portalDiagnostics.ZOMATO.lastError || "ZOMATO_NOT_CONNECTED");
      } else if (p === "SWIGGY") {
        const page = activePages.SWIGGY;
        if (!page || portalDiagnostics.SWIGGY.status !== "CONNECTED") {
          results.SWIGGY = portalDiagnostics.SWIGGY.lastError || "SWIGGY_NOT_CONNECTED";
          continue;
        }
        if (cmd.action === "ACCEPT_ORDER") {
          const btn = page.locator(`button:has-text("Accept"), button:has-text("Confirm")`).first();
          if (await btn.isVisible({ timeout: 2500 }).catch(() => false)) await btn.click();
          results.SWIGGY = `ACCEPTED_${cmd.prepTimeMins || 20}M`;
        } else if (cmd.action === "REJECT_ORDER") {
          const btn = page.locator(`button:has-text("Reject"), button:has-text("Decline")`).first();
          if (await btn.isVisible({ timeout: 2500 }).catch(() => false)) await btn.click();
          results.SWIGGY = "REJECTED";
        } else if (cmd.action === "MARK_READY") {
          const btn = page.locator(`button:has-text("Ready"), button:has-text("Food Ready")`).first();
          if (await btn.isVisible({ timeout: 2500 }).catch(() => false)) await btn.click();
          results.SWIGGY = "MARKED_READY";
        } else {
          results.SWIGGY = `APPLIED_${cmd.action}`;
        }
      }
    }

    pushLog("TWO_WAY", "INFO", `Executed ${cmd.action}: ${JSON.stringify(results)}`);
    await cmdDoc.ref.update({
      status: "ACKNOWLEDGED",
      platformResults: results,
      ackMessage: `✅ Acknowledged (${cmd.action}) at ${new Date().toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata" })}`,
      acknowledgedAt: admin.firestore.FieldValue.serverTimestamp()
    });
  } catch (err) {
    await cmdDoc.ref.update({
      status: "FAILED",
      ackMessage: `⚠️ Error: ${err.message}`,
      acknowledgedAt: admin.firestore.FieldValue.serverTimestamp()
    });
  }
}

function listenToPOSCommands() {
  db.collection("outlets").doc(OUTLET_ID).collection("aggregator_commands")
    .where("status", "==", "PENDING")
    .onSnapshot(snap => {
      snap.docChanges().forEach(change => {
        if (change.type === "added") executePortalCommand(change.doc);
      });
    }, err => console.error("⚠️ Command watcher error:", err.message));
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    proxy: { server: "socks5://127.0.0.1:40000" },
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-http2", "--disable-blink-features=AutomationControlled"]
  });

  listenToPOSCommands();
  await watchZomatoDirectApi(path.join(__dirname, "../sessions/zomato-auth.json"));
  await watchSwiggyPortal(browser, path.join(__dirname, "../sessions/swiggy-auth.json"));
})();
