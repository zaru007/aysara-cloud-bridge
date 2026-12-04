const { Client, LocalAuth } = require("whatsapp-web.js");
const qrcode = require("qrcode-terminal");
const { db, admin, OUTLET_ID } = require("./firebase");

const userCartDrafts = new Map();
const greetedUsers = new Set();
let waStatus = "INITIALIZING";
let latestQrString = null;

async function syncWaHealth(extra = {}) {
  try {
    await db.collection("outlets").doc(OUTLET_ID).collection("settings").doc("cloud_bridge_health").set({
      "services.whatsappBot": waStatus,
      whatsappQr: latestQrString,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      ...extra
    }, { merge: true });
  } catch (_) {}
}

async function getOutletContext() {
  const outletDoc = await db.collection("outlets").doc(OUTLET_ID).get();
  const outlet = outletDoc.exists ? outletDoc.data() : {};
  const kbDoc = await db.collection("outlets").doc(OUTLET_ID).collection("settings").doc("whatsapp_knowledge_base").get();
  const kb = kbDoc.exists ? kbDoc.data() : {};
  const menuSnap = await db.collection("outlets").doc(OUTLET_ID).collection("menuItems").get();
  const menu = menuSnap.docs
    .map(d => ({ id: d.id, ...d.data() }))
    .filter(m => m.inStock !== false && m.available !== false);

  return {
    hotelName: outlet.name || "Fathima Hotel",
    address: kb.address || outlet.address || "Main Road, Tamil Nadu",
    timings: kb.timings || "11:30 AM – 11:00 PM (All Days)",
    deliveryInfo: kb.deliveryInfo || "Home delivery available within 5 km radius.",
    specialNote: kb.specialNote || "Fresh Halal Biryani, Parotta & South Indian Specials.",
    razorpayKeyId: outlet.razorpayKeyId || kb.razorpayKeyId || "",
    razorpayPaymentPage: kb.razorpayPaymentPage || outlet.razorpayPaymentPage || "",
    menu
  };
}

function buildSmartKnowledgeReply(text, ctx) {
  const q = text.toLowerCase().trim();

  if (/(time|timing|open|close|நேரம்|எத்தனை மணி|திறந்து|மூடும்)/i.test(q)) {
    return `🕒 *${ctx.hotelName} - கடை நேரம்:*\n${ctx.timings}\n\nமெனு பார்க்க *"Menu"* என அனுப்பவும்.`;
  }
  if (/(location|address|where|எங்க|முகவரி|லொகேஷன்|அட்ரஸ்)/i.test(q)) {
    return `📍 *${ctx.hotelName} முகவரி:*\n${ctx.address}\n\nடெலிவரி விவரங்களுக்கு *"Delivery"* என அனுப்பவும்.`;
  }
  if (/(delivery|home delivery|டெலிவரி|வீட்டிற்கு)/i.test(q)) {
    return `🛵 *டெலிவரி விவரம்:*\n${ctx.deliveryInfo}\n\nஆர்டர் செய்ய *"Menu"* என அனுப்பவும்.`;
  }
  if (/(halal|ஹலால்|veg|non.?veg|சிக்கன்|மட்டன்|பிரியாணி|பரோட்டா|biryani|parotta)/i.test(q)) {
    const matches = ctx.menu.filter(m =>
      q.split(/\s+/).some(word => word.length >= 3 && (
        (m.name || "").toLowerCase().includes(word) ||
        (m.tamilName || "").toLowerCase().includes(word) ||
        (m.category || "").toLowerCase().includes(word)
      ))
    );
    if (matches.length > 0) {
      const list = matches.slice(0, 8).map(m => `• *${m.name}* ${m.tamilName ? `(${m.tamilName})` : ""} — ₹${m.price}`).join("\n");
      return `🍽️ *தற்போது கையிருப்பில் உள்ளவை:*\n${list}\n\nமுழு மெனுவிற்கு *"Menu"* என அனுப்பவும்.`;
    }
    return `✨ *${ctx.hotelName}:*\n${ctx.specialNote}\n\nமுழு மெனுவிற்கு *"Menu"* என அனுப்பவும்.`;
  }
  return null;
}

function formatLiveMenuMessage(ctx) {
  if (!ctx.menu.length) {
    return `🍽️ *${ctx.hotelName}*\nதற்போது ஆன்லைன் மெனு அப்டேட் செய்யப்படுகிறது. சிறிது நேரத்தில் *"Menu"* என அனுப்பவும்.`;
  }
  const lines = ctx.menu.slice(0, 35).map((item, idx) =>
    `*${idx + 1}.* ${item.name}${item.tamilName ? ` (${item.tamilName})` : ""} — *₹${item.price}*`
  );
  return (
    `🍽️ *${ctx.hotelName} — இன்றைய நேரடி மெனு (Live Menu)*\n\n` +
    `${lines.join("\n")}\n\n` +
    `🛒 *ஆர்டர் செய்யும் முறை:*\n` +
    `உதாரணம்: *1x2, 3x1* (எண் x அளவு) என அனுப்பவும்.\n` +
    `ℹ️ கடை நேரம், முகவரி, டெலிவரி குறித்து எது வேண்டுமானாலும் கேட்கலாம்!`
  );
}

const client = new Client({
  authStrategy: new LocalAuth({ dataPath: "./sessions/whatsapp-session" }),
  puppeteer: {
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"]
  }
});

client.on("qr", async (qr) => {
  waStatus = "NEEDS_QR";
  latestQrString = qr;
  console.log("\n📱 SCAN THIS WHATSAPP QR CODE WITH YOUR PHONE:\n");
  qrcode.generate(qr, { small: true });
  await syncWaHealth();
});

client.on("ready", async () => {
  waStatus = "ACTIVE";
  latestQrString = null;
  console.log("✅ WhatsApp Smart Knowledge & Ordering Bot is ACTIVE!");
  await syncWaHealth();
});

client.on("disconnected", async (reason) => {
  waStatus = "NEEDS_QR";
  console.log("⚠️ WhatsApp disconnected:", reason);
  await syncWaHealth();
});

client.on("message", async (msg) => {
  try {
    if (!msg.from || msg.from.endsWith("@g.us") || msg.from === "status@broadcast") return;
    const text = (msg.body || "").trim();
    if (!text) return;

    const ctx = await getOutletContext();

    // 1. Check Order Pattern e.g. "1x2, 3x1" or "1*2"
    const orderMatches = [...text.matchAll(/(\d+)\s*[xX*]\s*(\d+)/g)];
    if (orderMatches.length > 0 && ctx.menu.length > 0) {
      const selectedItems = [];
      let total = 0;
      for (const m of orderMatches) {
        const idx = Number(m[1]) - 1;
        const qty = Number(m[2]);
        if (ctx.menu[idx] && qty > 0) {
          const item = ctx.menu[idx];
          selectedItems.push({
            id: item.id,
            name: item.name,
            tamilName: item.tamilName || item.name,
            quantity: qty,
            price: Number(item.price || 0)
          });
          total += Number(item.price || 0) * qty;
        }
      }

      if (selectedItems.length > 0) {
        const phone = msg.from.replace("@c.us", "");
        const orderNum = `WA-${String(Math.floor(1000 + Math.random() * 9000))}`;
        const orderRef = await db.collection("outlets").doc(OUTLET_ID).collection("orders").add({
          orderNumber: orderNum,
          source: "WHATSAPP",
          orderType: "ONLINE",
          customerPhone: phone,
          customerWhatsappId: msg.from,
          customerName: msg._data?.notifyName || `WA ${phone.slice(-4)}`,
          items: selectedItems,
          total,
          subtotal: total,
          status: "PENDING_RESTAURANT_CONFIRMATION",
          paymentStatus: "HOLD_AWAITING_CONFIRMATION",
          kotPrinted: false,
          createdAt: admin.firestore.FieldValue.serverTimestamp()
        });

        const summary = selectedItems.map(i => `• ${i.name} x ${i.quantity} = ₹${i.price * i.quantity}`).join("\n");
        await msg.reply(
          `⏳ *ஆர்டர் பெறப்பட்டது (#${orderNum})!*\n\n${summary}\n*மொத்தம்: ₹${total}*\n\n` +
          `🔔 *ரெஸ்டாரண்ட் கன்ஃபர்மேஷனுக்காகக் காத்திருக்கவும் (Waiting for Restaurant Confirmation)...*\n` +
          `ஹோட்டல் உங்கள் ஆர்டரை ஏற்றுக்கொண்டவுடன் *Razorpay Payment Link* அனுப்பப்படும். பேமெண்ட் உறுதி செய்யப்பட்ட பிறகே சமையல் தொடங்கும்.`
        );
        console.log(`📥 WhatsApp Order #${orderNum} awaiting restaurant confirmation (${orderRef.id})`);
        return;
      }
    }

    // 2. Menu trigger
    if (/^(hi|hello|hey|vanakkam|வணக்கம்|menu|மெனு|start|order)$/i.test(text)) {
      greetedUsers.add(msg.from);
      await msg.reply(formatLiveMenuMessage(ctx));
      return;
    }

    // 3. Smart Knowledge Base Q&A
    const kbAnswer = buildSmartKnowledgeReply(text, ctx);
    if (kbAnswer) {
      await msg.reply(kbAnswer);
      return;
    }

    // 4. Fallback helpful prompt
    await msg.reply(
      `🙏 *${ctx.hotelName}* வரவேற்கிறது!\n` +
      `• இன்றைய நேரடி மெனுவைப் பார்க்க *"Menu"* என அனுப்பவும்.\n` +
      `• ஆர்டர் செய்ய *"1x2, 3x1"* என அனுப்பவும்.\n` +
      `• கடை நேரம், முகவரி, டெலிவரி குறித்து எது வேண்டுமானாலும் கேட்கலாம்!`
    );
  } catch (err) {
    console.error("WhatsApp message handler error:", err.message);
  }
});

// Listen for Restaurant Accept/Reject & Razorpay Payment Confirmation on WhatsApp & Online Orders
function watchOnlineAndWhatsappOrderLifecycle() {
  db.collection("outlets").doc(OUTLET_ID).collection("orders")
    .where("source", "in", ["WHATSAPP", "ONLINE_STORE"])
    .onSnapshot(async (snap) => {
      for (const change of snap.docChanges()) {
        if (change.type !== "modified") continue;
        const data = change.doc.data();
        const waId = data.customerWhatsappId || (data.customerPhone ? `${data.customerPhone.replace(/\D/g, "")}@c.us` : null);

        // Step 3: Restaurant Accepted -> Send Razorpay Payment Link & Hold Order
        if (data.status === "AWAITING_PAYMENT" && !data.paymentLinkSent && waId && waStatus === "ACTIVE") {
          const payUrl = data.razorpayPaymentLink || `https://rzp.io/i/${OUTLET_ID.slice(0, 6)}_${data.orderNumber}`;
          await client.sendMessage(
            waId,
            `✅ *உங்கள் ஆர்டர் (#${data.orderNumber}) ஹோட்டலால் ஏற்றுக்கொள்ளப்பட்டது!*\n\n` +
            `💳 சமையலைத் தொடங்க கீழே உள்ள *Razorpay Payment Link* மூலம் *₹${data.total}* செலுத்தவும்:\n${payUrl}\n\n` +
            `⏸️ _பேமெண்ட் உறுதி செய்யப்பட்டவுடன் (Payment Acknowledged) உங்கள் ஆர்டர் தானாகவே சமையலறைக்கு அனுப்பப்படும்._`
          );
          await change.doc.ref.update({ paymentLinkSent: true });
        }

        // Step 3b: Restaurant Rejected
        if (data.status === "REJECTED" && !data.rejectionNotified && waId && waStatus === "ACTIVE") {
          await client.sendMessage(
            waId,
            `❌ மன்னிக்கவும்! உங்கள் ஆர்டர் (#${data.orderNumber}) தற்போது கையிருப்பு இல்லாததால் ஏற்றுக்கொள்ள முடியவில்லை. வேறு உணவுகளுக்கு *"Menu"* என அனுப்பவும்.`
          );
          await change.doc.ref.update({ rejectionNotified: true });
        }

        // Step 4: Razorpay Payment Acknowledged -> Release Hold & Print Mode-2 Tamil KOT Automatically
        if (data.paymentStatus === "PAID" && data.status === "CONFIRMED" && !data.kotPrinted) {
          await db.collection("outlets").doc(OUTLET_ID).collection("print_queue").add({
            type: "KOT",
            printMode: "MODE_2_IMAGE_RASTER",
            orderId: change.doc.id,
            orderNumber: data.orderNumber,
            source: data.source,
            items: data.items || [],
            omitPricing: true,
            status: "QUEUED",
            createdAt: admin.firestore.FieldValue.serverTimestamp()
          });
          await change.doc.ref.update({ kotPrinted: true });

          if (waId && waStatus === "ACTIVE") {
            await client.sendMessage(
              waId,
              `🎉 *Razorpay பேமெண்ட் (₹${data.total}) உறுதி செய்யப்பட்டது!*\nஉங்கள் ஆர்டர் (#${data.orderNumber}) சமையலறைக்கு அனுப்பப்பட்டுவிட்டது. விரைவில் தயாராகிவிடும்!`
            );
          }
        }
      }
    }, err => console.error("Lifecycle watcher error:", err.message));
}

client.initialize();
watchOnlineAndWhatsappOrderLifecycle();
