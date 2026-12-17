const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, jidNormalizedUser } = require("@whiskeysockets/baileys");
const pino = require("pino");
const qrcode = require("qrcode-terminal");
const fs = require("fs");
const path = require("path");
const { rtdb, OUTLET_ID } = require("./firebase");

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
const OWNER_EMAIL_REPORT_TO = process.env.OWNER_REPORT_EMAIL || "fathimahotelonline@gmail.com";

const primarySessionDir = path.join(__dirname, "../sessions/whatsapp-auth");
const legacySessionDir = path.join(__dirname, "../baileys_auth_info");
const authDir = fs.existsSync(primarySessionDir)
  ? primarySessionDir
  : (fs.existsSync(legacySessionDir) ? legacySessionDir : primarySessionDir);

let cachedCtx = null;
let cachedCtxAt = 0;
const CTX_CACHE_TTL_MS = 5 * 60 * 1000;

const processedMsgIds = new Set();
const lastReplyAtByUser = new Map();
const userCartState = new Map();
const MIN_USER_COOLDOWN_MS = 1000;
const CART_STATE_TTL_MS = 20 * 60 * 1000;

const REVIEW_DELAY_MS = 10 * 60 * 1000;
let lastNightlyReportDateStr = "";

// Dynamic EOD settings synced live from POS Settings via RTDB (default 23:30 IST)
let eodConfig = {
  enabled: true,
  time: "23:30",
  hour: 23,
  minute: 30,
  phones: [OWNER_PHONE, SECONDARY_OWNER_PHONE],
  email: OWNER_EMAIL_REPORT_TO
};

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function getHumanJitterMs(min = 350, max = 700) {
  return Math.floor(min + Math.random() * (max - min));
}

function getIstNow() {
  return new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
}

function getIstDateKey(d = getIstNow()) {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function parseEodTime(rawTime, fallbackHour = 23, fallbackMinute = 30) {
  if (typeof rawTime === "string" && /^\d{1,2}:\d{2}$/.test(rawTime.trim())) {
    const [hStr, mStr] = rawTime.trim().split(":");
    const h = Number(hStr);
    const m = Number(mStr);
    if (Number.isInteger(h) && h >= 0 && h <= 23 && Number.isInteger(m) && m >= 0 && m <= 59) {
      return {
        hour: h,
        minute: m,
        time: `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`
      };
    }
  }
  return {
    hour: fallbackHour,
    minute: fallbackMinute,
    time: `${String(fallbackHour).padStart(2, "0")}:${String(fallbackMinute).padStart(2, "0")}`
  };
}

function normalizePhoneToJid(rawPhone) {
  const digits = String(rawPhone || "").replace(/\D/g, "");
  if (!digits) return null;
  const full = digits.length === 10 ? `91${digits}` : digits;
  return `${full}@s.whatsapp.net`;
}

async function syncWaHealth(extra = {}) {
  const nowMs = Date.now();
  try {
    await rtdb.ref(`outlets/${OUTLET_ID}/live/bridge_health`).update({
      whatsappBot: waStatus,
      whatsappBotStatus: waStatus,
      "services/whatsappBot": waStatus,
      whatsappQr: latestQrString || null,
      eodScheduledTime: eodConfig.time,
      lastSeenMs: nowMs,
      updatedAt: new Date(nowMs).toISOString(),
      ...extra
    });
  } catch (_) {}
}

async function logWaDiagnostic(level, message) {
  const time = new Date().toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata" });
  console.log(`[${time}] [WHATSAPP-B] [${level}] ${message}`);
  await syncWaHealth({ lastWhatsappActivity: `[${time}] ${message}` });
}

// 100% Cloudflare D1 + local knowledgeBase.json (ZERO Firestore reads)
async function getOutletContext(forceRefresh = false) {
  if (!forceRefresh && cachedCtx && Date.now() - cachedCtxAt < CTX_CACHE_TTL_MS) {
    return cachedCtx;
  }
  let outlet = {};
  let kb = {};
  let menu = [];
  try {
    const todayStr = getIstDateKey();
    const res = await fetch(
      `${CF_WORKER_BASE_URL}/api/bootstrap?outletId=${encodeURIComponent(OUTLET_ID)}&dateKey=${encodeURIComponent(todayStr)}`,
      { headers: { "X-Outlet-Id": OUTLET_ID } }
    );
    if (res.ok) {
      const data = await res.json();
      outlet = (data && data.outlet && typeof data.outlet === "object") ? data.outlet : {};
      kb = (data && data.settings && data.settings.whatsapp_knowledge_base) || {};
      const rawItems = Array.isArray(data?.menuItems) ? data.menuItems : [];
      menu = rawItems
        .filter(m => m && m.inStock !== false && m.available !== false && m.isAvailable !== false)
        .sort((a, b) => (a.category || "").localeCompare(b.category || "") || (a.name || "").localeCompare(b.name || ""));
    }
  } catch (err) {
    console.error("⚠️ [D1_CONTEXT] Bootstrap fetch error:", err?.message || err);
  }

  cachedCtx = {
    hotelName: outlet.name || kbFile.hotelName || "Fathima Hotel",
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

async function sendHumanReply(jid, text, fallbackJid = null, rawMsg = null, opts = {}) {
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
      await sleep(getHumanJitterMs(300, 650));
      await sock.sendPresenceUpdate("paused", target).catch(() => {});

      const sentObj = await sock.sendMessage(target, { text, ...(opts.enablePreview ? {} : { linkPreview: false }) });
      if (sentObj?.key?.id) processedMsgIds.add(sentObj.key.id);
      await logWaDiagnostic("SUCCESS", `Sent automated update to ${target}`);
      return true;
    } catch (e) {
      await logWaDiagnostic("WARN", `Send failed to ${target}: ${e.message}`);
    }
  }
  return false;
}

function formatLiveMenuMessage(ctx) {
  if (!ctx.menu || ctx.menu.length === 0) {
    return (
      `🙏 *வணக்கம்! ${ctx.hotelName}-க்கு நல்வரவு*\n\n` +
      `🌐 இன்றைய நேரடி மெனுவைப் பார்த்து ஆர்டர் செய்ய:\n👉 ${STOREFRONT_SHOP_URL}\n\n` +
      `📞 நேரடித் தொடர்புக்கு: *${OWNER_PHONE.slice(-10)}*`
    );
  }
  const visibleItems = ctx.menu.slice(0, 35);
  const lines = visibleItems.map((item, idx) => {
    const label = item.tamilName && item.tamilName !== item.name
      ? `${item.name} (${item.tamilName})`
      : (item.tamilName || item.name);
    return `*${idx + 1}.* ${label} — *₹${Number(item.price || 0)}*`;
  });
  return (
    `🙏 *வணக்கம்! ${ctx.hotelName} — இன்றைய நேரடி மெனு*\n\n` +
    `${lines.join("\n")}\n\n` +
    `🛒 *ஆர்டர் செய்ய:* எண் x அளவு என அனுப்பவும்\n` +
    `_(உதாரணம்: *1x2, 3x1*)_\n\n` +
    `🌐 ஆன்லைனில் ஆர்டர் செய்ய: ${STOREFRONT_SHOP_URL}\n` +
    `🕒 கடை நேரம் அறிய *நேரம்* | 📍 முகவரி அறிய *முகவரி*`
  );
}

const processingOrderDocs = new Set();

async function processOrderLifecycleDoc(docSnap) {
  const docId = docSnap.id;
  if (processingOrderDocs.has(docId)) return;
  processingOrderDocs.add(docId);

  try {
    const data = docSnap.data();
    const jid = data.customerWhatsappId || (data.customerPhone ? normalizePhoneToJid(data.customerPhone) : null);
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
        `❌ மன்னிக்கவும்! உங்கள் ஆர்டர் (#${data.orderNumber}) தற்போது ஏற்றுக்கொள்ள முடியவில்லை.\n📞 விவரங்களுக்கு: *${OWNER_PHONE.slice(-10)}*`
      );
      if (sent) await docSnap.ref.update({ rejectionNotified: true });
    }

    // 3. Payment Confirmed -> Kitchen KOT via Cloudflare D1 (0 Firestore writes) + Customer Kitchen Confirmation
    if ((data.paymentStatus === "PAID" || data.paymentMethod === "Cash on Delivery") && data.status === "CONFIRMED" && !data.kotPrinted) {
      await fetch(`${CF_WORKER_BASE_URL}/api/print-jobs?outletId=${encodeURIComponent(OUTLET_ID)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Outlet-Id": OUTLET_ID },
        body: JSON.stringify({
          job: {
            id: `kot_${docSnap.id}_${Date.now()}`,
            type: "KOT",
            printMode: "MODE_2_IMAGE_RASTER",
            orderId: docSnap.id,
            orderNumber: data.orderNumber,
            source: data.source || "WHATSAPP",
            notes: data.notes || "",
            items: data.items || [],
            omitPricing: true,
            status: "pending",
            createdAtMs: Date.now()
          }
        })
      }).catch(() => {});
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
        (String(data.orderType || "").toUpperCase() === "DELIVERY"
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

async function sendNightlyEmailReport(subject, textBody, jsonPayload, overrideEmail = null) {
  const toEmail = (overrideEmail || eodConfig.email || OWNER_EMAIL_REPORT_TO).trim();
  const webhookUrl = (process.env.CLOUDFLARE_MAIL_WEBHOOK_URL || "").trim();

  if (webhookUrl) {
    try {
      const res = await fetch(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          to: toEmail,
          subject,
          text: textBody,
          report: jsonPayload
        })
      });
      if (res.ok) {
        console.log("✅ [NIGHTLY_EOD_MAIL] Sent via Cloudflare Worker to", toEmail);
        return { sent: true, channel: "cloudflare_worker" };
      }
      const errTxt = await res.text().catch(() => "");
      console.error("❌ [NIGHTLY_EOD_MAIL] Worker HTTP error:", res.status, errTxt.slice(0, 200));
    } catch (err) {
      console.error("❌ [NIGHTLY_EOD_MAIL] Worker error:", err?.message || err);
    }
  }

  const smtpHost = (process.env.SMTP_HOST || "").trim();
  const smtpUser = (process.env.SMTP_USER || "").trim();
  const smtpPass = (process.env.SMTP_PASS || "").trim();
  const smtpPort = Number(process.env.SMTP_PORT || 587);
  const smtpSecure = String(process.env.SMTP_SECURE || "false").toLowerCase() === "true";
  const fromAddress = (process.env.SMTP_FROM || smtpUser || "noreply@aysarapos.local").trim();

  if (!smtpHost || !smtpUser || !smtpPass) {
    console.log("ℹ️ [NIGHTLY_EOD_EMAIL] Mail webhook/SMTP not configured; EOD payload saved to RTDB.");
    return { sent: false, reason: "mail_not_configured" };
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
      to: toEmail,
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
    console.log("✅ [NIGHTLY_EOD_EMAIL] Sent EOD report via SMTP to", toEmail);
    return { sent: true, channel: "smtp" };
  } catch (err) {
    console.error("❌ [NIGHTLY_EOD_EMAIL] Failed:", err?.message || err);
    return { sent: false, reason: String(err?.message || err) };
  }
}

async function generateAndSendOwnerDailyReport(targetJids = [OWNER_JID, SECONDARY_OWNER_JID], options = {}) {
  try {
    const jids = Array.isArray(targetJids) ? targetJids.filter(Boolean) : [targetJids].filter(Boolean);
    const ctx = await getOutletContext();
    const nowIst = getIstNow();
    const todayStr = getIstDateKey(nowIst);

    const cfRes = await fetch(
      `${CF_WORKER_BASE_URL}/api/orders?outletId=${encodeURIComponent(OUTLET_ID)}&dateKey=${encodeURIComponent(todayStr)}`,
      { headers: { "X-Outlet-Id": OUTLET_ID } }
    );
    const cfJson = cfRes.ok ? await cfRes.json() : { orders: [] };
    const ordersList = Array.isArray(cfJson.orders) ? cfJson.orders : [];

    let totalSales = 0;
    let cashSales = 0;
    let qrOnlineSales = 0;
    let totalOrders = 0;
    const itemCounts = new Map();

    for (const o of ordersList) {
      if (o.isTestOrder) continue;
      if (typeof o.pendingDeleteUntil === "number" && o.pendingDeleteUntil > 0) continue;
      if (["CANCELLED", "REJECTED", "VOID", "VOIDED"].includes(String(o.status || "").toUpperCase())) continue;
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
      if (o.isTestOrder) continue;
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
    const testPrefix = options.isTest ? "🧪 *[TEST EOD REPORT]*\n" : "";
    const reportText =
      `${testPrefix}📊 *${ctx.hotelName} — இன்றைய விற்பனை & ஆடிட் ரிப்போர்ட் (${todayStr})*\n\n` +
      `💰 *மொத்த விற்பனை:* ₹${totalSales.toLocaleString("en-IN")}\n` +
      `🧾 *மொத்த ஆர்டர்கள்:* ${totalOrders}\n` +
      `💵 *Cash:* ₹${cashSales.toLocaleString("en-IN")}\n` +
      `📱 *QR / Online:* ₹${qrOnlineSales.toLocaleString("en-IN")}\n` +
      `🚫 *Voided / Cancelled:* ${voidedCount} (₹${voidedTotal.toLocaleString("en-IN")})\n` +
      (voidedSummaryLines.length > 0 ? voidedSummaryLines.slice(0, 5).join("\n") + "\n" : "") +
      `\n` +
      (topItems ? `🔥 *அதிகம் விற்பனையானவை (Top 5):*\n${topItems}\n\n` : "") +
      `🕒 *திட்டமிட்ட நேரம்:* ${eodConfig.time} IST\n` +
      `📥 *Download / View Full Report:* ${downloadUrl}\n` +
      `✅ _Aysara POS Daily Summary (Cloudflare D1)_`;

    const eodPayload = {
      outletId: OUTLET_ID,
      hotelName: ctx.hotelName,
      dateKey: todayStr,
      isTest: Boolean(options.isTest),
      scheduledTimeIst: eodConfig.time,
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

    const sentJids = [];
    for (const targetJid of jids) {
      const ok = await sendHumanReply(targetJid, reportText);
      if (ok) sentJids.push(targetJid);
    }

    const emailResult = options.skipEmail
      ? { sent: false, reason: "skipped" }
      : await sendNightlyEmailReport(
          `${options.isTest ? "[TEST] " : ""}${ctx.hotelName} Daily Sales & Audit Report (${todayStr}) — ₹${totalSales.toLocaleString("en-IN")}`,
          reportText.replace(/\*/g, ""),
          eodPayload
        );

    return { ok: sentJids.length > 0, sentJids, emailResult, eodPayload };
  } catch (e) {
    console.error("Daily report generation error:", e.message);
    return { ok: false, error: e.message };
  }
}

// Listen to POS Settings EOD Schedule in RTDB (Single Source of Truth)
function watchEodSettingsAndTestTriggers() {
  const settingsRef = rtdb.ref(`outlets/${OUTLET_ID}/live/eod_settings`);
  settingsRef.on("value", (snap) => {
    const val = snap.val();
    if (!val || typeof val !== "object") return;
    const parsed = parseEodTime(val.time, eodConfig.hour, eodConfig.minute);
    const phones = Array.isArray(val.phones) && val.phones.length > 0
      ? val.phones.map((p) => String(p).replace(/\D/g, "")).filter(Boolean)
      : [OWNER_PHONE, SECONDARY_OWNER_PHONE];
    eodConfig = {
      enabled: val.enabled !== false,
      time: parsed.time,
      hour: parsed.hour,
      minute: parsed.minute,
      phones,
      email: typeof val.email === "string" && val.email.trim() ? val.email.trim() : OWNER_EMAIL_REPORT_TO
    };
    console.log(`⏰ [EOD_SETTINGS] Synced from POS Settings: ${eodConfig.time} IST | Enabled: ${eodConfig.enabled} | Phones: ${eodConfig.phones.join(", ")}`);
    void syncWaHealth();
  });

  const testRef = rtdb.ref(`outlets/${OUTLET_ID}/live/eod_test_requests`);
  testRef.on("child_added", async (snap) => {
    try {
      const reqId = snap.key;
      const data = snap.val() || {};
      if (data.status !== "PENDING") return;
      if (data.createdAt && Date.now() - Number(data.createdAt) > 10 * 60 * 1000) {
        await testRef.child(reqId).update({ status: "EXPIRED" });
        return;
      }
      if (!sock || waStatus !== "ACTIVE") {
        await testRef.child(reqId).update({ status: "BOT_OFFLINE", error: "WhatsApp Bot not active" });
        return;
      }

      const targetPhones = Array.isArray(data.phones) && data.phones.length > 0
        ? data.phones
        : eodConfig.phones;
      const targetJids = targetPhones.map(normalizePhoneToJid).filter(Boolean);
      const finalJids = targetJids.length > 0 ? targetJids : [OWNER_JID, SECONDARY_OWNER_JID];

      const result = await generateAndSendOwnerDailyReport(finalJids, { isTest: true });
      await testRef.child(reqId).update({
        status: result.ok ? "SENT" : "FAILED",
        sentJids: result.sentJids || [],
        emailSent: Boolean(result.emailResult?.sent),
        emailNote: result.emailResult?.reason || result.emailResult?.channel || "",
        error: result.error || null,
        completedAt: Date.now()
      });
      console.log(`🧪 [EOD_TEST] Request ${reqId} -> ${result.ok ? "SENT" : "FAILED"}`);
    } catch (err) {
      console.error("❌ [EOD_TEST] Error:", err?.message || err);
      try {
        await testRef.child(snap.key).update({ status: "FAILED", error: String(err?.message || err) });
      } catch (_) {}
    }
  });
  console.log(`⏰ [EOD_WATCHER] Listening on RTDB outlets/${OUTLET_ID}/live/eod_settings & eod_test_requests`);
}

// Dynamic Nightly EOD Report Scheduler (driven strictly by POS Settings via RTDB)
setInterval(async () => {
  if (waStatus !== "ACTIVE" || !eodConfig.enabled) return;
  const nowIst = getIstNow();
  const dateKey = getIstDateKey(nowIst);
  if (nowIst.getHours() === eodConfig.hour && nowIst.getMinutes() === eodConfig.minute && lastNightlyReportDateStr !== dateKey) {
    lastNightlyReportDateStr = dateKey;
    const targetJids = eodConfig.phones.map(normalizePhoneToJid).filter(Boolean);
    const finalJids = targetJids.length > 0 ? targetJids : [OWNER_JID, SECONDARY_OWNER_JID];
    console.log(`📊 [NIGHTLY_EOD] Triggering scheduled ${eodConfig.time} IST report to ${finalJids.join(", ")}`);
    await generateAndSendOwnerDailyReport(finalJids, { isTest: false });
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
      await logWaDiagnostic("INFO", "Service B WhatsApp D1 Ordering + Lifecycle + Dynamic EOD Report ACTIVE 24x7");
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
        const replyTarget = altJid && (altJid.endsWith("@s.whatsapp.net") || altJid.endsWith("@lid")) ? jidNormalizedUser(altJid) : normJid;

        const text = (
          msg.message.conversation ||
          msg.message.extendedTextMessage?.text ||
          ""
        ).trim();
        if (!text) continue;

        const isBotOwnReply =
          msg.key.fromMe &&
          /^(✅|❌|🍳|🍽️|🛵|🌟|📊|🕒|📍|🙏|🧾|⏳|🧪|🔐)/.test(text);
        if (isBotOwnReply) continue;
        if (msg.key.fromMe && !isSelfChat) continue;

        const now = Date.now();
        const lastAt = lastReplyAtByUser.get(normJid) || 0;
        if (now - lastAt < MIN_USER_COOLDOWN_MS) continue;
        lastReplyAtByUser.set(normJid, now);

        const senderDigits = replyTarget.replace(/\D/g, "");
        const isOwner = senderDigits.endsWith("9865226009") || senderDigits.endsWith("9944630104") || isSelfChat;

        // 1. Owner-only on-demand Daily Report command ("report" / "sales")
        if (isOwner && /^(report|sales|today|summary|ரிப்போர்ட்|கணக்கு)$/i.test(text)) {
          await generateAndSendOwnerDailyReport([replyTarget], { skipEmail: true });
          continue;
        }

        const ctx = await getOutletContext();

        // 2. Greeting -> Instant Visual Tap Menu Card (Way 1: Zero-typing Mobile/In-App Browser)
        if (/^(hi|hello|hey|vanakkam|வணக்கம்|order|start)$/i.test(text)) {
          const clean10 = senderDigits.slice(-10);
          const shopLink = clean10.length === 10
            ? `${STOREFRONT_SHOP_URL}?wa=1&phone=${clean10}`
            : `${STOREFRONT_SHOP_URL}?wa=1`;
          const welcomeText =
            `🙏 *வணக்கம்! ${ctx.hotelName}-க்கு நல்வரவு*\n\n` +
            `🍽️ அனைத்து உணவுகளையும் படங்களுடன் பார்த்து, அளவைத் தட்டி (+ / -) உடனே ஆர்டர் & பேமெண்ட் செய்ய கீழே உள்ள லிங்கைத் தட்டவும்:\n` +
            `👉 ${shopLink}\n\n` +
            `✅ _எண் எதுவும் டைப் செய்ய வேண்டாம் — ஆர்டர் போட்டவுடன் இந்த சாட்டிற்கே உறுதிப்படுத்தல் & நிலை வரும்._\n` +
            `🕒 கடை நேரம்: *நேரம்* | 📍 முகவரி: *முகவரி* | 📋 எழுத்து மெனு: *Menu*`;
          await sendHumanReply(replyTarget, welcomeText, normJid, msg, { enablePreview: true });
          continue;
        }

        // 2b. Explicit text Menu trigger -> Live D1 Menu fallback
        if (/^(menu|மெனு)$/i.test(text)) {
          userCartState.set(normJid, {
            step: "SELECTING",
            items: ctx.menu.slice(0, 35),
            updatedAt: now
          });
          await sendHumanReply(replyTarget, formatLiveMenuMessage(ctx), normJid, msg);
          continue;
        }

        // 3. Order Selection Step (e.g. "1x2, 3x1" or "1*2")
        const orderPairs = text.match(/\d+\s*[xX*]\s*\d+/g);
        if (orderPairs && orderPairs.length > 0) {
          const existingSession = userCartState.get(normJid);
          const menuSource = (existingSession && existingSession.items && existingSession.items.length > 0)
            ? existingSession.items
            : ctx.menu.slice(0, 35);

          const selectedItems = [];
          let total = 0;
          for (const pair of orderPairs) {
            const [numStr, qtyStr] = pair.toLowerCase().split(/[x*]/);
            const item = menuSource[parseInt(numStr.trim(), 10) - 1];
            const qty = parseInt(qtyStr.trim(), 10);
            if (item && qty > 0 && qty <= 50) {
              const price = Number(item.price || 0);
              selectedItems.push({
                id: item.id || `item_${numStr.trim()}`,
                name: item.name || "Item",
                tamilName: item.tamilName || item.name || "Item",
                price,
                quantity: qty
              });
              total += price * qty;
            }
          }

          if (selectedItems.length > 0) {
            userCartState.set(normJid, {
              step: "ORDER_TYPE",
              orderItems: selectedItems,
              total,
              customerName: msg.pushName || `WA ${senderDigits.slice(-4)}`,
              updatedAt: now
            });
            const summary = selectedItems
              .map(i => `• ${i.tamilName || i.name} × ${i.quantity} = ₹${i.price * i.quantity}`)
              .join("\n");
            await sendHumanReply(
              replyTarget,
              `🧾 *உங்கள் ஆர்டர் விவரம்:*\n${summary}\n\n💰 *மொத்த தொகை: ₹${total}*\n\n` +
              `உறுதி செய்ய எண் அனுப்பவும்:\n*1* — Self Pickup (நேரில் பெற்றுக்கொள்ள)\n*2* — Home Delivery (வீட்டிற்கு டெலிவரி)`,
              normJid,
              msg
            );
            continue;
          }
        }

        // 4. Order Type Confirmation Step ("1" or "2") -> Save to Cloudflare D1
        const activeSession = userCartState.get(normJid);
        if (
          activeSession &&
          activeSession.step === "ORDER_TYPE" &&
          now - activeSession.updatedAt < CART_STATE_TTL_MS &&
          (text === "1" || text === "2")
        ) {
          const orderType = text === "1" ? "PICKUP" : "DELIVERY";
          const orderId = `wa_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          const orderNumber = `WA-${Math.floor(1000 + Math.random() * 9000)}`;
          const todayStr = getIstDateKey();

          const newOrder = {
            id: orderId,
            orderNumber,
            dateKey: todayStr,
            source: "WHATSAPP",
            orderSource: "whatsapp",
            orderChannel: "online",
            orderType,
            customerName: activeSession.customerName || `WA ${senderDigits.slice(-4)}`,
            customerPhone: senderDigits.slice(-10) || senderDigits,
            customerWhatsappId: replyTarget,
            items: activeSession.orderItems,
            subtotal: activeSession.total,
            total: activeSession.total,
            status: "PENDING_RESTAURANT_CONFIRMATION",
            paymentStatus: "PENDING",
            paymentMethod: "Online",
            kotPrinted: false,
            createdAtMs: now,
            updatedAtMs: now
          };

          const cfRes = await fetch(`${CF_WORKER_BASE_URL}/api/orders?outletId=${encodeURIComponent(OUTLET_ID)}`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Outlet-Id": OUTLET_ID },
            body: JSON.stringify({ order: newOrder })
          });

          if (cfRes.ok) {
            userCartState.delete(normJid);
            try {
              await rtdb.ref(`outlets/${OUTLET_ID}/live/whatsapp_order_signals/${orderId}`).set({
                orderId,
                orderNumber,
                customerName: newOrder.customerName,
                customerPhone: newOrder.customerPhone,
                orderType,
                total: newOrder.total,
                createdAtMs: now
              });
            } catch (_) {}

            await sendHumanReply(
              replyTarget,
              `⏳ *ஆர்டர் பெறப்பட்டது (#${orderNumber})!*\n` +
              `📦 வகை: *${orderType === "PICKUP" ? "Self Pickup" : "Home Delivery"}*\n` +
              `💰 மொத்தம்: *₹${activeSession.total}*\n\n` +
              `🔔 ஹோட்டல் உங்கள் ஆர்டரை உறுதி செய்ததும் *Payment Link* உடனே அனுப்பப்படும். நன்றி!`,
              normJid,
              msg
            );
          } else {
            await sendHumanReply(
              replyTarget,
              `⚠️ மன்னிக்கவும், ஆர்டர் பதிவில் சிறிய தடங்கல். ஆன்லைனில் உடனே ஆர்டர் செய்ய:\n👉 ${STOREFRONT_SHOP_URL}`,
              normJid,
              msg
            );
          }
          continue;
        }

        // 5. Targeted Customer Q&A (Timings / Address / Delivery)
        if (/^(timing|timings|open time|closing time|நேரம்|எத்தனை மணி)$/i.test(text)) {
          await sendHumanReply(replyTarget, `🕒 *${ctx.hotelName} - கடை நேரம்:*\n${ctx.timings}`, normJid, msg);
          continue;
        }
        if (/^(address|location|முகவரி|லொகேஷன்)$/i.test(text)) {
          await sendHumanReply(replyTarget, `📍 *${ctx.hotelName} முகவரி:*\n${ctx.address}`, normJid, msg);
          continue;
        }
        if (/^(delivery|டெலிவரி)$/i.test(text)) {
          await sendHumanReply(replyTarget, `🛵 *${ctx.hotelName} டெலிவரி விவரம்:*\n${ctx.deliveryInfo}`, normJid, msg);
          continue;
        }
      } catch (err) {
        console.error("Message handler error:", err.message);
      }
    }
  });
}

function watchOnlineAndWhatsappOrderLifecycle() {
  let lastCheckedMs = Date.now() - 5 * 60 * 1000;
  const pollCfLifecycle = async () => {
    try {
      const pollStartedMs = Date.now();
      const res = await fetch(
        `${CF_WORKER_BASE_URL}/api/orders?outletId=${encodeURIComponent(OUTLET_ID)}&sinceMs=${lastCheckedMs}`,
        { headers: { "X-Outlet-Id": OUTLET_ID } }
      );
      if (!res.ok) return;
      const json = await res.json();
      const rows = Array.isArray(json.orders) ? json.orders : [];
      let maxSeenMs = lastCheckedMs;
      for (const ord of rows) {
        const updMs = Number(ord.updatedAtMs || ord.updatedAt || 0);
        if (updMs > maxSeenMs) maxSeenMs = updMs;
        const src = String(ord.source || ord.orderSource || "").toUpperCase();
        if (src !== "WHATSAPP" && src !== "ONLINE_STORE") continue;
        const oid = String(ord.id || ord.orderId || "");
        if (!oid) continue;
        const syntheticSnap = {
          id: oid,
          data: () => ord,
          ref: {
            update: async (patch) => {
              await fetch(`${CF_WORKER_BASE_URL}/api/orders?outletId=${encodeURIComponent(OUTLET_ID)}`, {
                method: "POST",
                headers: { "Content-Type": "application/json", "X-Outlet-Id": OUTLET_ID },
                body: JSON.stringify({ order: { ...ord, ...patch, id: oid } }),
              }).catch(() => {});
            },
          },
        };
        await processOrderLifecycleDoc(syntheticSnap);
      }
      // Advance cursor strictly so we NEVER re-read the same 200+ rows repeatedly
      lastCheckedMs = Math.max(maxSeenMs, pollStartedMs - 2000);
    } catch (_) {}
  };
  void pollCfLifecycle();
  setInterval(pollCfLifecycle, 30000);
  console.log("☁️ [CF-D1 LIFECYCLE WATCHER] Polling Cloudflare D1 every 30s with advancing cursor (0 Firestore reads)");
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
        if (Array.isArray(lookup) && lookup[0]?.exists) {
          if (lookup[0]?.lid) addCandidate(lookup[0].lid);
          if (lookup[0]?.jid) addCandidate(lookup[0].jid);
        }
      } catch (_) {}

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
watchEodSettingsAndTestTriggers();
watchOnlineAndWhatsappOrderLifecycle();
watchAdminWhatsappOtpRequests();
