const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, jidNormalizedUser } = require("@whiskeysockets/baileys");
const pino = require("pino");
const qrcode = require("qrcode-terminal");
const fs = require("fs");
const path = require("path");
const { db, rtdb, admin, OUTLET_ID } = require("./firebase");
const CF_WORKER_BASE_URL = process.env.CF_WORKER_BASE_URL || ["https://", "aysara-pos-api.", "aysarapos", ".workers.dev"].join("");

let sock = null;
let waStatus = "INITIALIZING";
let latestQrString = null;

const WA_BUSINESS_PHONE = "919025047472";
const OWNER_PHONE = "919865226009";
const OWNER_JID = `${OWNER_PHONE}@s.whatsapp.net`;
const SECONDARY_OWNER_PHONE = "919944630104";
const SECONDARY_OWNER_JID = `${SECONDARY_OWNER_PHONE}@s.whatsapp.net`;
const STOREFRONT_SHOP_URL = ["https://", "fathimahotel", ".web.app", "/shop"].join("");
const kbFile = JSON.parse(fs.readFileSync(path.join(__dirname, "../knowledgeBase.json"), "utf8"));
const DEFAULT_REVIEW_URL = kbFile.mapUrl || "";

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
const MIN_USER_COOLDOWN_MS = 1000;

const REVIEW_DELAY_MS = 10 * 60 * 1000;
let lastNightlyReportDateStr = "";

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function getHumanJitterMs(min = 400, max = 800) {
  return Math.floor(min + Math.random() * (max - min));
}

async function syncWaHealth(extra = {}) {
  const nowMs = Date.now();
  try {
    await rtdb.ref(`outlets/${OUTLET_ID}/live/bridge_health`).update({
      whatsappBot: waStatus,
      whatsappBotStatus: waStatus,
      "services/whatsappBot": waStatus,
      lastSeenMs: nowMs,
      updatedAt: new Date(nowMs).toISOString(),
      ...extra
    });
  } catch (_) {}
  try {
    await db.collection("outlets").doc(OUTLET_ID).collection("settings").doc("cloud_bridge_health").set({
      whatsappBot: waStatus,
      whatsappBotStatus: waStatus,
      "services.whatsappBot": waStatus,
      whatsappQr: latestQrString,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      ...extra
    }, { merge: true });
  } catch (_) {}
}

async function logWaDiagnostic(level, message) {
  const time = new Date().toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata" });
  console.log(`[${time}] [WHATSAPP-B] [${level}] ${message}`);
  await syncWaHealth({ lastWhatsappActivity: `[${time}] ${message}` });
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
    .filter(m => m.inStock !== false && m.available !== false)
    .sort((a, b) => (a.category || "").localeCompare(b.category || "") || (a.name || "").localeCompare(b.name || ""));

  cachedCtx = {
    hotelName: outlet.name || "Fathima Hotel",
    address: kb.address || outlet.address || kbFile.address,
    timings: kb.timings || kbFile.timings,
    deliveryInfo: kb.deliveryInfo || kbFile.deliveryInfo,
    specialNote: kb.specialNote || "100% சுத்தமான ஹலால் (Halal) பிரியாணி, பரோட்டா & சவுத் இந்தியன் உணவுகள்.",
    googleReviewUrl: kb.googleReviewUrl || outlet.googleReviewUrl || DEFAULT_REVIEW_URL,
    menu
  };
  cachedCtxAt = Date.now();
  return cachedCtx;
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
      if (pnJid && !targets.includes(pnJid)) targets.unshift(pnJid);
    }
  }
  for (const target of targets) {
    try {
      if (rawMsg?.key && !rawMsg.key.fromMe) {
        await sock.readMessages([rawMsg.key]).catch(() => {});
      }
      await sock.sendPresenceUpdate("composing", target).catch(() => {});
      await sleep(getHumanJitterMs(350, 750));
      await sock.sendPresenceUpdate("paused", target).catch(() => {});

      const sentObj = await sock.sendMessage(target, { text, linkPreview: false });
      if (sentObj?.key?.id) processedMsgIds.add(sentObj.key.id);
      await logWaDiagnostic("SUCCESS", `Sent automated update to ${target}`);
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
    const ctx = await getOutletContext();

    // 1. Order Accepted -> Payment Link Alert
    if (data.status === "AWAITING_PAYMENT" && !data.paymentLinkSent && jid && waStatus === "ACTIVE") {
      const payUrl = data.razorpayPaymentLink || `${STOREFRONT_SHOP_URL}?payOrder=${docSnap.id}`;
      const sent = await sendHumanReply(
        jid,
        `✅ *உங்கள் ஆர்டர் (#${data.orderNumber}) ஹோட்டலால் ஏற்றுக்கொள்ளப்பட்டது!*\n\n` +
        `💳 சமையலைத் தொடங்க கீழே உள்ள லிங்க் மூலம் *₹${data.total}* செலுத்தவும்:\n` +
        `👉 ${payUrl}\n\n` +
        `⏸️ _பேமெண்ட் உறுதி செய்யப்பட்டவுடன் உங்கள் ஆர்டர் சமையலறைக்கு (KOT) அனுப்பப்படும்._`
      );
      if (sent) await docSnap.ref.update({ paymentLinkSent: true });
    }

    // 2. Order Rejected Alert
    if (data.status === "REJECTED" && !data.rejectionNotified && jid && waStatus === "ACTIVE") {
      const sent = await sendHumanReply(
        jid,
        `❌ மன்னிக்கவும்! உங்கள் ஆர்டர் (#${data.orderNumber}) தற்போது ஏற்றுக்கொள்ள முடியவில்லை.\n📞 விவரங்களுக்கு: *${OWNER_PHONE}*`
      );
      if (sent) await docSnap.ref.update({ rejectionNotified: true });
    }

    // 3. Payment Confirmed -> Kitchen KOT + Customer Kitchen Confirmation
    if ((data.paymentStatus === "PAID" || data.paymentMethod === "Cash on Delivery") && data.status === "CONFIRMED" && !data.kotPrinted) {
      await db.collection("outlets").doc(OUTLET_ID).collection("print_queue").add({
        type: "KOT",
        printMode: "MODE_2_IMAGE_RASTER",
        orderId: docSnap.id,
        orderNumber: data.orderNumber,
        source: data.source,
        notes: data.notes || "",
        items: data.items || [],
        omitPricing: true,
        status: "QUEUED",
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });
      await docSnap.ref.update({ kotPrinted: true });

      if (jid && waStatus === "ACTIVE") {
        await sendHumanReply(
          jid,
          `🍳 *உங்கள் ஆர்டர் (#${data.orderNumber}) சமையலறைக்கு அனுப்பப்பட்டுவிட்டது!*\n` +
          `சூடாகத் தயாராகிக் கொண்டிருக்கிறது. தயாரானதும் உடனே தகவல் அனுப்புகிறோம்!`
        );
      }
    }

    // 4. Food Ready Alert
    if ((data.status === "READY" || data.status === "ready") && !data.readyNotified && jid && waStatus === "ACTIVE") {
      const sent = await sendHumanReply(
        jid,
        `🍽️ *உங்கள் ஆர்டர் (#${data.orderNumber}) தயாராகிவிட்டது!*\n` +
        (data.orderType === "DELIVERY"
          ? `🛵 டெலிவரிக்குப் புறப்படத் தயாராக உள்ளது!`
          : `🥡 கவுண்டரில் பெற்றுக்கொள்ளலாம். நன்றி!`)
      );
      if (sent) await docSnap.ref.update({ readyNotified: true });
    }

    // 5. Out for Delivery Alert
    if ((data.status === "OUT_FOR_DELIVERY" || data.status === "out_for_delivery") && !data.outForDeliveryNotified && jid && waStatus === "ACTIVE") {
      const sent = await sendHumanReply(
        jid,
        `🛵 *உங்கள் ஆர்டர் (#${data.orderNumber}) டெலிவரிக்குப் புறப்பட்டுவிட்டது!*\nவிரைவில் உங்கள் முகவரியை வந்தடையும்.`
      );
      if (sent) await docSnap.ref.update({ outForDeliveryNotified: true });
    }

    // 6. Auto Google Review Request (10 mins after Delivered / Completed)
    if ((data.status === "DELIVERED" || data.status === "COMPLETED") && !data.reviewRequested && jid && waStatus === "ACTIVE") {
      await docSnap.ref.update({ reviewRequested: true });
      setTimeout(async () => {
        try {
          if (!ctx.googleReviewUrl) return;
          await sendHumanReply(
            jid,
            `🌟 *${ctx.hotelName}-ல் ஆர்டர் செய்தமைக்கு மிக்க நன்றி!*\n\n` +
            `உணவு சுவையாக இருந்ததா? உங்கள் அன்பான 5-Star Google Review எங்களுக்குப் பெரிய ஊக்கமாக இருக்கும்:\n` +
            `👉 ${ctx.googleReviewUrl}\n\n` +
            `🙏 மீண்டும் வருக!`
          );
        } catch (_) {}
      }, REVIEW_DELAY_MS);
    }
  } catch (e) {
    console.error("Order lifecycle doc error:", e.message);
  } finally {
    processingOrderDocs.delete(docId);
  }
}


const OWNER_EMAIL_REPORT_TO = process.env.OWNER_REPORT_EMAIL || "fathimahotelonline@gmail.com";

async function sendNightlyEmailReport(subject, textBody, jsonPayload) {
  const smtpHost = (process.env.SMTP_HOST || "").trim();
  const smtpUser = (process.env.SMTP_USER || "").trim();
  const smtpPass = (process.env.SMTP_PASS || "").trim();
  const smtpPort = Number(process.env.SMTP_PORT || 587);
  const smtpSecure = String(process.env.SMTP_SECURE || "false").toLowerCase() === "true";
  const fromAddress = (process.env.SMTP_FROM || smtpUser || "noreply@aysarapos.local").trim();

  if (!smtpHost || !smtpUser || !smtpPass) {
    console.log("ℹ️ [NIGHTLY_EOD_EMAIL] SMTP env not configured yet; saved EOD payload to RTDB.");
    return { sent: false, reason: "smtp_not_configured" };
  }

  try {
    const nodemailer = require("nodemailer");
    const transporter = nodemailer.createTransport({
      host: smtpHost,
      port: smtpPort,
      secure: smtpSecure,
      auth: { user: smtpUser, pass: smtpPass }
    });
    await transporter.sendMail({
      from: fromAddress,
      to: OWNER_EMAIL_REPORT_TO,
      subject,
      text: textBody,
      attachments: [
        {
          filename: `eod-report-${jsonPayload.dateKey || "daily"}.json`,
          content: JSON.stringify(jsonPayload, null, 2),
          contentType: "application/json"
        }
      ]
    });
    console.log("✅ [NIGHTLY_EOD_EMAIL] Sent EOD report to", OWNER_EMAIL_REPORT_TO);
    return { sent: true };
  } catch (err) {
    console.error("❌ [NIGHTLY_EOD_EMAIL] Failed:", err?.message || err);
    return { sent: false, reason: String(err?.message || err) };
  }
}

async function generateAndSendOwnerDailyReport(targetJid = OWNER_JID) {
  try {
    const ctx = await getOutletContext();
    const nowIst = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
    const yyyy = nowIst.getFullYear();
    const mm = String(nowIst.getMonth() + 1).padStart(2, "0");
    const dd = String(nowIst.getDate()).padStart(2, "0");
    const todayStr = `${yyyy}-${mm}-${dd}`;

    const cfRes = await fetch(`${CF_WORKER_BASE_URL}/api/orders?outletId=${encodeURIComponent(OUTLET_ID)}&dateKey=${encodeURIComponent(todayStr)}`);
    const cfJson = cfRes.ok ? await cfRes.json() : { orders: [] };
    const ordersList = Array.isArray(cfJson.orders) ? cfJson.orders : [];

    let totalSales = 0;
    let cashSales = 0;
    let qrOnlineSales = 0;
    let totalOrders = 0;
    const itemCounts = new Map();

    for (const o of ordersList) {
      if (["CANCELLED", "REJECTED", "VOID"].includes(String(o.status || "").toUpperCase())) continue;
      const amt = Number(o.total || 0);
      totalSales += amt;
      totalOrders += 1;
      const pm = String(o.paymentMethod || "").toLowerCase();
      if (pm.includes("cash")) cashSales += amt;
      else qrOnlineSales += amt;

      if (Array.isArray(o.items)) {
        for (const it of o.items) {
          const nm = it.name || "Item";
          itemCounts.set(nm, (itemCounts.get(nm) || 0) + Number(it.quantity || it.qty || 1));
        }
      }
    }

    const topItems = [...itemCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([name, qty], idx) => `${idx + 1}. ${name} — *${qty}*`)
      .join("\n");

    let voidedCount = 0;
    let voidedTotal = 0;
    const voidedSummaryLines = [];
    for (const o of ordersList) {
      const stUpper = String(o.status || "").toUpperCase();
      if (["CANCELLED", "REJECTED", "VOID", "VOIDED"].includes(stUpper)) {
        voidedCount += 1;
        const vAmt = Number(o.total || 0);
        voidedTotal += vAmt;
        const rsn = o.voidReason || o.rejectionReason || "Customer Cancelled";
        voidedSummaryLines.push(`• #${o.orderNumber || o.id} (₹${vAmt}) — ${rsn}`);
      }
    }

    const downloadUrl = STOREFRONT_SHOP_URL.replace(/\/shop$/, "/pos?tab=reports");
    const reportText =
      `📊 *${ctx.hotelName} — இன்றைய விற்பனை & ஆடிட் ரிப்போர்ட் (${todayStr})*\n\n` +
      `💰 *மொத்த விற்பனை:* ₹${totalSales.toLocaleString("en-IN")}\n` +
      `🧾 *மொத்த ஆர்டர்கள்:* ${totalOrders}\n` +
      `💵 *Cash:* ₹${cashSales.toLocaleString("en-IN")}\n` +
      `📱 *QR / Online:* ₹${qrOnlineSales.toLocaleString("en-IN")}\n` +
      `🚫 *Voided / Cancelled:* ${voidedCount} (₹${voidedTotal.toLocaleString("en-IN")})\n` +
      (voidedSummaryLines.length > 0 ? voidedSummaryLines.slice(0, 5).join("\n") + "\n" : "") +
      `\n` +
      (topItems ? `🔥 *அதிகம் விற்பனையானவை (Top 5):*\n${topItems}\n\n` : "") +
      `📥 *Download / View Full Report:* ${downloadUrl}\n` +
      `✅ _Aysara POS Daily Summary_`;

    const eodPayload = {
      outletId: OUTLET_ID,
      hotelName: ctx.hotelName,
      dateKey: todayStr,
      generatedAtIst: nowIst.toISOString(),
      totalSales: Number(totalSales.toFixed(2)),
      totalOrders,
      cashSales: Number(cashSales.toFixed(2)),
      qrOnlineSales: Number(qrOnlineSales.toFixed(2)),
      voidedCount,
      voidedTotal: Number(voidedTotal.toFixed(2)),
      voidedBills: voidedSummaryLines,
      topItems: [...itemCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10),
      downloadUrl
    };

    try {
      await rtdb.ref(`outlets/${OUTLET_ID}/live/eod_reports/${todayStr}`).set(eodPayload);
    } catch (_) {}

    await sendHumanReply(targetJid, reportText);
    await sendNightlyEmailReport(
      `${ctx.hotelName} Daily Sales & Audit Report (${todayStr}) — ₹${totalSales.toLocaleString("en-IN")}`,
      reportText.replace(/\*/g, ""),
      eodPayload
    );
    return true;
  } catch (e) {
    console.error("Daily report generation error:", e.message);
    return false;
  }
}

// Nightly 11:15 PM IST Automatic Owner Sales Summary Scheduler
setInterval(async () => {
  if (waStatus !== "ACTIVE") return;
  const nowIst = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  const dateKey = nowIst.toISOString().slice(0, 10);
  if (nowIst.getHours() === 23 && nowIst.getMinutes() === 45 && lastNightlyReportDateStr !== dateKey) {
    lastNightlyReportDateStr = dateKey;
    await generateAndSendOwnerDailyReport(OWNER_JID);
    await generateAndSendOwnerDailyReport(SECONDARY_OWNER_JID);
  }
}, 30000);

async function startWhatsAppBot() {
  if (!fs.existsSync(authDir)) fs.mkdirSync(authDir, { recursive: true });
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
      await logWaDiagnostic("INFO", "Service B WhatsApp Lifecycle + Auto-Review + Nightly Owner Report ACTIVE 24x7");
      await getOutletContext(true).catch(() => {});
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
            processedMsgIds.delete(processedMsgIds.values().next().value);
          }
        }

        const jid = msg.key.remoteJid;
        if (!jid || jid.endsWith("@g.us") || jid === "status@broadcast") continue;

        const normJid = jidNormalizedUser(jid);
        const isSelfChat = normJid === myNormalizedJid || (myNormalizedLid && normJid === myNormalizedLid);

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
          ""
        ).trim();
        if (!text) continue;

        const isBotOwnReply =
          msg.key.fromMe &&
          /^(✅|❌|🍳|🍽️|🛵|🌟|📊|🕒|📍)/.test(text);
        if (isBotOwnReply) continue;
        if (msg.key.fromMe && !isSelfChat) continue;

        const now = Date.now();
        const lastAt = lastReplyAtByUser.get(normJid) || 0;
        if (now - lastAt < MIN_USER_COOLDOWN_MS) continue;
        lastReplyAtByUser.set(normJid, now);

        const senderDigits = replyTarget.replace(/\D/g, "");
        const isOwner = senderDigits.endsWith("9865226009") || isSelfChat;

        // Owner-only on-demand Daily Report command ("report" / "sales")
        if (isOwner && /^(report|sales|today|summary|ரிப்போர்ட்|கணக்கு)$/i.test(text)) {
          await generateAndSendOwnerDailyReport(replyTarget);
          continue;
        }

        // Targeted Customer Q&A only for explicit Timings / Location / Delivery queries (no spam on casual chats)
        const ctx = await getOutletContext();
        if (/^(timing|timings|open time|closing time|நேரம்|எத்தனை மணி)$/i.test(text)) {
          await sendHumanReply(replyTarget, `🕒 *${ctx.hotelName} - கடை நேரம்:*\n${ctx.timings}`, normJid, msg);
          continue;
        }
        if (/^(address|location|முகவரி|லொகேஷன்)$/i.test(text)) {
          await sendHumanReply(replyTarget, `📍 *${ctx.hotelName} முகவரி:*\n${ctx.address}`, normJid, msg);
          continue;
        }
      } catch (err) {
        console.error("Message handler error:", err.message);
      }
    }
  });
}

function watchOnlineAndWhatsappOrderLifecycle() {
  let lastCheckedMs = Date.now() - 10 * 60 * 1000;
  const pollCfLifecycle = async () => {
    try {
      const res = await fetch(`${CF_WORKER_BASE_URL}/api/orders?outletId=${encodeURIComponent(OUTLET_ID)}&sinceMs=${lastCheckedMs}`);
      if (!res.ok) return;
      const json = await res.json();
      const rows = Array.isArray(json.orders) ? json.orders : [];
      for (const ord of rows) {
        const src = String(ord.source || ord.orderSource || "").toUpperCase();
        if (src !== "WHATSAPP" && src !== "ONLINE_STORE") continue;
        const oid = String(ord.id || ord.orderId || "");
        if (!oid) continue;
        const updMs = Number(ord.updatedAtMs || Date.now());
        if (updMs > lastCheckedMs) lastCheckedMs = updMs;
        const syntheticSnap = {
          id: oid,
          data: () => ord,
          ref: {
            update: async (patch) => {
              await fetch(`${CF_WORKER_BASE_URL}/api/orders?outletId=${encodeURIComponent(OUTLET_ID)}`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ order: { ...ord, ...patch, id: oid } }),
              }).catch(() => {});
            },
          },
        };
        await processOrderLifecycleDoc(syntheticSnap);
      }
    } catch (_) {}
  };
  void pollCfLifecycle();
  setInterval(pollCfLifecycle, 15000);
  console.log("☁️ [CF-D1 LIFECYCLE WATCHER] Polling Cloudflare D1 every 15s (0 Firestore reads)");
}


function watchAdminWhatsappOtpRequests() {
  const otpRef = rtdb.ref(`outlets/${OUTLET_ID}/live/admin_otp_requests`);
  otpRef.on("child_added", async (snap) => {
    try {
      const reqId = snap.key;
      const data = snap.val() || {};
      if (!data.otp || data.status !== "PENDING") return;
      if (data.createdAt && Date.now() - Number(data.createdAt) > 5 * 60 * 1000) {
        await otpRef.child(reqId).update({ status: "EXPIRED" });
        return;
      }

      const rawPhone = String(data.phone || OWNER_PHONE).replace(/\D/g, "");
      const targetPhone = rawPhone.length === 10 ? `91${rawPhone}` : (rawPhone || OWNER_PHONE);
      const deviceLabel = data.deviceName || "POS Terminal";

      if (!sock || waStatus !== "ACTIVE") {
        await otpRef.child(reqId).update({ status: "BOT_OFFLINE", error: "WhatsApp Bot not active" });
        return;
      }

      const candidates = [];
      const addCandidate = (j) => {
        if (!j || typeof j !== "string") return;
        const clean = j.includes("@") ? j.trim() : `${j.replace(/\D/g, "")}@s.whatsapp.net`;
        if (clean && !clean.endsWith("@g.us") && !candidates.includes(clean)) {
          candidates.push(clean);
        }
      };

      try {
        const lookup = await sock.onWhatsApp(targetPhone);
        console.log("🔎 [ADMIN_WA_OTP] onWhatsApp lookup:", JSON.stringify(lookup));
        if (Array.isArray(lookup) && lookup[0]?.exists) {
          if (lookup[0]?.lid) addCandidate(lookup[0].lid);
          if (lookup[0]?.jid) addCandidate(lookup[0].jid);
        }
      } catch (e) {
        console.log("⚠️ [ADMIN_WA_OTP] onWhatsApp lookup err:", e?.message || e);
      }

      try {
        if (sock?.signalRepository?.lidMapping?.getLIDForPN) {
          const lid = await sock.signalRepository.lidMapping.getLIDForPN(`${targetPhone}@s.whatsapp.net`);
          if (lid) addCandidate(lid);
        }
      } catch (_) {}

      addCandidate(`${targetPhone}@s.whatsapp.net`);

      const msgText =
        `🔐 *Aysara POS — Admin Login OTP*\n\n` +
        `உங்கள் 6-இலக்க OTP: *${data.otp}*\n` +
        `📱 சாதனம்: *${deviceLabel}*\n` +
        `⏳ செல்லுபடியாகும் நேரம்: *5 நிமிடங்கள்*\n\n` +
        `_நீங்கள் இந்த உள்நுழைவைக் கோரவில்லை என்றால் இதைத் தவிர்க்கவும்._`;

      let sentObj = null;
      let usedJid = null;
      const attemptErrors = [];

      for (const targetJid of candidates) {
        try {
          sentObj = await sock.sendMessage(targetJid, { text: msgText, linkPreview: false });
          usedJid = targetJid;
          break;
        } catch (e) {
          const detail = e?.output?.payload?.error || e?.data?.attrs?.code || e?.message || String(e);
          console.error(`⚠️ [ADMIN_WA_OTP] Attempt failed for ${targetJid}:`, detail);
          attemptErrors.push(`${targetJid}: ${detail}`);
        }
      }

      if (!sentObj) {
        throw new Error(attemptErrors.join(" | ") || "Failed to send OTP across candidate JIDs");
      }

      if (sentObj?.key?.id) processedMsgIds.add(sentObj.key.id);
      await otpRef.child(reqId).update({
        status: "SENT",
        sentTo: targetPhone,
        resolvedJid: usedJid,
        sentAt: Date.now()
      });
      console.log(`✅ [ADMIN_WA_OTP] Sent OTP to ${targetPhone} (${usedJid}) for ${deviceLabel} (${reqId})`);
    } catch (err) {
      const errMsg = String(err?.message || err);
      console.error("❌ [ADMIN_WA_OTP] Dispatch error:", errMsg);
      try {
        await otpRef.child(snap.key).update({ status: "FAILED", error: errMsg });
      } catch (_) {}
    }
  });
  console.log(`🔐 [ADMIN_WA_OTP_WATCHER] Listening on RTDB outlets/${OUTLET_ID}/live/admin_otp_requests`);
}

startWhatsAppBot();
watchOnlineAndWhatsappOrderLifecycle();
watchAdminWhatsappOtpRequests();
