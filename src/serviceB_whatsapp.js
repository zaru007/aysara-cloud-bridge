const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, jidNormalizedUser } = require("@whiskeysockets/baileys");
const pino = require("pino");
const qrcode = require("qrcode-terminal");
const fs = require("fs");
const path = require("path");
const { db, admin, OUTLET_ID } = require("./firebase");

let sock = null;
let waStatus = "INITIALIZING";
let latestQrString = null;

const WA_BUSINESS_PHONE = "919025047472";
const WA_CHAT_BASE = ["https://", "wa.me/", WA_BUSINESS_PHONE].join("");
const STOREFRONT_URL = ["https://", "fathimahotel", ".web.app"].join("");

const primarySessionDir = path.join(__dirname, "../sessions/whatsapp-auth");
const legacySessionDir = path.join(__dirname, "../baileys_auth_info");
const authDir = fs.existsSync(primarySessionDir)
  ? primarySessionDir
  : (fs.existsSync(legacySessionDir) ? legacySessionDir : primarySessionDir);

let cachedCtx = null;
let cachedCtxAt = 0;
const CTX_CACHE_TTL_MS = 60000;

const processedMsgIds = new Set();
const lastReplyAtByUser = new Map();
const MIN_USER_COOLDOWN_MS = 1200;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function getHumanJitterMs(min = 500, max = 1100) {
  return Math.floor(min + Math.random() * (max - min));
}

async function logWaDiagnostic(level, message) {
  const time = new Date().toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata" });
  console.log(`[${time}] [WHATSAPP] [${level}] ${message}`);
  try {
    await db.collection("outlets").doc(OUTLET_ID).collection("settings").doc("cloud_bridge_health").set({
      "services.whatsappBot": waStatus,
      lastWhatsappActivity: `[${time}] ${message}`,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
  } catch (_) {}
}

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

async function getOutletContext(forceRefresh = false) {
  if (!forceRefresh && cachedCtx && Date.now() - cachedCtxAt < CTX_CACHE_TTL_MS) {
    return cachedCtx;
  }
  const [outletDoc, kbDoc, menuSnap] = await Promise.all([
    db.collection("outlets").doc(OUTLET_ID).get(),
    db.collection("outlets").doc(OUTLET_ID).collection("settings").doc("whatsapp_knowledge_base").get(),
    db.collection("outlets").doc(OUTLET_ID).collection("menuItems").get()
  ]);
  const outlet = outletDoc.exists ? outletDoc.data() : {};
  const kb = kbDoc.exists ? kbDoc.data() : {};
  const menu = menuSnap.docs
    .map(d => ({ id: d.id, ...d.data() }))
    .filter(m => m.inStock !== false && m.available !== false);

  cachedCtx = {
    hotelName: outlet.name || "Fathima Hotel",
    address: kb.address || outlet.address || "Main Road, Tamil Nadu",
    timings: kb.timings || "11:30 AM – 11:00 PM (All Days)",
    deliveryInfo: kb.deliveryInfo || "Home delivery available within 5 km radius.",
    specialNote: kb.specialNote || "Fresh Halal Biryani, Parotta & South Indian Specials.",
    menu
  };
  cachedCtxAt = Date.now();
  return cachedCtx;
}

function formatWelcomeInvitation(ctx) {
  return (
    `🙏 *வணக்கம் ${ctx.hotelName}!*\n` +
    `_சுவையான & தரமான உணவுகளுக்கு அன்புடன் வரவேற்கிறோம்._\n\n` +
    `🍽️ *இன்றைய நேரடி மெனுவைப் பார்க்க (Click Here for Menu):*\n` +
    `👉 ${WA_CHAT_BASE}?text=Menu\n\n` +
    `🛒 *உடனடியாக ஆன்லைனில் ஆர்டர் செய்ய:*\n` +
    `🌐 ${STOREFRONT_URL}\n\n` +
    `🕒 *நேரம்:* ${WA_CHAT_BASE}?text=Time\n` +
    `📍 *முகவரி:* ${WA_CHAT_BASE}?text=Address`
  );
}

function buildSmartKnowledgeReply(text, ctx) {
  const q = text.toLowerCase().trim();

  if (/(time|timing|open|close|நேரம்|எத்தனை மணி|திறந்து|மூடும்)/i.test(q)) {
    return (
      `🕒 *${ctx.hotelName} - கடை நேரம்:*\n${ctx.timings}\n\n` +
      `🍽️ மெனுவைப் பார்க்க கிளிக் செய்யவும்:\n👉 ${WA_CHAT_BASE}?text=Menu`
    );
  }
  if (/(location|address|where|எங்க|முகவரி|லொகேஷன்|அட்ரஸ்)/i.test(q)) {
    return (
      `📍 *${ctx.hotelName} முகவரி:*\n${ctx.address}\n\n` +
      `🍽️ மெனுவைப் பார்க்க கிளிக் செய்யவும்:\n👉 ${WA_CHAT_BASE}?text=Menu`
    );
  }
  if (/(delivery|home delivery|டெலிவரி|வீட்டிற்கு)/i.test(q)) {
    return (
      `🛵 *டெலிவரி விவரம்:*\n${ctx.deliveryInfo}\n\n` +
      `🍽️ மெனுவைப் பார்க்க கிளிக் செய்யவும்:\n👉 ${WA_CHAT_BASE}?text=Menu`
    );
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
      const list = matches.slice(0, 8).map(m => {
        const idx = ctx.menu.findIndex(x => x.id === m.id) + 1;
        return `*${idx}.* ${m.name}${m.tamilName ? ` (${m.tamilName})` : ""} — *₹${m.price}*`;
      }).join("\n");
      return (
        `🍽️ *தற்போது கையிருப்பில் உள்ளவை:*\n${list}\n\n` +
        `🛒 *ஆர்டர் செய்ய:* \`எண்xஅளவு\` (உதா: *1x2*) என அனுப்பவும் அல்லது முழு மெனுவிற்கு:\n👉 ${WA_CHAT_BASE}?text=Menu`
      );
    }
    return (
      `✨ *${ctx.hotelName}:*\n${ctx.specialNote}\n\n` +
      `🍽️ மெனுவைப் பார்க்க:\n👉 ${WA_CHAT_BASE}?text=Menu`
    );
  }
  return null;
}

function formatLiveMenuMessage(ctx) {
  if (!ctx.menu.length) {
    return (
      `🍽️ *${ctx.hotelName}*\n` +
      `தற்போது ஆன்லைன் மெனு அப்டேட் செய்யப்படுகிறது.\n🌐 நேரடியாக ஆர்டர் செய்ய: ${STOREFRONT_URL}`
    );
  }

  const grouped = new Map();
  ctx.menu.slice(0, 40).forEach((item, idx) => {
    const cat = (item.category || "Specials").trim();
    if (!grouped.has(cat)) grouped.set(cat, []);
    grouped.get(cat).push({ idx: idx + 1, item });
  });

  const sections = [];
  for (const [cat, entries] of grouped.entries()) {
    const rows = entries.map(
      ({ idx, item }) =>
        `*${idx}.* ${item.name}${item.tamilName ? ` (${item.tamilName})` : ""} — *₹${item.price}*`
    );
    sections.push(`📌 *${cat}*\n${rows.join("\n")}`);
  }

  return (
    `🍽️ *${ctx.hotelName} — இன்றைய நேரடி மெனு*\n\n` +
    `${sections.join("\n\n")}\n\n` +
    `━━━━━━━━━━━━━━━━━━\n` +
    `🛒 *ஆர்டர் செய்யும் முறை (Step-by-Step):*\n` +
    `1️⃣ சாட்டிலேயே ஆர்டர் செய்ய: *1x2, 3x1* (உணவு எண் x அளவு) என அனுப்பவும்.\n` +
    `2️⃣ பட்டன் மூலம் எளிதாக ஆர்டர் செய்ய:\n🌐 ${STOREFRONT_URL}`
  );
}

async function resolveLidToPnJid(lidJid) {
  if (!lidJid || !lidJid.endsWith("@lid")) return null;
  try {
    if (sock?.signalRepository?.lidMapping?.getPNForLID) {
      const pn = await sock.signalRepository.lidMapping.getPNForLID(lidJid);
      if (pn) return pn.includes("@") ? jidNormalizedUser(pn) : `${pn.split(":")[0]}@s.whatsapp.net`;
    }
  } catch (_) {}
  try {
    const lidNum = lidJid.split("@")[0].split(":")[0];
    const reverseFile = path.join(authDir, `lid-mapping-${lidNum}_reverse.json`);
    if (fs.existsSync(reverseFile)) {
      const mapped = JSON.parse(fs.readFileSync(reverseFile, "utf8"));
      if (mapped) return String(mapped).includes("@") ? jidNormalizedUser(String(mapped)) : `${String(mapped)}@s.whatsapp.net`;
    }
  } catch (_) {}
  return null;
}

async function sendHumanReply(jid, text, fallbackJid = null, rawMsg = null) {
  if (!sock) return false;

  const targets = [];
  if (jid) targets.push(jidNormalizedUser(jid));
  if (fallbackJid) {
    const normFallback = jidNormalizedUser(fallbackJid);
    if (!targets.includes(normFallback)) targets.push(normFallback);
  }

  for (const t of [...targets]) {
    if (t.endsWith("@lid")) {
      const pnJid = await resolveLidToPnJid(t);
      if (pnJid && !targets.includes(pnJid)) {
        targets.unshift(pnJid);
      }
    }
  }

  for (const target of targets) {
    try {
      if (rawMsg?.key && !rawMsg.key.fromMe) {
        await sock.readMessages([rawMsg.key]).catch(() => {});
      }
      await sock.sendPresenceUpdate("composing", target).catch(() => {});
      await sleep(getHumanJitterMs(500, 1000));
      await sock.sendPresenceUpdate("paused", target).catch(() => {});

      const sendOpts = { linkPreview: false };
      const sentObj = await sock.sendMessage(target, { text, ...sendOpts });
      if (sentObj?.key?.id) {
        processedMsgIds.add(sentObj.key.id);
      }
      await logWaDiagnostic("SUCCESS", `Sent reply to ${target} (id: ${sentObj?.key?.id || "ok"})`);
      return true;
    } catch (e) {
      await logWaDiagnostic("WARN", `Send failed to ${target}: ${e.message}`);
    }
  }
  return false;
}

const processingOrderDocs = new Set();

async function processOrderLifecycleDoc(docSnap) {
  const docId = docSnap.id;
  if (processingOrderDocs.has(docId)) return;
  processingOrderDocs.add(docId);

  try {
    const data = docSnap.data();
    const jid = data.customerWhatsappId || (data.customerPhone ? `${data.customerPhone.replace(/\D/g, "")}@s.whatsapp.net` : null);

    if (data.status === "AWAITING_PAYMENT" && !data.paymentLinkSent && jid && waStatus === "ACTIVE") {
      const payUrl = data.razorpayPaymentLink || `https://rzp.io/i/${OUTLET_ID.slice(0, 6)}_${data.orderNumber}`;
      const sent = await sendHumanReply(
        jid,
        `✅ *உங்கள் ஆர்டர் (#${data.orderNumber}) ஹோட்டலால் ஏற்றுக்கொள்ளப்பட்டது!*\n\n` +
        `💳 சமையலைத் தொடங்க கீழே உள்ள *Razorpay Payment Link* மூலம் *₹${data.total}* செலுத்தவும்:\n${payUrl}\n\n` +
        `⏸️ _பேமெண்ட் உறுதி செய்யப்பட்டவுடன் (Payment Acknowledged) உங்கள் ஆர்டர் தானாகவே சமையலறைக்கு அனுப்பப்படும்._`
      );
      if (sent) {
        await docSnap.ref.update({ paymentLinkSent: true });
      }
    }

    if (data.status === "REJECTED" && !data.rejectionNotified && jid && waStatus === "ACTIVE") {
      const sent = await sendHumanReply(
        jid,
        `❌ மன்னிக்கவும்! உங்கள் ஆர்டர் (#${data.orderNumber}) தற்போது கையிருப்பு இல்லாததால் ஏற்றுக்கொள்ள முடியவில்லை.\n` +
        `🍽️ வேறு உணவுகளைப் பார்க்க:\n👉 ${WA_CHAT_BASE}?text=Menu`
      );
      if (sent) {
        await docSnap.ref.update({ rejectionNotified: true });
      }
    }

    if (data.paymentStatus === "PAID" && data.status === "CONFIRMED" && !data.kotPrinted) {
      await db.collection("outlets").doc(OUTLET_ID).collection("print_queue").add({
        type: "KOT",
        printMode: "MODE_2_IMAGE_RASTER",
        orderId: docSnap.id,
        orderNumber: data.orderNumber,
        source: data.source,
        items: data.items || [],
        omitPricing: true,
        status: "QUEUED",
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });
      await docSnap.ref.update({ kotPrinted: true });

      if (jid && waStatus === "ACTIVE") {
        await sendHumanReply(
          jid,
          `🎉 *Razorpay பேமெண்ட் (₹${data.total}) உறுதி செய்யப்பட்டது!*\nஉங்கள் ஆர்டர் (#${data.orderNumber}) சமையலறைக்கு அனுப்பப்பட்டுவிட்டது. விரைவில் தயாராகிவிடும்!`
        );
      }
    }
  } catch (e) {
    console.error("Order lifecycle doc error:", e.message);
  } finally {
    processingOrderDocs.delete(docId);
  }
}

async function flushPendingOrderLifecycles() {
  try {
    const ordersCol = db.collection("outlets").doc(OUTLET_ID).collection("orders");
    const [awaitingSnap, paidSnap] = await Promise.all([
      ordersCol.where("source", "in", ["WHATSAPP", "ONLINE_STORE"]).where("status", "==", "AWAITING_PAYMENT").get(),
      ordersCol.where("source", "in", ["WHATSAPP", "ONLINE_STORE"]).where("status", "==", "CONFIRMED").get()
    ]);
    for (const d of awaitingSnap.docs) {
      if (!d.data().paymentLinkSent) await processOrderLifecycleDoc(d);
    }
    for (const d of paidSnap.docs) {
      if (d.data().paymentStatus === "PAID" && !d.data().kotPrinted) await processOrderLifecycleDoc(d);
    }
  } catch (e) {
    console.error("Flush pending orders error:", e.message);
  }
}

async function startWhatsAppBot() {
  if (!fs.existsSync(authDir)) {
    fs.mkdirSync(authDir, { recursive: true });
  }
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
    browser: ["Ubuntu", "Chrome", "126.0.0"],
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      waStatus = "NEEDS_QR";
      latestQrString = qr;
      console.log("\n📱 SCAN THIS WHATSAPP QR CODE:\n");
      qrcode.generate(qr, { small: true });
      await syncWaHealth();
    }
    if (connection === "open") {
      waStatus = "ACTIVE";
      latestQrString = null;
      await logWaDiagnostic("INFO", "Service B WhatsApp Bot ACTIVE 24x7 (Anti-Ban + Self-Chat + @lid Ready)");
      await syncWaHealth();
      await getOutletContext(true).catch(() => {});
      await flushPendingOrderLifecycles();
    }
    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = code !== DisconnectReason.loggedOut;
      waStatus = shouldReconnect ? "RECONNECTING" : "NEEDS_QR";
      await syncWaHealth();
      if (shouldReconnect) setTimeout(startWhatsAppBot, 5000);
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    // Handle both 'notify' (external customers) and 'append' (owner's primary phone self-chat sync)
    if (type !== "notify" && type !== "append") return;

    const myNormalizedJid = sock?.user?.id ? jidNormalizedUser(sock.user.id) : `${WA_BUSINESS_PHONE}@s.whatsapp.net`;
    const myNormalizedLid = sock?.user?.lid ? jidNormalizedUser(sock.user.lid) : "";

    for (const msg of messages) {
      try {
        if (!msg.message) continue;

        const msgId = msg.key.id;
        if (msgId && processedMsgIds.has(msgId)) continue;
        if (msgId) {
          processedMsgIds.add(msgId);
          if (processedMsgIds.size > 800) {
            const first = processedMsgIds.values().next().value;
            processedMsgIds.delete(first);
          }
        }

        const jid = msg.key.remoteJid;
        if (!jid || jid.endsWith("@g.us") || jid === "status@broadcast") continue;

        const normJid = jidNormalizedUser(jid);
        const isSelfChat = normJid === myNormalizedJid || (myNormalizedLid && normJid === myNormalizedLid);

        // If type is 'append', only allow recent (< 45s old) self-chat test messages
        if (type === "append") {
          const tsSec = Number(msg.messageTimestamp || 0);
          const ageSec = tsSec ? Math.floor(Date.now() / 1000) - tsSec : 0;
          if (!isSelfChat || ageSec > 45) continue;
        }

        const altJid = msg.key.remoteJidAlt || msg.key.participant || null;
        const replyTarget = altJid && altJid.endsWith("@s.whatsapp.net") ? jidNormalizedUser(altJid) : normJid;

        const text = (
          msg.message.conversation ||
          msg.message.extendedTextMessage?.text ||
          msg.message.buttonsResponseMessage?.selectedDisplayText ||
          msg.message.listResponseMessage?.title ||
          ""
        ).trim();
        if (!text) continue;

        // Prevent self-reply loop on bot's own outgoing templates
        const isBotOwnReply =
          msg.key.fromMe &&
          (text.startsWith("🙏 *வணக்கம்") ||
            text.startsWith("🍽️ *") ||
            text.startsWith("🕒 *") ||
            text.startsWith("📍 *") ||
            text.startsWith("🛵 *") ||
            text.startsWith("✨ *") ||
            text.startsWith("⏳ *ஆர்டர்") ||
            text.startsWith("✅ *உங்கள் ஆர்டர்") ||
            text.startsWith("❌ மன்னிக்கவும்") ||
            text.startsWith("🎉 *Razorpay"));
        if (isBotOwnReply) continue;

        if (msg.key.fromMe && !isSelfChat) continue;
        if (msg.key.fromMe && !/^(hi+|hello+|hey+|vanakkam|வணக்கம்|start|menu|மெனு|order|show\s*menu|time|address|delivery|\d+\s*[xX*]\s*\d+)$/i.test(text)) {
          continue;
        }

        const now = Date.now();
        const lastAt = lastReplyAtByUser.get(normJid) || 0;
        if (now - lastAt < MIN_USER_COOLDOWN_MS) continue;
        lastReplyAtByUser.set(normJid, now);

        await logWaDiagnostic("INFO", `Incoming (${type}, fromMe=${Boolean(msg.key.fromMe)}) from ${normJid}: "${text}"`);
        const ctx = await getOutletContext();

        if (/^(hi+|hello+|hey+|vanakkam|வணக்கம்|start)$/i.test(text)) {
          await sendHumanReply(replyTarget, formatWelcomeInvitation(ctx), normJid, msg);
          continue;
        }

        if (/^(menu|மெனு|order|show\s*menu)$/i.test(text)) {
          await sendHumanReply(replyTarget, formatLiveMenuMessage(ctx), normJid, msg);
          continue;
        }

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
            const phone = replyTarget.split("@")[0];
            const orderNum = `WA-${String(Math.floor(1000 + Math.random() * 9000))}`;
            await db.collection("outlets").doc(OUTLET_ID).collection("orders").add({
              orderNumber: orderNum,
              source: "WHATSAPP",
              orderType: "ONLINE",
              customerPhone: phone,
              customerWhatsappId: replyTarget,
              customerName: msg.pushName || `WA ${phone.slice(-4)}`,
              items: selectedItems,
              total,
              subtotal: total,
              status: "PENDING_RESTAURANT_CONFIRMATION",
              paymentStatus: "HOLD_AWAITING_CONFIRMATION",
              kotPrinted: false,
              createdAt: admin.firestore.FieldValue.serverTimestamp()
            });

            const summary = selectedItems.map(i => `• ${i.name} x ${i.quantity} = ₹${i.price * i.quantity}`).join("\n");
            await sendHumanReply(
              replyTarget,
              `⏳ *ஆர்டர் பெறப்பட்டது (#${orderNum})!*\n\n${summary}\n*மொத்தம்: ₹${total}*\n\n` +
              `🔔 *ரெஸ்டாரண்ட் கன்ஃபர்மேஷனுக்காகக் காத்திருக்கவும் (Waiting for Restaurant Confirmation)...*\n` +
              `ஹோட்டல் உங்கள் ஆர்டரை ஏற்றுக்கொண்டவுடன் *Razorpay Payment Link* அனுப்பப்படும். பேமெண்ட் உறுதி செய்யப்பட்ட பிறகே சமையல் தொடங்கும்.`,
              normJid,
              msg
            );
            continue;
          }
        }

        const kbAnswer = buildSmartKnowledgeReply(text, ctx);
        if (kbAnswer) {
          await sendHumanReply(replyTarget, kbAnswer, normJid, msg);
          continue;
        }

        await sendHumanReply(replyTarget, formatWelcomeInvitation(ctx), normJid, msg);
      } catch (err) {
        console.error("Message handler error:", err.message);
      }
    }
  });
}

function watchOnlineAndWhatsappOrderLifecycle() {
  db.collection("outlets").doc(OUTLET_ID).collection("orders")
    .where("source", "in", ["WHATSAPP", "ONLINE_STORE"])
    .onSnapshot(async (snap) => {
      for (const change of snap.docChanges()) {
        if (change.type === "added" || change.type === "modified") {
          await processOrderLifecycleDoc(change.doc);
        }
      }
    }, err => console.error("Lifecycle watcher error:", err.message));
}

startWhatsAppBot();
watchOnlineAndWhatsappOrderLifecycle();
