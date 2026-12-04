const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require("@whiskeysockets/baileys");
const pino = require("pino");
const qrcode = require("qrcode-terminal");
const { db, admin, OUTLET_ID } = require("./firebase");

const userCartState = new Map();

async function startWhatsAppBot() {
  const { state, saveCreds } = await useMultiFileAuthState("./sessions/whatsapp-auth");
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
    browser: ["Aysara POS Cloud", "Chrome", "1.0.0"],
    markOnlineOnConnect: true
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      console.log("\n📱 SCAN THIS QR IN WHATSAPP BUSINESS -> LINKED DEVICES:\n");
      qrcode.generate(qr, { small: true });
    }
    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      console.log("⚠️ Connection closed:", code);
      if (code !== DisconnectReason.loggedOut) {
        setTimeout(startWhatsAppBot, 3000);
      }
    } else if (connection === "open") {
      console.log("✅ Service B: WhatsApp Order & Auto-Status Bot Connected 24x7!");
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    console.log("📩 Event:", type, "Count:", messages.length);
    for (const msg of messages) {
      try {
        if (!msg.message || msg.key.fromMe) continue;
        const from = msg.key.remoteJid;
        if (!from || from.endsWith("@g.us") || from === "status@broadcast") continue;

        const text = (
          msg.message.conversation ||
          msg.message.extendedTextMessage?.text ||
          msg.message.ephemeralMessage?.message?.extendedTextMessage?.text ||
          msg.message.ephemeralMessage?.message?.conversation ||
          ""
        ).trim();

        console.log(`💬 Incoming from ${from}: "${text}"`);
        if (!text) continue;

        // Blue Tick + Typing indicator
        await sock.readMessages([msg.key]);
        await sock.sendPresenceUpdate("composing", from);

        if (/^(hi|hii|hello|hey|menu|vanakkam|வணக்கம்|ஹாய்)/i.test(text)) {
          let menuSnap;
          try {
            menuSnap = await db.collection("outlets").doc(OUTLET_ID).collection("menuItems")
              .where("inStock", "==", true).limit(30).get();
          } catch (e) {
            menuSnap = await db.collection("outlets").doc(OUTLET_ID).collection("menuItems").limit(30).get();
          }

          const items = [];
          let menuText = `🙏 *வணக்கம்! Fathima Hotel-க்கு நல்வரவு*\n\n📋 *இன்றைய நேரடி மெனு:*\n`;
          let idx = 1;
          menuSnap.forEach(doc => {
            const d = doc.data();
            if (d.inStock === false) return;
            items.push({
              id: doc.id,
              name: d.name || "Item",
              tamilName: d.tamilName || d.name || "Item",
              price: Number(d.price || 0)
            });
            menuText += `${idx}. ${d.tamilName || d.name} - *₹${d.price}*\n`;
            idx++;
          });

          if (items.length === 0) {
            menuText += `_(தற்போது மெனு ஐட்டம்கள் ஏற்றப்படுகின்றன)_\n`;
          }

          menuText += `\n🛒 *ஆர்டர் செய்ய:* எண் x அளவு என அனுப்பவும்\n(உதாரணம்: *1x2, 3x1*)\n🌐 அல்லது ஆன்லைனில் ஆர்டர் செய்ய:\n${process.env.SHOP_URL || "https://fathimahotel.web.app/shop"}`;

          userCartState.set(from, { step: "SELECTING", items });
          await sock.sendMessage(from, { text: menuText });
          console.log("✅ Sent Menu to", from);
          continue;
        }

        const session = userCartState.get(from);
        if (session?.step === "SELECTING" && /\d+\s*[x*]\s*\d+/i.test(text)) {
          const pairs = text.match(/\d+\s*[x*]\s*\d+/gi) || [];
          const orderItems = [];
          let total = 0;

          for (const p of pairs) {
            const [numStr, qtyStr] = p.toLowerCase().split(/[x*]/);
            const item = session.items[parseInt(numStr.trim(), 10) - 1];
            const qty = parseInt(qtyStr.trim(), 10);
            if (item && qty > 0) {
              orderItems.push({
                id: item.id,
                name: item.name,
                tamilName: item.tamilName,
                price: item.price,
                quantity: qty
              });
              total += item.price * qty;
            }
          }

          if (orderItems.length > 0) {
            userCartState.set(from, { step: "ORDER_TYPE", orderItems, total });
            const summary = orderItems.map(i => `• ${i.tamilName} x${i.quantity} = ₹${i.price * i.quantity}`).join("\n");
            await sock.sendMessage(from, {
              text: `🧾 *உங்கள் ஆர்டர் விவரம்:*\n${summary}\n\n💰 *மொத்த தொகை: ₹${total}*\n\nஉறுதி செய்ய ரிப்ளை செய்யவும்:\n*1* - Self Pickup (நேரில் பெற்றுக்கொள்ள)\n*2* - Home Delivery (டெலிவரி)`
            });
            continue;
          }
        }

        if (session?.step === "ORDER_TYPE" && (text === "1" || text === "2")) {
          const orderType = text === "1" ? "pickup" : "delivery";
          const customerPhone = from.replace(/@.*/, "");
          const orderNumber = `WA-${Math.floor(1000 + Math.random() * 9000)}`;

          await db.collection("outlets").doc(OUTLET_ID).collection("orders").add({
            orderNumber,
            source: "WHATSAPP_BOT",
            orderChannel: "online",
            orderType,
            customerPhone,
            whatsappJid: from,
            items: session.orderItems,
            totalAmount: session.total,
            status: "new",
            paymentStatus: "PENDING",
            waPaymentLinkSent: false,
            waLastNotifiedStatus: "new",
            createdAt: admin.firestore.FieldValue.serverTimestamp()
          });

          userCartState.delete(from);
          await sock.sendMessage(from, {
            text: `✅ *ஆர்டர் பெறப்பட்டது! (${orderNumber})*\nகடை உரிமையாளர் ஏற்றுக்கொண்டதும் கட்டண லிங்க் (Payment Link) உடனே அனுப்பப்படும்.`
          });
        }
      } catch (err) {
        console.error("❌ Message handling error:", err.message);
      }
    }
  });

  db.collection("outlets").doc(OUTLET_ID).collection("orders")
    .where("source", "==", "WHATSAPP_BOT")
    .onSnapshot(snapshot => {
      snapshot.docChanges().forEach(async change => {
        if (change.type !== "modified") return;
        const order = change.doc.data();
        const docRef = change.doc.ref;
        const jid = order.whatsappJid;
        if (!jid) return;

        if (order.status === "accepted" && !order.waPaymentLinkSent) {
          const payUrl = `${process.env.SHOP_URL || "https://fathimahotel.web.app/shop"}?payOrder=${change.doc.id}`;
          await sock.sendMessage(jid, {
            text: `🎉 *உங்கள் ஆர்டர் #${order.orderNumber} ஏற்றுக்கொள்ளப்பட்டது!*\n\nகட்டணம் செலுத்த கீழே உள்ள லிங்கைத் தட்டவும் (₹${order.totalAmount}):\n👉 ${payUrl}\n\nபேமெண்ட் முடிந்தவுடன் சமையலறையில் உடனடியாகத் தயாராகும்!`
          });
          await docRef.update({ waPaymentLinkSent: true });
        }

        if (order.paymentStatus === "PAID" && !order.waKotTriggered) {
          await db.collection("outlets").doc(OUTLET_ID).collection("print_queue").add({
            type: "KOT",
            orderId: change.doc.id,
            orderNumber: order.orderNumber,
            source: "WHATSAPP_BOT",
            items: order.items,
            status: "QUEUED",
            createdAt: admin.firestore.FieldValue.serverTimestamp()
          });
          await sock.sendMessage(jid, {
            text: `💳 *கட்டணம் (₹${order.totalAmount}) பெறப்பட்டது!*\nஉங்கள் ஆர்டர் #${order.orderNumber} சமையலறைக்கு அனுப்பப்பட்டுவிட்டது 👨‍🍳`
          });
          await docRef.update({ waKotTriggered: true });
        }

        if (order.status !== order.waLastNotifiedStatus) {
          if (order.status === "ready") {
            const msgText = order.orderType === "pickup"
              ? `🍽️ *உங்கள் ஆர்டர் #${order.orderNumber} தயாராகிவிட்டது!* கவுண்டரில் பெற்றுக்கொள்ளலாம்.`
              : `📦 *உங்கள் ஆர்டர் #${order.orderNumber} பேக் செய்யப்பட்டு தயாராக உள்ளது!*`;
            await sock.sendMessage(jid, { text: msgText });
            await docRef.update({ waLastNotifiedStatus: "ready" });
          } else if (order.status === "out_for_delivery") {
            await sock.sendMessage(jid, {
              text: `🛵 *உங்கள் ஆர்டர் #${order.orderNumber} டெலிவரிக்குப் புறப்பட்டுவிட்டது!* விரைவில் உங்கள் இல்லம் தேடி வரும்.`
            });
            await docRef.update({ waLastNotifiedStatus: "out_for_delivery" });
          }
        }
      });
    }, err => console.error("⚠️ Snapshot watch error:", err.message));
}

startWhatsAppBot();