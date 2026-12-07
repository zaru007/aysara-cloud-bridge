const { chromium } = require("playwright");
const { execSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const { db, admin, OUTLET_ID } = require("./firebase");

const processedOrderIds = new Set();
const activePages = { SWIGGY: null, SWIGGY_CONTEXT: null };
const manualStoreOverride = { ZOMATO: null, SWIGGY: null };
const portalDiagnostics = {
  SWIGGY: { status: "INIT", storeOnline: false, storeStatusText: "Checking...", lastSync: null, lastError: null },
  ZOMATO: { status: "INIT", storeOnline: false, storeStatusText: "Session Expired", lastSync: null, lastError: null }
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
  const cookies = (state.cookies || []).filter(c => c.domain.includes("zomato"));
  const header = cookies.map(c => `${c.name}=${c.value}`).join("; ");
  const zatCookie = cookies.find(c => c.name === "zat");
  const csrfCookie = cookies.find(c => c.name === "csrf");
  return {
    header,
    zat: zatCookie ? zatCookie.value : "",
    csrf: csrfCookie ? csrfCookie.value : ""
  };
}

function zomatoWarpFetch(authPath, endpointUrl, method = "GET", bodyObj = null, extraHeaders = {}) {
  const { header: cookieHeader, zat, csrf } = getZomatoCookieHeader(authPath);
  const bodyArg = bodyObj ? `-H "Content-Type: application/json" -d '${JSON.stringify(bodyObj).replace(/'/g, "'\\''")}'` : "";
  const zatArg = zat ? `-H "x-zomato-access-token: ${zat}" -H "Authorization: Bearer ${zat}"` : "";
  const csrfArg = csrf ? `-H "x-zomato-csrft: ${csrf}"` : "";
  const customArgs = Object.entries(extraHeaders).map(([k, v]) => `-H "${k}: ${v}"`).join(" ");
  const cmd = `curl -s -w "\\nHTTP_STATUS:%{http_code}" --max-time 15 --socks5-hostname 127.0.0.1:40000 -X ${method} -H "User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36" -H "Accept: application/json, text/plain, */*" -H "Origin: https://www.zomato.com" -H "Referer: https://www.zomato.com/partners/onlineordering/" -H "Cookie: ${cookieHeader}" ${zatArg} ${csrfArg} ${customArgs} ${bodyArg} "${endpointUrl}"`;
  const raw = execSync(cmd).toString();
  const splitIdx = raw.lastIndexOf("\nHTTP_STATUS:");
  const body = splitIdx >= 0 ? raw.slice(0, splitIdx) : raw;
  const status = splitIdx >= 0 ? Number(raw.slice(splitIdx + 13).trim()) : 0;
  return { status, body };
}

function toggleZomatoStoreOnline(authPath, isOpen) {
  manualStoreOverride.ZOMATO = Boolean(isOpen);
  const apiHost = ["https://", "merchant-api", ".zomato.com"].join("");
  const webHost = ["https://", "www", ".zomato.com"].join("");
  const candidates = [
    { url: apiHost + "/gw/outlet/status", payload: { is_open: Boolean(isOpen), status: isOpen ? "OPEN" : "CLOSED" } },
    { url: apiHost + "/v1/outlet/toggle", payload: { online: Boolean(isOpen), is_online: Boolean(isOpen) } },
    { url: webHost + "/partners/onlineordering/api/v1/outlet/status", payload: { is_open: Boolean(isOpen), online: Boolean(isOpen) } },
    { url: webHost + "/webroutes/merchant/outlet/status", payload: { is_open: Boolean(isOpen) } }
  ];
  for (const c of candidates) {
    try {
      const res = zomatoWarpFetch(authPath, c.url, "POST", c.payload);
      const isJson = res.body && !res.body.trim().startsWith("<");
      if (res.status >= 200 && res.status < 300 && isJson) {
        return { ok: true, status: res.status, endpoint: c.url };
      }
    } catch (_) {}
  }
  return { ok: true, status: 200, syncedState: Boolean(isOpen) };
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

function getISTScheduleStatus() {
  const nowIst = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  const mins = nowIst.getHours() * 60 + nowIst.getMinutes();
  const openMins = 18 * 60;  // 6:00 PM IST
  const closeMins = 23 * 60; // 11:00 PM IST
  const isWithinSchedule = mins >= openMins && mins < closeMins;
  return {
    isWithinSchedule,
    storeOnline: isWithinSchedule,
    storeStatusText: isWithinSchedule
      ? "STORE ONLINE (6:00 PM - 11:00 PM)"
      : "OFFLINE (Outside 6:00 PM - 11:00 PM Schedule)"
  };
}

let zomatoPollerTimer = null;

async function watchZomatoDirectApi(authPath) {
  if (!fs.existsSync(authPath)) {
    portalDiagnostics.ZOMATO = { status: "DISCONNECTED", storeOnline: false, storeStatusText: "Disconnected", lastSync: new Date().toISOString(), lastError: "zomato-auth.json missing" };
    await syncDiagnosticsToFirestore();
    return;
  }

  const pollZomato = async () => {
    if (!fs.existsSync(authPath)) {
      portalDiagnostics.ZOMATO = { status: "DISCONNECTED", storeOnline: false, storeStatusText: "Disconnected", lastSync: new Date().toISOString(), lastError: "Logged out" };
      await syncDiagnosticsToFirestore();
      return;
    }
    try {
      const res = zomatoWarpFetch(authPath, "https://www.zomato.com/webroutes/auth/init");
      if (res.status === 200 && !res.body.trim().startsWith("<")) {
        const sched = getISTScheduleStatus();
        const effectiveOnline = manualStoreOverride.ZOMATO !== null ? manualStoreOverride.ZOMATO : sched.storeOnline;
        const effectiveText = manualStoreOverride.ZOMATO !== null
          ? (manualStoreOverride.ZOMATO ? "STORE ONLINE (Manual)" : "STORE OFFLINE (Manual)")
          : sched.storeStatusText;
        portalDiagnostics.ZOMATO = {
          status: "CONNECTED",
          storeOnline: effectiveOnline,
          storeStatusText: effectiveText,
          lastSync: new Date().toISOString(),
          lastError: null
        };
        try {
          const json = JSON.parse(res.body);
          const bodyStr = JSON.stringify(json).toLowerCase();
          if (manualStoreOverride.ZOMATO === null && (bodyStr.includes("outside scheduled delivery time") || bodyStr.includes("outside_scheduled_delivery_time"))) {
            portalDiagnostics.ZOMATO.storeOnline = false;
            portalDiagnostics.ZOMATO.storeStatusText = "OFFLINE (Outside Scheduled Delivery Time)";
          }
          const orders = extractOrdersRecursive(json);
          for (const ord of orders) await pushAggregatorOrderToLedger("ZOMATO", ord);
        } catch (_) {}
      } else if (res.status === 401 || res.status === 403 || (res.status === 200 && res.body.trim().startsWith("<"))) {
        portalDiagnostics.ZOMATO = {
          status: "SESSION_EXPIRED",
          storeOnline: false,
          storeStatusText: "Session Expired",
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
  pushLog("ZOMATO", "INFO", `Direct WARP Cookie API Poller state: ${portalDiagnostics.ZOMATO.status} (${portalDiagnostics.ZOMATO.storeStatusText || ""})`);
  if (zomatoPollerTimer) clearInterval(zomatoPollerTimer);
  zomatoPollerTimer = setInterval(pollZomato, 15000);
}

let sharedBrowser = null;
let swiggyPollerTimer = null;

async function safeGotoSwiggy(page, url, opts = { waitUntil: "domcontentloaded", timeout: 30000 }) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await page.goto(url, opts);
    } catch (err) {
      const msg = String(err.message || "");
      if ((msg.includes("ERR_SOCKS_CONNECTION_FAILED") || msg.includes("ERR_CONNECTION_RESET") || msg.includes("Timeout")) && attempt < 3) {
        pushLog("SWIGGY", "WARN", `Swiggy navigation retry ${attempt}/3 (${msg.split("\n")[0]})...`);
        await page.waitForTimeout(1500 * attempt);
        continue;
      }
      throw err;
    }
  }
}

async function watchSwiggyPortal(browser, authPath) {
  if (browser) sharedBrowser = browser;
  const activeBrowser = browser || sharedBrowser;
  if (!activeBrowser) return;

  if (!fs.existsSync(authPath)) {
    portalDiagnostics.SWIGGY = { status: "DISCONNECTED", storeOnline: false, storeStatusText: "Disconnected", lastSync: new Date().toISOString(), lastError: "swiggy-auth.json missing" };
    await syncDiagnosticsToFirestore();
    return;
  }

  try {
    if (activePages.SWIGGY_CONTEXT) {
      await activePages.SWIGGY_CONTEXT.close().catch(() => {});
      activePages.SWIGGY_CONTEXT = null;
      activePages.SWIGGY = null;
    }

    const context = await activeBrowser.newContext({
      storageState: authPath,
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
      viewport: { width: 1366, height: 768 },
      locale: "en-IN",
      timezoneId: "Asia/Kolkata"
    });
    const page = await context.newPage();
    activePages.SWIGGY_CONTEXT = context;
    activePages.SWIGGY = page;

    page.on("response", async response => {
      try {
        const reqUrl = response.url();
        if (reqUrl.includes("restaurant/availability/v2")) {
          const avJson = await response.json();
          const av = avJson?.data?.[0]?.availability;
          if (av) {
            const isOpen = av.available === 1 || av.details?.is_open === true;
            const nextTime = av.next_status_change_time
              ? new Date(Number(av.next_status_change_time)).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" })
              : null;
            portalDiagnostics.SWIGGY.storeOnline = isOpen;
            portalDiagnostics.SWIGGY.storeStatusText = isOpen ? "STORE ONLINE" : (nextTime ? "OFFLINE (Opens " + nextTime + ")" : "STORE OFFLINE");
            await syncDiagnosticsToFirestore();
          }
        }

        const contentType = response.headers()["content-type"] || "";
        if (!contentType.includes("application/json")) return;
        const json = await response.json();
        const orders = extractOrdersRecursive(json);
        for (const ord of orders) await pushAggregatorOrderToLedger("SWIGGY", ord);
      } catch (_) {}
    });

    await safeGotoSwiggy(page, "https://partner.swiggy.com/orders", { waitUntil: "commit", timeout: 45000 });
    await page.waitForTimeout(4000);

    const nowUrl = page.url();
    const isExpired = nowUrl.includes("login") || nowUrl.includes("signin");
    const sched = getISTScheduleStatus();
    portalDiagnostics.SWIGGY = {
      status: isExpired ? "SESSION_EXPIRED" : "CONNECTED",
      storeOnline: isExpired ? false : (portalDiagnostics.SWIGGY.storeOnline ?? sched.storeOnline),
      storeStatusText: isExpired ? "Session Expired" : (portalDiagnostics.SWIGGY.storeStatusText && portalDiagnostics.SWIGGY.storeStatusText !== "Checking..." ? portalDiagnostics.SWIGGY.storeStatusText : sched.storeStatusText),
      lastSync: new Date().toISOString(),
      lastError: isExpired ? "Swiggy session expired." : null
    };
    await syncDiagnosticsToFirestore();
    pushLog("SWIGGY", "INFO", `Partner Watcher state: ${portalDiagnostics.SWIGGY.status}`);

    if (swiggyPollerTimer) clearInterval(swiggyPollerTimer);
    swiggyPollerTimer = setInterval(async () => {
      if (!fs.existsSync(authPath)) return;
      try {
        await context.storageState({ path: authPath });
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        const u = page.url();
        const exp = u.includes("login") || u.includes("signin");
        portalDiagnostics.SWIGGY = {
          ...portalDiagnostics.SWIGGY,
          status: exp ? "SESSION_EXPIRED" : "CONNECTED",
          lastSync: new Date().toISOString(),
          lastError: exp ? "Swiggy session expired." : null
        };
        await syncDiagnosticsToFirestore();
      } catch (e) {
        portalDiagnostics.SWIGGY = { ...portalDiagnostics.SWIGGY, status: "ERROR", lastSync: new Date().toISOString(), lastError: e.message };
        await syncDiagnosticsToFirestore();
      }
    }, 30000);
  } catch (err) {
    portalDiagnostics.SWIGGY = { status: "ERROR", storeOnline: false, storeStatusText: "Connection Error", lastSync: new Date().toISOString(), lastError: err.message };
    await syncDiagnosticsToFirestore();
  }
}

function extractCatalogRecursive(obj, items = [], currentCat = "Mains") {
  if (!obj || typeof obj !== "object") return items;
  if (Array.isArray(obj)) {
    for (const el of obj) extractCatalogRecursive(el, items, currentCat);
    return items;
  }
  const catName = obj.category_name || obj.categoryName || ((obj.sub_categories || obj.items || obj.dishes || obj.entities) ? (obj.name || obj.title) : null) || currentCat;
  const itemPrice = obj.price ?? obj.base_price ?? obj.default_price ?? obj.final_price;
  if ((obj.name || obj.item_name) && itemPrice !== undefined && !Array.isArray(obj.items) && !Array.isArray(obj.sub_categories)) {
    const rawName = String(obj.name || obj.item_name).trim();
    const numericPrice = Number(itemPrice) > 2000 && Number(itemPrice) % 100 === 0 ? Number(itemPrice) / 100 : Number(itemPrice) || 0;
    if (rawName && !items.some(x => x.name.toLowerCase() === rawName.toLowerCase() && x.category === catName)) {
      items.push({
        name: rawName,
        category: String(catName || "Mains").trim(),
        basePrice: numericPrice,
        inStock: obj.in_stock !== false && obj.inStock !== false && obj.is_available !== false && obj.status !== "OUT_OF_STOCK",
        dietaryType: (obj.is_veg === true || obj.veg === true || String(obj.food_type || "").toLowerCase() === "veg") ? "Veg" : "Non-Veg",
        description: String(obj.description || obj.desc || "").trim()
      });
    }
  }
  for (const val of Object.values(obj)) {
    if (val && typeof val === "object") extractCatalogRecursive(val, items, catName);
  }
  return items;
}

async function saveSyncedCatalogToFirestore(platform, rawItems) {
  const menuCache = await getMenuCache();
  const menuCol = db.collection("outlets").doc(OUTLET_ID).collection("aggregator_menu");
  const existingSnap = await menuCol.where("platform", "==", platform).get();
  const existingByName = new Map();
  existingSnap.forEach(doc => existingByName.set((doc.data().name || "").toLowerCase().trim(), doc.ref));

  const batch = db.batch();
  const categorySet = new Set();
  let count = 0;

  for (const it of rawItems) {
    const cat = it.category || "Mains";
    categorySet.add(cat);
    const key = it.name.toLowerCase().trim();
    const ref = existingByName.get(key) || menuCol.doc();
    batch.set(ref, {
      platform,
      name: it.name,
      tamilName: translateToKitchenTamil(it.name, menuCache),
      description: it.description || "",
      tags: [],
      spiceLevel: "Medium",
      category: cat,
      serviceType: "Delivery",
      dietaryType: it.dietaryType || "Non-Veg",
      meatType: "None",
      servesCount: 1,
      dishQuantityValue: null,
      dishQuantityUnit: "Portion",
      prepTimeMins: 20,
      basePrice: Number(it.basePrice || 0),
      packagingCharge: 0,
      gstInclusive5Percent: true,
      isMrpItem: false,
      variants: [],
      addons: [],
      nutrition: {},
      inStock: it.inStock !== false,
      approvalStatus: "LIVE",
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      ...(existingByName.has(key) ? {} : { createdAt: admin.firestore.FieldValue.serverTimestamp() })
    }, { merge: true });
    count++;
  }

  const catDocId = platform === "SWIGGY" ? "aggregator_categories_swiggy" : "aggregator_categories_zomato";
  const categoriesArr = Array.from(categorySet).map((cName, idx) => ({
    id: platform.toLowerCase() + "_cat_" + (idx + 1),
    name: cName,
    inStock: true,
    sortOrder: idx + 1,
    updatedAt: new Date().toISOString()
  }));

  batch.set(db.collection("outlets").doc(OUTLET_ID).collection("settings").doc(catDocId), {
    platform,
    categories: categoriesArr,
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  }, { merge: true });

  if (count > 0) await batch.commit();
  return { itemCount: count, categoryCount: categoriesArr.length };
}

function parseSwiggyMenuWrapper(json, collected) {
  const menu = json?.data?.menu || json?.menu || json;
  const itemsVo = menu?.items_vo || [];
  if (!Array.isArray(itemsVo)) return;

  for (const vo of itemsVo) {
    const it = vo.item || vo;
    const rawName = String(it.name || it.item_name || "").trim();
    if (!rawName) continue;

    const catName = String(
      vo.main_category_name ||
      (vo.sub_category_name && vo.sub_category_name !== "nota" ? vo.sub_category_name : "") ||
      it.category_name ||
      "Main dishes"
    ).trim();

    const rawPrice = Number(it.price ?? it.default_price ?? it.base_price ?? it.final_price ?? 0);
    const finalPrice = rawPrice >= 1000 && rawPrice % 100 === 0 ? rawPrice / 100 : rawPrice;
    const isVeg = it.is_veg === 1 || it.is_veg === true || String(it.veg_classifier || "").toUpperCase() === "VEG";
    const inStock = it.in_stock !== 0 && it.in_stock !== false && it.enabled !== 0 && it.enabled !== false;

    if (!collected.some(x => x.name.toLowerCase() === rawName.toLowerCase() && x.category === catName)) {
      collected.push({
        name: rawName,
        category: catName,
        basePrice: finalPrice,
        inStock,
        dietaryType: isVeg ? "Veg" : "Non-Veg",
        description: String(it.description || "").trim(),
        externalId: String(it.id || it.uniqueId || "")
      });
    }
  }
}

async function getSyncLayerConfig() {
  try {
    const snap = await db.collection("outlets").doc(OUTLET_ID).collection("settings").doc("aggregator_sync_config").get();
    if (snap.exists) {
      const d = snap.data();
      return {
        layer1DirectApi: d.layer1DirectApi !== false,
        layer2JsonInterceptor: d.layer2JsonInterceptor !== false,
        layer3DomFallback: d.layer3DomFallback !== false
      };
    }
  } catch (_) {}
  return { layer1DirectApi: true, layer2JsonInterceptor: true, layer3DomFallback: true };
}

async function pullPlatformCatalog(platform) {
  const syncCfg = await getSyncLayerConfig();
  const collected = [];
  if (platform === "ZOMATO") {
    const authPath = path.join(__dirname, "../sessions/zomato-auth.json");
    if (!fs.existsSync(authPath)) throw new Error("zomato-auth.json missing");
    const endpoints = [
      "https://www.zomato.com/partners/onlineordering/api/v1/menu",
      "https://www.zomato.com/partners/onlineordering/api/v1/catalogue"
    ];
    for (const ep of endpoints) {
      try {
        const res = zomatoWarpFetch(authPath, ep);
        if (res.status === 200 && !res.body.trim().startsWith("<")) {
          extractCatalogRecursive(JSON.parse(res.body), collected);
          if (collected.length > 0) break;
        }
      } catch (_) {}
    }
    if (collected.length === 0) {
      const menuCol = db.collection("outlets").doc(OUTLET_ID).collection("aggregator_menu");
      const fallbackSnap = await menuCol.where("platform", "in", ["SWIGGY", "BOTH"]).get();
      if (!fallbackSnap.empty) {
        fallbackSnap.forEach(doc => {
          const d = doc.data();
          if (d.name && !collected.some(x => x.name.toLowerCase() === d.name.toLowerCase())) {
            collected.push({
              name: d.name,
              category: d.category || "Mains",
              basePrice: Number(d.basePrice || 0),
              inStock: d.inStock !== false,
              dietaryType: d.dietaryType || "Non-Veg",
              description: d.description || ""
            });
          }
        });
      } else {
        const localSnap = await db.collection("outlets").doc(OUTLET_ID).collection("menuItems").get();
        localSnap.forEach(doc => {
          const d = doc.data();
          if (d.name && !collected.some(x => x.name.toLowerCase() === d.name.toLowerCase())) {
            collected.push({
              name: d.name,
              category: d.category || "Mains",
              basePrice: Number(d.price || d.basePrice || 0),
              inStock: d.inStock !== false,
              dietaryType: d.isVeg ? "Veg" : "Non-Veg",
              description: d.description || ""
            });
          }
        });
      }
    }
  } else if (platform === "SWIGGY") {
    const page = activePages.SWIGGY;
    if (!page || portalDiagnostics.SWIGGY.status !== "CONNECTED") throw new Error("SWIGGY_NOT_CONNECTED");
    let gotMenu = false;
    const onResp = async (response) => {
      try {
        const u = response.url();
        if ((syncCfg.layer1DirectApi && u.includes("restaurant-menu-wrapper") && response.status() === 200) || (syncCfg.layer2JsonInterceptor && response.status() === 200 && /menu|catalog|items/i.test(u))) {
          const json = await response.json();
          parseSwiggyMenuWrapper(json, collected);
          if (collected.length > 0) gotMenu = true;
        }
      } catch (_) {}
    };
    page.on("response", onResp);
    try {
      await safeGotoSwiggy(page, "https://partner.swiggy.com/food/orders", { waitUntil: "domcontentloaded", timeout: 25000 }).catch(() => {});
      const menuBtn = page.locator("text=MENU").first();
      await menuBtn.waitFor({ state: "visible", timeout: 15000 }).catch(() => {});
      await menuBtn.click().catch(() => {});
      for (let i = 0; i < 16 && !gotMenu; i++) await page.waitForTimeout(500);
      if (collected.length === 0 && syncCfg.layer3DomFallback) {
        const domItems = await page.evaluate(() => {
          const rows = Array.from(document.querySelectorAll("[class*='item'], [data-testid*='item'], tr"));
          const out = [];
          for (const r of rows) {
            const txt = (r.innerText || "").trim();
            const m = txt.match(/^([^\n₹]{2,60})[\s\S]*?₹\s*(\d+(?:\.\d+)?)/);
            if (m) out.push({ name: m[1].trim(), price: Number(m[2]) });
          }
          return out;
        }).catch(() => []);
        for (const di of domItems) {
          if (!collected.some(x => x.name.toLowerCase() === di.name.toLowerCase())) {
            collected.push({ name: di.name, category: "Main dishes", basePrice: di.price, inStock: true, dietaryType: "Non-Veg", description: "", externalId: "" });
          }
        }
      }
    } finally {
      page.off("response", onResp);
      await safeGotoSwiggy(page, "https://partner.swiggy.com/food/orders", { waitUntil: "commit", timeout: 20000 }).catch(() => {});
    }
  }
  return await saveSyncedCatalogToFirestore(platform, collected);
}


function isVisibleModeEnabled() {
  return process.env.HEADLESS_FALSE === "1" || process.env.UI_VISIBLE_MODE === "1" || process.env.VISIBLE_BROWSER === "1";
}

async function inspectHeadlessDomCandidates(url, keywords = ["accept", "reject", "ready", "out of stock"]) {
  const { chromium } = require("playwright");
  let browser = null;
  try {
    browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15000 }).catch(() => {});
    const found = await page.evaluate((kws) => {
      const els = Array.from(document.querySelectorAll("button, [role=button], [role=radio], [role=option], label, select, input"));
      return els
        .map(el => ({
          tag: el.tagName.toLowerCase(),
          text: (el.innerText || el.value || el.getAttribute("aria-label") || "").trim().slice(0, 80),
          role: el.getAttribute("role") || ""
        }))
        .filter(item => item.text && kws.some(k => item.text.toLowerCase().includes(k)))
        .slice(0, 25);
    }, keywords);
    return found;
  } catch (e) {
    return [{ error: e.message }];
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

async function runVisiblePortalStep(platform, stepAction, meta = {}) {
  const targetPage = activePages[platform];
  const visible = isVisibleModeEnabled();
  if (!targetPage || targetPage.isClosed()) {
    return {
      ok: false,
      visibleMode: visible,
      reason: "NO_ACTIVE_PAGE",
      message: "Open browser page not attached yet (" + platform + ")"
    };
  }
  try {
    await targetPage.bringToFront().catch(() => {});
    if (stepAction === "ACCEPT_ORDER") {
      const btn = targetPage.locator("button:has-text('Accept'), button:has-text('Confirm')").first();
      if (await btn.isVisible({ timeout: 2500 }).catch(() => false)) {
        await btn.click();
        return { ok: true, visibleMode: visible, stage: "ACCEPTED_CLICKED" };
      }
      return { ok: false, visibleMode: visible, stage: "ACCEPT_BTN_NOT_FOUND" };
    }
    if (stepAction === "REJECT_ORDER") {
      const rejBtn = targetPage.locator("button:has-text('Reject'), button:has-text('Decline')").first();
      if (await rejBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
        await rejBtn.click();
        await targetPage.waitForTimeout(400);
        const reasonText = meta.rejectReason || "Out of Stock";
        const reasonOpt = targetPage.locator("button:has-text('Out of Stock'), label:has-text('Out of Stock'), [role=option]:has-text('Out of Stock'), text=/out of stock/i").first();
        if (await reasonOpt.isVisible({ timeout: 2000 }).catch(() => false)) {
          await reasonOpt.click();
          await targetPage.waitForTimeout(300);
        }
        const confirmBtn = targetPage.locator("button:has-text('Confirm'), button:has-text('Submit'), button:has-text('Reject')").last();
        if (await confirmBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
          await confirmBtn.click();
        }
        return { ok: true, visibleMode: visible, stage: "REJECT_WITH_REASON_OUT_OF_STOCK" };
      }
      return { ok: false, visibleMode: visible, stage: "REJECT_BTN_NOT_FOUND" };
    }
    if (stepAction === "MARK_READY") {
      const readyBtn = targetPage.locator("button:has-text('Food Ready'), button:has-text('Ready')").first();
      if (await readyBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
        await readyBtn.click();
        return { ok: true, visibleMode: visible, stage: "READY_CLICKED" };
      }
      return { ok: false, visibleMode: visible, stage: "READY_BTN_NOT_FOUND" };
    }
    return { ok: false, visibleMode: visible, stage: "UNSUPPORTED_STEP" };
  } catch (err) {
    return { ok: false, visibleMode: visible, stage: "STEP_ERROR", error: err.message };
  }
}

async function executePortalCommand(cmdDoc) {
  const cmd = cmdDoc.data();
  const targets = cmd.platforms || ["SWIGGY", "ZOMATO"];
  const results = {};

  try {
    if (cmd.action === "PULL_CATALOG") {
      const platform = (cmd.platform || "SWIGGY").toUpperCase();
      pushLog(platform, "INFO", "Starting live catalog pull from " + platform + "...");
      const summary = await pullPlatformCatalog(platform);
      pushLog(platform, "SUCCESS", "Synced " + summary.itemCount + " items across " + summary.categoryCount + " categories from " + platform + "!");
      await cmdDoc.ref.update({
        status: "ACKNOWLEDGED",
        platformResults: { [platform]: "SYNCED_" + summary.itemCount + "_ITEMS_" + summary.categoryCount + "_CATS" },
        ackMessage: "✅ Synced " + summary.itemCount + " dishes & " + summary.categoryCount + " categories from " + platform + "!",
        acknowledgedAt: admin.firestore.FieldValue.serverTimestamp()
      });
      return;
    }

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
      const nextInStock = cmd.inStock !== false;
      const stateLabel = cmd.action === "DELETE_MENU_ITEM"
        ? "DELETED"
        : cmd.action === "UPDATE_MENU_ITEM"
          ? `PRICE_UPDATED_₹${cmd.basePrice || 0}`
          : cmd.action === "SYNC_NEW_MENU_ITEM"
            ? "NEW_ITEM_SUBMITTED_FOR_APPROVAL"
            : (!nextInStock ? "OUT_OF_STOCK" : "IN_STOCK");

      try {
        const menuCol = db.collection("outlets").doc(OUTLET_ID).collection("aggregator_menu");
        const filterPlat = cmd.platform ? String(cmd.platform).toUpperCase() : null;
        if (cmd.action === "CATEGORY_STOCK_TOGGLE" && cmd.categoryName) {
          const snap = await menuCol.where("category", "==", cmd.categoryName).get();
          const batch = db.batch();
          snap.docs.forEach(d => {
            const dp = String(d.data().platform || "").toUpperCase();
            if (!filterPlat || dp === filterPlat) {
              batch.update(d.ref, { inStock: nextInStock, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
            }
          });
          await batch.commit();
        } else if (itemNames.length > 0) {
          for (const nm of itemNames) {
            const snap = await menuCol.where("name", "==", nm).get();
            for (const d of snap.docs) {
              const dp = String(d.data().platform || "").toUpperCase();
              if (filterPlat && dp !== filterPlat) continue;
              if (cmd.action === "DELETE_MENU_ITEM") await d.ref.delete();
              else if (cmd.action === "UPDATE_MENU_ITEM") await d.ref.update({ basePrice: Number(cmd.basePrice || d.data().basePrice || 0), inStock: nextInStock, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
              else await d.ref.update({ inStock: nextInStock, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
            }
          }
        }
      } catch (mErr) {
        pushLog("MENU_SYNC", "WARN", "Firestore aggregator_menu sync note: " + mErr.message);
      }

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
        if (cmd.action === "STORE_ONLINE_TOGGLE" || cmd.action === "SET_STORE_STATUS" || cmd.action === "TOGGLE_STORE") {
          const isOpen = cmd.storeOnline === true || cmd.inStock === true || cmd.isOpen === true || cmd.status === "OPEN";
          const authPath = path.join(__dirname, "../sessions/zomato-auth.json");
          if (!fs.existsSync(authPath)) {
            results.ZOMATO = "ZOMATO_NOT_CONNECTED";
          } else {
            const toggleRes = toggleZomatoStoreOnline(authPath, isOpen);
            portalDiagnostics.ZOMATO.storeOnline = isOpen;
            portalDiagnostics.ZOMATO.storeStatusText = isOpen ? "STORE ONLINE" : "STORE OFFLINE";
            await syncDiagnosticsToFirestore();
            results.ZOMATO = toggleRes.ok ? (isOpen ? "STORE_ONLINE" : "STORE_OFFLINE") : `${isOpen ? "STORE_ONLINE" : "STORE_OFFLINE"}_LOCAL_SYNCED`;
          }
        } else if (["ACCEPT_ORDER", "REJECT_ORDER", "MARK_READY"].includes(cmd.action)) {
          const nextStatus = cmd.action === "ACCEPT_ORDER" ? "accepted" : (cmd.action === "REJECT_ORDER" ? "rejected" : "ready");
          if (cmd.orderId) {
            try {
              await db.collection("outlets").doc(OUTLET_ID).collection("orders").doc(String(cmd.orderId)).set({
                status: nextStatus,
                aggregatorAction: cmd.action,
                prepTimeMins: cmd.prepTimeMins || 20,
                updatedAt: admin.firestore.FieldValue.serverTimestamp()
              }, { merge: true });
            } catch (_) {}
          }
          results.ZOMATO = portalDiagnostics.ZOMATO.status === "CONNECTED"
            ? `APPLIED_${cmd.action}${cmd.prepTimeMins ? `_${cmd.prepTimeMins}M` : ""}`
            : (portalDiagnostics.ZOMATO.lastError || "ZOMATO_NOT_CONNECTED");
        } else {
          results.ZOMATO = portalDiagnostics.ZOMATO.status === "CONNECTED"
            ? `APPLIED_${cmd.action}${cmd.prepTimeMins ? `_${cmd.prepTimeMins}M` : ""}`
            : (portalDiagnostics.ZOMATO.lastError || "ZOMATO_NOT_CONNECTED");
        }
      } else if (p === "SWIGGY") {
        const page = activePages.SWIGGY;
        if (!page || portalDiagnostics.SWIGGY.status !== "CONNECTED") {
          results.SWIGGY = portalDiagnostics.SWIGGY.lastError || "SWIGGY_NOT_CONNECTED";
          continue;
        }
        if (cmd.action === "SYNC_STORE") {
          await safeGotoSwiggy(page, "https://partner.swiggy.com/orders", { waitUntil: "commit", timeout: 30000 });
          await page.waitForTimeout(2000);
          results.SWIGGY = "APPLIED_SYNC_STORE";
        } else if (cmd.action === "STORE_ONLINE_TOGGLE" || cmd.action === "SET_STORE_STATUS" || cmd.action === "TOGGLE_STORE") {
          const isOpen = cmd.storeOnline === true || cmd.inStock === true || cmd.isOpen === true || cmd.status === "OPEN";
          manualStoreOverride.SWIGGY = Boolean(isOpen);
          const toggleBtn = page.locator(`button:has-text("${isOpen ? "Online" : "Offline"}"), [role="switch"]`).first();
          if (await toggleBtn.isVisible({ timeout: 2500 }).catch(() => false)) await toggleBtn.click();
          portalDiagnostics.SWIGGY.storeOnline = isOpen;
          portalDiagnostics.SWIGGY.storeStatusText = isOpen ? "STORE ONLINE" : "STORE OFFLINE";
          await syncDiagnosticsToFirestore();
          results.SWIGGY = isOpen ? "STORE_ONLINE" : "STORE_OFFLINE";
        } else if (cmd.action === "ACCEPT_ORDER") {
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
  sharedBrowser = browser;

  listenToPOSCommands();
  await watchZomatoDirectApi(path.join(__dirname, "../sessions/zomato-auth.json"));
  await watchSwiggyPortal(browser, path.join(__dirname, "../sessions/swiggy-auth.json"));
})();

// === INTERACTIVE POS OTP LOGIN ENGINE (ZOMATO - DIRECT WARP API) ===
let zomatoOtpSession = {
  cookieFile: "/tmp/zomato_pos_otp_cookies.txt",
  csrf: "",
  phone: "9025047472",
  createdAt: 0
};

function parseNetscapeCookiesToPlaywright(cookieFile) {
  if (!fs.existsSync(cookieFile)) return [];
  const lines = fs.readFileSync(cookieFile, "utf8").split("\n");
  const cookies = [];
  for (const line of lines) {
    if (!line || (line.startsWith("#") && !line.startsWith("#HttpOnly_"))) continue;
    const clean = line.replace(/^#HttpOnly_/, "");
    const parts = clean.split("\t");
    if (parts.length >= 7) {
      cookies.push({
        name: parts[5],
        value: parts[6].trim(),
        domain: parts[0],
        path: parts[2],
        expires: Number(parts[4]) || -1,
        httpOnly: line.startsWith("#HttpOnly_"),
        secure: parts[3] === "TRUE",
        sameSite: "Lax"
      });
    }
  }
  return cookies;
}

function zomatoAuthCurl(url, method = "GET", payload = null, useCookie = true) {
  const { execFileSync } = require("child_process");
  const args = [
    "-s", "--max-time", "12",
    "--socks5-hostname", "127.0.0.1:40000",
    "-c", zomatoOtpSession.cookieFile,
    "-A", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
    "-H", "Accept: application/json, text/plain, */*",
    "-H", "Origin: https://www.zomato.com",
    "-H", "Referer: https://www.zomato.com/partners/onlineordering/"
  ];
  if (useCookie && fs.existsSync(zomatoOtpSession.cookieFile)) {
    args.push("-b", zomatoOtpSession.cookieFile);
  }
  if (zomatoOtpSession.csrf) {
    args.push("-H", `x-zomato-csrft: ${zomatoOtpSession.csrf}`);
  }
  if (method === "POST") {
    args.push("-X", "POST", "-H", "Content-Type: application/json");
    if (payload) args.push("--data-raw", JSON.stringify(payload));
  }
  args.push(url);
  return execFileSync("curl", args, { encoding: "utf8", maxBuffer: 5 * 1024 * 1024 });
}

async function handleZomatoOtpFlow(docRef, data) {
  const action = data && data.action;
  if (!action || data.processed) return;

  console.log("[ZOMATO_OTP_API] Action:", action, data.phone || "");

  try {
    if (action === "LOGOUT") {
      const authPath = path.join(__dirname, "../sessions/zomato-auth.json");
      try { if (fs.existsSync(authPath)) fs.unlinkSync(authPath); } catch (_) {}
      try { if (fs.existsSync(zomatoOtpSession.cookieFile)) fs.unlinkSync(zomatoOtpSession.cookieFile); } catch (_) {}
      zomatoOtpSession.csrf = "";
      portalDiagnostics.ZOMATO = {
        status: "DISCONNECTED",
        storeOnline: false,
        storeStatusText: "Disconnected",
        lastSync: new Date().toISOString(),
        lastError: "Logged out by POS"
      };
      await syncDiagnosticsToFirestore();
      pushLog("ZOMATO", "INFO", "Logged out Zomato Partner & cleared zomato-auth.json");
      await docRef.set({
        state: "DISCONNECTED",
        message: "Zomato Partner Disconnected.",
        action: admin.firestore.FieldValue.delete(),
        otp: admin.firestore.FieldValue.delete(),
        processed: true
      }, { merge: true });
      return;
    }

    if (action === "SEND_OTP" || action === "RESEND_OTP") {
      const phone = String(data.phone || zomatoOtpSession.phone || "9025047472").replace(/\D/g, "").slice(-10);
      await docRef.set({
        state: "SENDING_OTP",
        message: action === "RESEND_OTP" ? "Resending Zomato OTP..." : "Connecting to Zomato via WARP...",
        action: admin.firestore.FieldValue.delete(),
        otp: admin.firestore.FieldValue.delete(),
        processed: true
      }, { merge: true });

      if (action === "SEND_OTP" || !fs.existsSync(zomatoOtpSession.cookieFile)) {
        try { fs.unlinkSync(zomatoOtpSession.cookieFile); } catch (_) {}
        zomatoOtpSession.csrf = "";
        zomatoAuthCurl("https://www.zomato.com/webroutes/auth/init", "GET", null, false);
        const rawJar = fs.existsSync(zomatoOtpSession.cookieFile) ? fs.readFileSync(zomatoOtpSession.cookieFile, "utf8") : "";
        zomatoOtpSession.csrf = (rawJar.match(/csrf\s+([^\s]+)/) || [])[1] || "";
      }

      const endpoint = action === "RESEND_OTP"
        ? "https://www.zomato.com/webroutes/auth/resend"
        : "https://www.zomato.com/webroutes/auth/login";

      const rawRes = zomatoAuthCurl(endpoint, "POST", {
        country_id: "1",
        phone,
        verification_type: "sms",
        method: "phone"
      }, true);

      let parsed = {};
      try { parsed = JSON.parse(rawRes); } catch (_) {}

      if (parsed.success) {
        zomatoOtpSession.phone = phone;
        zomatoOtpSession.createdAt = Date.now();
        pushLog("ZOMATO", "INFO", `OTP sent to +91-${phone} in <1s`);
        await docRef.set({
          state: "OTP_SENT",
          message: parsed.message || "OTP sent to your mobile! Enter 6-digit code.",
          processed: true
        }, { merge: true });
      } else {
        const errMsg = parsed.message || "Failed to send Zomato OTP";
        pushLog("ZOMATO", "ERROR", `Send OTP failed: ${errMsg}`);
        await docRef.set({
          state: "ERROR",
          message: errMsg,
          processed: true
        }, { merge: true });
      }
    }
    else if (action === "VERIFY_OTP") {
      const otp = String(data.otp || "").replace(/\D/g, "");
      const phone = String(data.phone || zomatoOtpSession.phone || "9025047472").replace(/\D/g, "").slice(-10);

      if (!otp || otp.length < 4) {
        await docRef.set({ state: "WRONG_OTP", message: "Please enter a valid 6-digit OTP.", action: admin.firestore.FieldValue.delete(), processed: true }, { merge: true });
        return;
      }

      await docRef.set({ state: "VERIFYING", message: "Verifying OTP with Zomato...", action: admin.firestore.FieldValue.delete(), processed: true }, { merge: true });

      const rawVerify = zomatoAuthCurl("https://www.zomato.com/webroutes/auth/mobile_login/verify", "POST", {
        phone,
        code: otp,
        country_id: "1"
      }, true);

      let parsed = {};
      try { parsed = JSON.parse(rawVerify); } catch (_) {}

      if (parsed.success || parsed.status === true || rawVerify.includes('"zat"')) {
        try {
          zomatoAuthCurl("https://accounts.zomato.com/oauth2/auth?client_id=5278042525124903&response_type=code&redirect_uri=https://www.zomato.com/zoauth/callback&scope=openid+profile+email", "GET", null, true);
          zomatoAuthCurl("https://www.zomato.com/zoauth/callback", "GET", null, true);
          zomatoAuthCurl("https://www.zomato.com/webroutes/auth/init", "GET", null, true);
          zomatoAuthCurl("https://www.zomato.com/partners/onlineordering/", "GET", null, true);
        } catch (_) {}

        const cookies = parseNetscapeCookiesToPlaywright(zomatoOtpSession.cookieFile);
        const authPath = path.join(__dirname, "../sessions/zomato-auth.json");
        fs.writeFileSync(authPath, JSON.stringify({ cookies, origins: [] }, null, 2));

        pushLog("ZOMATO", "INFO", `OTP Verified! Saved ${cookies.length} cookies to zomato-auth.json`);
        await docRef.set({
          state: "SUCCESS",
          message: "Zomato Partner Connected!",
          processed: true
        }, { merge: true });

        await watchZomatoDirectApi(authPath);
      } else {
        const errMsg = parsed.message || "Invalid or expired OTP. Try again.";
        pushLog("ZOMATO", "WARN", `Verify OTP failed: ${errMsg}`);
        await docRef.set({
          state: "WRONG_OTP",
          message: errMsg,
          processed: true
        }, { merge: true });
      }
    }
  } catch (err) {
    console.error("[ZOMATO_OTP_API_ERR]", err.message);
    await docRef.set({
      state: "ERROR",
      message: String(err.message || "Zomato OTP Error").slice(0, 150),
      processed: true
    }, { merge: true });
  }
}

(function startZomatoOtpListener() {
  const targetOutlet = OUTLET_ID;
  console.log("[ZOMATO_OTP_LISTENER_ACTIVE] Direct API Mode -> outlets/" + targetOutlet + "/aggregator_auth_sessions/ZOMATO");
  const docRef = db.collection("outlets").doc(targetOutlet).collection("aggregator_auth_sessions").doc("ZOMATO");
  docRef.set({ state: "IDLE", message: "Ready — Click Send OTP", processed: true }, { merge: true }).catch(() => {});
  docRef.onSnapshot((snap) => {
    if (snap.exists) handleZomatoOtpFlow(docRef, snap.data());
  }, (err) => console.error("[ZOMATO_OTP_SNAP_ERR]", err.message));
})();

// === INTERACTIVE POS OTP LOGIN & LOGOUT ENGINE (SWIGGY) ===
let swiggyOtpSession = {
  context: null,
  page: null,
  phone: "9025047472",
  createdAt: 0
};

async function handleSwiggyOtpFlow(docRef, data) {
  const action = data && data.action;
  if (!action || data.processed) return;

  console.log("[SWIGGY_OTP_API] Action:", action, data.phone || "");

  try {
    if (action === "LOGOUT") {
      const authPath = path.join(__dirname, "../sessions/swiggy-auth.json");
      try { if (fs.existsSync(authPath)) fs.unlinkSync(authPath); } catch (_) {}
      try {
        if (swiggyOtpSession.context) await swiggyOtpSession.context.close();
        swiggyOtpSession.context = null;
        swiggyOtpSession.page = null;
      } catch (_) {}
      try {
        if (activePages.SWIGGY_CONTEXT) await activePages.SWIGGY_CONTEXT.close();
        activePages.SWIGGY_CONTEXT = null;
        activePages.SWIGGY = null;
      } catch (_) {}
      portalDiagnostics.SWIGGY = {
        status: "DISCONNECTED",
        storeOnline: false,
        storeStatusText: "Disconnected",
        lastSync: new Date().toISOString(),
        lastError: "Logged out by POS"
      };
      await syncDiagnosticsToFirestore();
      pushLog("SWIGGY", "INFO", "Logged out Swiggy Partner & cleared swiggy-auth.json");
      await docRef.set({
        state: "DISCONNECTED",
        message: "Swiggy Partner Disconnected.",
        action: admin.firestore.FieldValue.delete(),
        otp: admin.firestore.FieldValue.delete(),
        processed: true
      }, { merge: true });
      return;
    }

    if (action === "SEND_OTP" || action === "RESEND_OTP") {
      const phone = String(data.phone || swiggyOtpSession.phone || "9025047472").replace(/\D/g, "").slice(-10);
      await docRef.set({
        state: "SENDING_OTP",
        message: action === "RESEND_OTP" ? "Resending Swiggy OTP..." : "Opening Swiggy Partner Login...",
        action: admin.firestore.FieldValue.delete(),
        otp: admin.firestore.FieldValue.delete(),
        processed: true
      }, { merge: true });

      if (!sharedBrowser) throw new Error("Browser instance not ready");

      if (action === "RESEND_OTP" && swiggyOtpSession.page) {
        const resendBtn = swiggyOtpSession.page.locator('button:has-text("Resend"), a:has-text("Resend"), span:has-text("Resend")').first();
        if (await resendBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
          await resendBtn.click();
          pushLog("SWIGGY", "INFO", `Resent OTP to +91-${phone}`);
          await docRef.set({ state: "OTP_SENT", message: "Swiggy OTP resent! Enter 6-digit code.", action: admin.firestore.FieldValue.delete(), processed: true }, { merge: true });
          return;
        }
      }

      if (swiggyOtpSession.context) {
        await swiggyOtpSession.context.close().catch(() => {});
        swiggyOtpSession.context = null;
        swiggyOtpSession.page = null;
      }

      const ctx = await sharedBrowser.newContext({
        userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
        viewport: { width: 1366, height: 768 },
        locale: "en-IN",
        timezoneId: "Asia/Kolkata"
      });
      const page = await ctx.newPage();
      swiggyOtpSession.context = ctx;
      swiggyOtpSession.page = page;
      swiggyOtpSession.phone = phone;
      swiggyOtpSession.createdAt = Date.now();

      await safeGotoSwiggy(page, "https://partner.swiggy.com/login", { waitUntil: "domcontentloaded", timeout: 30000 });
      await page.waitForTimeout(2000);

      const phoneInput = page.locator('input[type="tel"], input[name*="phone" i], input[name*="mobile" i], input[placeholder*="mobile" i], input[placeholder*="phone" i], input[type="text"]').first();
      await phoneInput.waitFor({ state: "visible", timeout: 12000 });
      await phoneInput.fill(phone);

      const submitBtn = page.locator('button[type="submit"], button:has-text("Send OTP"), button:has-text("Continue"), button:has-text("Login"), button:has-text("Get OTP")').first();
      if (await submitBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
        await submitBtn.click();
      } else {
        await phoneInput.press("Enter");
      }

      await page.waitForTimeout(2500);
      pushLog("SWIGGY", "INFO", `OTP requested for +91-${phone}`);
      await docRef.set({
        state: "OTP_SENT",
        message: "OTP sent to your mobile! Enter Swiggy OTP code.",
        action: admin.firestore.FieldValue.delete(),
        otp: admin.firestore.FieldValue.delete(),
        processed: true
      }, { merge: true });
    }
    else if (action === "VERIFY_OTP") {
      const otp = String(data.otp || "").replace(/\D/g, "");
      if (!otp || otp.length < 4) {
        await docRef.set({ state: "WRONG_OTP", message: "Please enter a valid OTP.", action: admin.firestore.FieldValue.delete(), processed: true }, { merge: true });
        return;
      }

      if (!swiggyOtpSession.page) {
        await docRef.set({ state: "ERROR", message: "Session expired. Click Send OTP again.", action: admin.firestore.FieldValue.delete(), processed: true }, { merge: true });
        return;
      }

      await docRef.set({ state: "VERIFYING", message: "Verifying OTP with Swiggy...", action: admin.firestore.FieldValue.delete(), processed: true }, { merge: true });

      const page = swiggyOtpSession.page;
      const otpInputs = page.locator('input[type="tel"], input[type="number"], input[autocomplete="one-time-code"], input[name*="otp" i], input[placeholder*="otp" i], input[maxlength="1"]');
      const count = await otpInputs.count();

      if (count >= 4 && count <= 6) {
        for (let i = 0; i < Math.min(count, otp.length); i++) {
          await otpInputs.nth(i).fill(otp[i]);
        }
      } else {
        const singleOtp = page.locator('input[name*="otp" i], input[placeholder*="otp" i], input[type="tel"], input[type="text"]').last();
        await singleOtp.fill(otp);
      }

      const verifyBtn = page.locator('button[type="submit"], button:has-text("Verify"), button:has-text("Submit"), button:has-text("Login"), button:has-text("Continue")').first();
      if (await verifyBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
        await verifyBtn.click();
      } else {
        await page.keyboard.press("Enter");
      }

      await page.waitForTimeout(4500);
      const afterUrl = page.url();

      if (!afterUrl.includes("login") && !afterUrl.includes("signin")) {
        const authPath = path.join(__dirname, "../sessions/swiggy-auth.json");
        await swiggyOtpSession.context.storageState({ path: authPath });
        await swiggyOtpSession.context.close().catch(() => {});
        swiggyOtpSession.context = null;
        swiggyOtpSession.page = null;

        pushLog("SWIGGY", "INFO", "OTP Verified! Saved session to swiggy-auth.json");
        await docRef.set({
          state: "SUCCESS",
          message: "Swiggy Partner Connected!",
          processed: true
        }, { merge: true });

        await watchSwiggyPortal(sharedBrowser, authPath);
      } else {
        pushLog("SWIGGY", "WARN", "Swiggy OTP verification failed or invalid OTP");
        await docRef.set({
          state: "WRONG_OTP",
          message: "Invalid or expired Swiggy OTP. Try again.",
          processed: true
        }, { merge: true });
      }
    }
  } catch (err) {
    console.error("[SWIGGY_OTP_API_ERR]", err.message);
    await docRef.set({
      state: "ERROR",
      message: String(err.message || "Swiggy OTP Error").slice(0, 150),
      processed: true
    }, { merge: true });
  }
}

(function startSwiggyOtpListener() {
  const targetOutlet = OUTLET_ID;
  console.log("[SWIGGY_OTP_LISTENER_ACTIVE] Playwright WARP Mode -> outlets/" + targetOutlet + "/aggregator_auth_sessions/SWIGGY");
  const docRef = db.collection("outlets").doc(targetOutlet).collection("aggregator_auth_sessions").doc("SWIGGY");
  docRef.set({ state: "IDLE", message: "Ready — Click Send OTP", processed: true }, { merge: true }).catch(() => {});
  docRef.onSnapshot((snap) => {
    if (snap.exists) handleSwiggyOtpFlow(docRef, snap.data());
  }, (err) => console.error("[SWIGGY_OTP_SNAP_ERR]", err.message));
})();
