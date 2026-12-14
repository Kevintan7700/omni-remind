import admin from "firebase-admin";

const {
  FIREBASE_SERVICE_ACCOUNT_JSON,
  TELEGRAM_BOT_TOKEN,
  TELEGRAM_CHAT_ID,
  BACKUP_TZ = "Asia/Yerevan",
} = process.env;

if (!FIREBASE_SERVICE_ACCOUNT_JSON || !TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
  console.error("Missing required environment variables/secrets.");
  process.exit(1);
}

const serviceAccount = JSON.parse(FIREBASE_SERVICE_ACCOUNT_JSON);

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
  });
}

const db = admin.firestore();

async function sendTelegramMessage(text) {
  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: TELEGRAM_CHAT_ID,
      text,
      parse_mode: "HTML",
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Telegram sendMessage failed (${res.status}): ${body}`);
  }
}

async function sendTelegramDocument(filename, jsonString, caption) {
  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendDocument`;
  const form = new FormData();
  form.append("chat_id", TELEGRAM_CHAT_ID);
  form.append("caption", caption);
  form.append(
    "document",
    new Blob([jsonString], { type: "application/json" }),
    filename
  );

  const res = await fetch(url, {
    method: "POST",
    body: form,
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Telegram sendDocument failed (${res.status}): ${body}`);
  }
}

function getZonedDateParts(date, timeZone) {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

  const parts = Object.fromEntries(
    formatter
      .formatToParts(date)
      .filter((p) => p.type !== "literal")
      .map((p) => [p.type, p.value])
  );

  return {
    dateStr: `${parts.year}-${parts.month}-${parts.day}`,
    hour: Number(parts.hour),
    minute: Number(parts.minute),
  };
}

function formatDualTime(date) {
  const wib = new Intl.DateTimeFormat("id-ID", {
    timeZone: "Asia/Jakarta",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  }).format(date);

  const amt = new Intl.DateTimeFormat("id-ID", {
    timeZone: "Asia/Yerevan",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  }).format(date);

  return { wib, amt };
}

function parseDueDate(item) {
  const raw = item.dueAt || item.snoozedUntil || item.scheduledAt || item.dateTime;
  if (!raw) return null;
  if (typeof raw?.toDate === "function") return raw.toDate();
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

async function processDueReminders(now) {
  const snapshot = await db.collection("reminders").get();
  if (snapshot.empty) {
    console.log("No reminders found in Firestore.");
    return [];
  }

  const allItems = [];

  for (const doc of snapshot.docs) {
    const data = doc.data();
    allItems.push({ id: doc.id, ...data });

    const isDone = data.status === "done" || data.completed === true;
    const notifyTelegram = data.notifyTelegram !== false;
    const alreadyNotified = data.telegramNotified === true;

    if (isDone || !notifyTelegram || alreadyNotified) continue;

    const dueDate = parseDueDate(data);
    if (!dueDate) continue;

    if (dueDate.getTime() <= now.getTime()) {
      const { wib, amt } = formatDualTime(dueDate);
      const title = data.title || "Reminder Tanpa Judul";
      const category = data.category ? ` | <b>${data.category}</b>` : "";
      const priority = data.priority ? ` (${data.priority})` : "";
      const notes = data.notes ? `\n📝 ${data.notes}` : "";

      const message =
        `⏰ <b>OmniRemind Jatuh Tempo!</b>${priority}\n` +
        `📌 <b>${title}</b>${category}\n` +
        `🇮🇩 WIB: ${wib}\n` +
        `🇦🇲 Armenia: ${amt}` +
        notes;

      await sendTelegramMessage(message);

      await doc.ref.update({
        telegramNotified: true,
        telegramNotifiedAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      console.log(`Sent Telegram notification for reminder: ${doc.id}`);
    }
  }

  return allItems;
}

async function processMidnightBackup(now, allItems) {
  const { dateStr, hour, minute } = getZonedDateParts(now, BACKUP_TZ);

  // Window jam 00:00 - 00:09 di zona waktu yang dipilih (aman untuk cron tiap 5 menit)
  const isMidnightWindow = hour === 0 && minute < 10;
  if (!isMidnightWindow) return;

  const backupDocRef = db.collection("system").doc("cron_backup_state");
  const stateSnap = await backupDocRef.get();
  const lastBackupDate = stateSnap.exists ? stateSnap.data()?.lastDate : null;

  if (lastBackupDate === dateStr) {
    console.log(`Auto-backup already sent for ${dateStr} (${BACKUP_TZ}).`);
    return;
  }

  const payload = JSON.stringify(
    {
      exportedAt: now.toISOString(),
      timezone: BACKUP_TZ,
      totalItems: allItems.length,
      reminders: allItems,
    },
    null,
    2
  );

  await sendTelegramDocument(
    `omniremind-backup-${dateStr}.json`,
    payload,
    `💾 <b>Auto-Backup OmniRemind (${dateStr})</b>\nZona waktu: <code>${BACKUP_TZ}</code>\nTotal data: <b>${allItems.length}</b> item`
  );

  await backupDocRef.set(
    {
      lastDate: dateStr,
      timezone: BACKUP_TZ,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    },
    { merge: true }
  );

  console.log(`Sent midnight backup for ${dateStr} (${BACKUP_TZ}).`);
}

async function main() {
  const now = new Date();
  const allItems = await processDueReminders(now);
  await processMidnightBackup(now, allItems);
}

main().catch((err) => {
  console.error("Cron execution error:", err);
  process.exit(1);
});