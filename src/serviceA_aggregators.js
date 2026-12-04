const { chromium } = require("playwright");
const fs = require("fs");
const { db, admin, OUTLET_ID } = require("./firebase");

const seenOrderIds = new Set();

async function startAggregatorBridge() {
  const hasSwiggy = fs.existsSync("./sessions/swiggy-auth.json");
  const hasZomato = fs.existsSync("./sessions/zomato-auth.json");

  if (!hasSwiggy && !hasZomato) {
    console.log("⏸️ Service A: Waiting for swiggy-auth.json or zomato-auth.json in ./sessions/...");
    setInterval(() => {}, 60000);
    return;
  }

  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"]
  });

  const swiggyPage = hasSwiggy ? await (await browser.newContext({ storageState: "./sessions/swiggy-auth.json" })).newPage() : null;
  const zomatoPage = hasZomato ? await (await browser.newContext({ storageState: "./sessions/zomato-auth.json" })).newPage() : null;

  console.log("🚀 Service A: Swiggy & Zomato Headless Cloud Auto-Bridge Running!");

  setInterval(async () => {
    if (swiggyPage) await scanPortal(swiggyPage, "SWIGGY", "https://partner.swiggy.com/orders");
    if (zomatoPage) await scanPortal(zomatoPage, "ZOMATO", "https://www.zomato.com/partners/onlineordering/orders");
  }, 8000);

  db.collection("outlets").doc(OUTLET_ID).collection("orders")
    .where("autoCaptured", "==", true)
    .onSnapshot(snapshot => {
      snapshot.docChanges().forEach(async change => {
        if (change.type !== "modified") return;
        const order = change.doc.data();
        const targetPage = order.aggregatorSource === "SWIGGY" ? swiggyPage : zomatoPage;
        if (!targetPage) return;

        try {
          if (order.status === "accepted" && !order.portalAccepted) {
            const btn = targetPage.locator('button:has-text("Accept"), button:has-text("Confirm")').first();
            if (await btn.isVisible()) {
              await btn.click();
              await change.doc.ref.update({ portalAccepted: true });
            }
          } else if (order.status === "ready" && !order.portalReady) {
            const btn = targetPage.locator('button:has-text("Food Ready"), button:has-text("Ready")').first();
            if (await btn.isVisible()) {
              await btn.click();
              await change.doc.ref.update({ portalReady: true });
            }
          }
        } catch (err) {
          console.error("⚠️ Two-Way Action Error:", err.message);
        }
      });
    });
}

async function scanPortal(page, source, url) {
  try {
    if (!page.url().includes(source.toLowerCase())) {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20000 });
    }
    const detected = await page.evaluate(() => {
      const results = [];
      document.querySelectorAll('[data-testid*="order"], .order-card, [class*="OrderCard"]').forEach(card => {
        const text = card.innerText || "";
        if (/accept|new order|confirm/i.test(text)) {
          const idMatch = text.match(/#?(\d{6,12})/);
          const amtMatch = text.match(/₹\s*([\d,.]+)/);
          if (idMatch) {
            results.push({
              orderId: idMatch[1],
              amount: amtMatch ? parseFloat(amtMatch[1].replace(/,/g, "")) : 0,
              rawText: text.slice(0, 400)
            });
          }
        }
      });
      return results;
    });

    for (const ord of detected) {
      const key = `${source}_${ord.orderId}`;
      if (seenOrderIds.has(key)) continue;
      seenOrderIds.add(key);

      await db.collection("outlets").doc(OUTLET_ID).collection("orders").add({
        orderNumber: `${source[0]}-${ord.orderId.slice(-4)}`,
        aggregatorOrderId: ord.orderId,
        aggregatorSource: source,
        orderChannel: "aggregator",
        isAggregatorPunch: true,
        autoCaptured: true,
        status: "new",
        totalAmount: ord.amount,
        rawNotes: ord.rawText,
        items: [{ name: `${source} Partner Order #${ord.orderId}`, quantity: 1, price: ord.amount }],
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });
    }
  } catch (e) {}
}

startAggregatorBridge();
