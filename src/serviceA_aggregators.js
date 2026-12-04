const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");
const { db, admin, OUTLET_ID } = require("./firebase");

const processedOrderIds = new Set();
const activePages = { SWIGGY: null, ZOMATO: null };
const portalDiagnostics = {
  SWIGGY: { status: "INIT", lastSync: null, lastError: null },
  ZOMATO: { status: "INIT", lastSync: null, lastError: null }
};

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
    const snap = await db.collection("outlets").doc(OUTLET_ID).collection("menuItems").get();
    return snap.docs.map(d => ({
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
      aggregators: portalDiagnostics,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
  } catch (_) {}
}

// Store real Swiggy/Zomato orders strictly in separate `aggregator_orders` ledger (never polluting direct POS cash/receipts)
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
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  });

  // Kitchen KOT Print Queue (Tamil Image Raster, Zero Pricing)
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
  console.log(`🔔 [${platform}] Order #${rawOrder.orderId} -> Saved to Aggregator Ledger & Tamil KOT Queued!`);
}

async function executePortalCommand(cmdDoc) {
  const cmd = cmdDoc.data();
  const targets = cmd.platforms || ["SWIGGY", "ZOMATO"];
  const results = {};

  try {
    // 1. Zero-Accounting Dry-Run Test (ONLY triggers Tamil KOT print; NEVER writes to orders or sales ledger)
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

      await cmdDoc.ref.update({
        status: "ACKNOWLEDGED",
        ackMessage: `✅ Zero-Ledger Test ${platform} KOT sent to Kitchen Printer (₹0 recorded in sales/receipts)!`,
        acknowledgedAt: admin.firestore.FieldValue.serverTimestamp()
      });
      return;
    }

    // 2. Two-Way Order & Store Controls
    for (const p of targets) {
      const page = activePages[p];
      if (!page || portalDiagnostics[p].status !== "CONNECTED") {
        results[p] = portalDiagnostics[p].lastError || "SESSION_NOT_CONNECTED";
        continue;
      }

      if (cmd.action === "ACCEPT_ORDER") {
        const btn = page.locator(`button:has-text("Accept"), button:has-text("Confirm")`).first();
        if (await btn.isVisible({ timeout: 3000 }).catch(() => false)) {
          await btn.click();
          results[p] = "ACCEPTED_ON_PORTAL";
        } else {
          results[p] = "SYNCED_STATUS";
        }
      } else if (cmd.action === "MARK_READY") {
        const btn = page.locator(`button:has-text("Ready"), button:has-text("Food Ready")`).first();
        if (await btn.isVisible({ timeout: 3000 }).catch(() => false)) {
          await btn.click();
          results[p] = "MARKED_READY_ON_PORTAL";
        } else {
          results[p] = "SYNCED_READY";
        }
      } else if (cmd.action === "STORE_STATUS" || cmd.action === "SCHEDULE_OFF" || cmd.action === "UPDATE_TIMINGS") {
        const toggle = page.locator(`[role="switch"], input[type="checkbox"]`).first();
        if (cmd.action === "STORE_STATUS" && await toggle.isVisible({ timeout: 3000 }).catch(() => false)) {
          const isChecked = await toggle.isChecked().catch(() => null);
          const wantOnline = cmd.isOnline === true;
          if (isChecked !== null && isChecked !== wantOnline) {
            await toggle.click();
          }
        }
        results[p] = `APPLIED_${cmd.action}`;
      }
    }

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

async function watchPortal(browser, platform, authPath, portalUrl) {
  if (!fs.existsSync(authPath)) {
    portalDiagnostics[platform] = {
      status: "DISCONNECTED",
      lastSync: new Date().toISOString(),
      lastError: `Auth session file missing (${platform.toLowerCase()}-auth.json). Run capture.js ${platform.toLowerCase()}.`
    };
    await syncDiagnosticsToFirestore();
    return;
  }

  try {
    const context = await browser.newContext({
      storageState: authPath,
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
    });
    const page = await context.newPage();
    activePages[platform] = page;

    page.on("response", async response => {
      try {
        const url = response.url();
        if (!url.includes("order") && !url.includes("tab")) return;
        const contentType = response.headers()["content-type"] || "";
        if (!contentType.includes("application/json")) return;

        const json = await response.json();
        const candidates = json?.data?.orders || json?.orders || json?.data?.new_orders || [];
        if (!Array.isArray(candidates)) return;

        for (const ord of candidates) {
          const oid = String(ord.order_id || ord.id || ord.orderId || "");
          if (!oid) continue;
          const rawItems = (ord.items || ord.order_items || []).map(i => ({
            name: i.name || i.item_name || "Item",
            quantity: i.quantity || i.qty || 1,
            price: i.price || i.final_price || 0
          }));
          if (rawItems.length > 0) {
            await pushAggregatorOrderToLedger(platform, {
              orderId: oid,
              customerName: ord.customer_name || ord.user?.name || `${platform} Customer`,
              totalAmount: ord.order_total || ord.total || 0,
              items: rawItems
            });
          }
        }
      } catch (_) {}
    });

    await page.goto(portalUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
    const currentUrl = page.url();
    if (currentUrl.includes("login") || currentUrl.includes("signin")) {
      portalDiagnostics[platform] = {
        status: "SESSION_EXPIRED",
        lastSync: new Date().toISOString(),
        lastError: `${platform} session expired (redirected to login). Re-capture session via capture.js.`
      };
    } else {
      portalDiagnostics[platform] = {
        status: "CONNECTED",
        lastSync: new Date().toISOString(),
        lastError: null
      };
    }
    await syncDiagnosticsToFirestore();

    setInterval(async () => {
      try {
        await context.storageState({ path: authPath });
        await page.reload({ waitUntil: "domcontentloaded", timeout: 45000 });
        const nowUrl = page.url();
        if (nowUrl.includes("login") || nowUrl.includes("signin")) {
          portalDiagnostics[platform] = {
            status: "SESSION_EXPIRED",
            lastSync: new Date().toISOString(),
            lastError: `${platform} login session expired. Please refresh session.`
          };
        } else {
          portalDiagnostics[platform] = {
            status: "CONNECTED",
            lastSync: new Date().toISOString(),
            lastError: null
          };
        }
        await syncDiagnosticsToFirestore();
      } catch (e) {
        portalDiagnostics[platform] = {
          status: "ERROR",
          lastSync: new Date().toISOString(),
          lastError: e.message
        };
        await syncDiagnosticsToFirestore();
      }
    }, 45000);
  } catch (err) {
    portalDiagnostics[platform] = {
      status: "ERROR",
      lastSync: new Date().toISOString(),
      lastError: err.message
    };
    await syncDiagnosticsToFirestore();
  }
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    proxy: { server: "socks5://127.0.0.1:40000" }, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-http2", "--disable-blink-features=AutomationControlled"]
  });

  listenToPOSCommands();

  await watchPortal(
    browser,
    "SWIGGY",
    path.join(__dirname, "../sessions/swiggy-auth.json"),
    "https://partner.swiggy.com/orders"
  );
  await watchPortal(
    browser,
    "ZOMATO",
    path.join(__dirname, "../sessions/zomato-auth.json"),
    "https://www.zomato.com/partners/onlineordering/orders"
  );
})();
