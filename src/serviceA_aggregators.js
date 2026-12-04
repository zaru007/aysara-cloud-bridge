const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");
const { db, admin, OUTLET_ID } = require("./firebase");

const processedOrderIds = new Set();

// Smart Culinary English -> Tamil Dictionary for Kitchen KOT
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

async function pushAggregatorOrderToPOS(platform, rawOrder) {
  const uniqueKey = `${platform}_${rawOrder.orderId}`;
  if (processedOrderIds.has(uniqueKey)) return;

  const existing = await db.collection("outlets").doc(OUTLET_ID).collection("orders")
    .where("aggregatorOrderId", "==", rawOrder.orderId).limit(1).get();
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

  const docRef = await db.collection("outlets").doc(OUTLET_ID).collection("orders").add({
    orderNumber: `${platform === "SWIGGY" ? "SWG" : "ZMT"}-${rawOrder.orderId.slice(-4)}`,
    aggregatorOrderId: rawOrder.orderId,
    source: platform,
    orderChannel: "aggregator",
    orderType: "delivery",
    customerName: rawOrder.customerName || `${platform} Rider`,
    items: translatedItems,
    totalAmount: Number(rawOrder.totalAmount || 0),
    status: "accepted",
    paymentStatus: "PAID",
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  });

  // Trigger Mandatory Mode 2 Tamil Image KOT Print
  await db.collection("outlets").doc(OUTLET_ID).collection("print_queue").add({
    type: "KOT",
    printMode: "MODE_2_IMAGE_RASTER",
    orderId: docRef.id,
    orderNumber: `${platform}-${rawOrder.orderId.slice(-4)}`,
    source: platform,
    items: translatedItems,
    omitPricing: true,
    status: "QUEUED",
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  });

  processedOrderIds.add(uniqueKey);
  console.log(`🔔 [${platform}] Captured Order #${rawOrder.orderId} -> Sent to POS & Tamil KOT Queue!`);
}

async function watchPortal(browser, platform, authPath, portalUrl) {
  if (!fs.existsSync(authPath)) {
    console.log(`ℹ️ [${platform}] No auth session at ${authPath} yet. Waiting for session upload...`);
    return;
  }

  console.log(`🚀 [${platform}] Starting 24x7 Headless Partner Watcher...`);
  const context = await browser.newContext({ storageState: authPath });
  const page = await context.newPage();

  // Intercept live incoming order JSON responses from Swiggy / Zomato Partner APIs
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
          await pushAggregatorOrderToPOS(platform, {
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

  // Gentle periodic keep-alive & session persistence
  setInterval(async () => {
    try {
      await context.storageState({ path: authPath });
      await page.reload({ waitUntil: "domcontentloaded", timeout: 45000 });
    } catch (e) {
      console.error(`⚠️ [${platform}] Reload check:`, e.message);
    }
  }, 45000);
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"]
  });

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
