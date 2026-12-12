import fs from "node:fs/promises";
import path from "node:path";

const FILE = path.resolve(process.env.BOT_DATA_DIR || "./data", "whatsapp-reminders.json");
let rows = [];
let loaded = false;
let busy = false;

async function persist() {
  await fs.mkdir(path.dirname(FILE), { recursive: true, mode: 0o700 });
  const temp = FILE + "." + process.pid + ".tmp";
  await fs.writeFile(temp, JSON.stringify({ version: 1, reminders: rows }, null, 2), { mode: 0o600 });
  await fs.rename(temp, FILE);
  await fs.chmod(FILE, 0o600).catch(() => {});
}

async function load() {
  if (loaded) return;
  loaded = true;
  try {
    const saved = JSON.parse(await fs.readFile(FILE, "utf8"));
    rows = Array.isArray(saved.reminders) ? saved.reminders : [];
    for (const row of rows) if (row.status === "sending") row.status = "pending";
  } catch (error) {
    if (error?.code !== "ENOENT") console.error("[WHATSAPP REMINDERS]", error?.message || error);
  }
}

function ownerKey(sender, sessionId) { return String(sessionId || "default") + "|" + String(sender || ""); }
function reply(sock, jid, text) { return sock.sendMessage(jid, { text }); }

async function deliverDue(sessions) {
  if (busy) return;
  busy = true;
  try {
    await load();
    for (const row of rows.filter((item) => item.status === "pending" && item.dueAt <= Date.now())) {
      const session = sessions?.get?.(row.sessionId);
      if (!session?.sock || session.status !== "connected") continue;
      row.status = "sending";
      await persist();
      try {
        await session.sock.sendMessage(row.jid, { text: "⏰ REMINDER\n\n" + row.text + "\n\nID: " + row.id });
        row.status = "sent";
        row.sentAt = new Date().toISOString();
      } catch (error) {
        row.status = "pending";
        row.lastError = String(error?.message || error).slice(0, 160);
      }
      await persist();
    }
  } finally { busy = false; }
}

const timer = setInterval(() => {
  if (globalThis.__waReminderSessions) deliverDue(globalThis.__waReminderSessions).catch((e) => console.error("[WHATSAPP REMINDERS]", e?.message || e));
}, 15000);
timer.unref?.();

export default {
  name: "whatsapp-reminders",
  category: "utility",
  description: "Personal WhatsApp reminders delivered to the chat where they were created",
  commands: [
    {
      name: "remind",
      aliases: ["reminder"],
      desc: "Schedule a reminder: !remind 30 | Check the group update",
      run: async ({ sock, jid, sender, sessionId, sessions }, args) => {
        await load();
        globalThis.__waReminderSessions = sessions;
        const raw = String(args || "").trim();
        const split = raw.indexOf("|");
        if (split < 0) return reply(sock, jid, "Usage: !remind <minutes> | reminder text. Example: !remind 30 | Check the group update");
        const minutes = Number(raw.slice(0, split).trim());
        const text = raw.slice(split + 1).trim();
        if (!Number.isFinite(minutes) || minutes < 1 || minutes > 525600 || !text || text.length > 500) return reply(sock, jid, "Choose 1 minute to 365 days and provide reminder text up to 500 characters.");
        const row = { id: "wa_rem_" + Date.now().toString(36), owner: ownerKey(sender, sessionId), sessionId: String(sessionId || "default"), jid, dueAt: Date.now() + minutes * 60000, text, status: "pending", createdAt: new Date().toISOString() };
        rows.push(row);
        await persist();
        return reply(sock, jid, "⏰ Reminder saved.\nID: " + row.id + "\nDue: " + new Date(row.dueAt).toLocaleString());
      },
    },
    {
      name: "reminders",
      aliases: ["myreminders"],
      desc: "List your pending WhatsApp reminders",
      run: async ({ sock, jid, sender, sessionId, sessions }) => {
        await load();
        globalThis.__waReminderSessions = sessions;
        const mine = rows.filter((row) => row.owner === ownerKey(sender, sessionId) && row.status === "pending").slice(0, 30);
        return reply(sock, jid, "⏰ YOUR REMINDERS\n\n" + (mine.map((row) => row.id + " · " + new Date(row.dueAt).toLocaleString() + "\n" + row.text).join("\n\n") || "No pending reminders."));
      },
    },
    {
      name: "remindcancel",
      aliases: ["cancelreminder"],
      desc: "Cancel a pending reminder by ID",
      run: async ({ sock, jid, sender, sessionId }, args) => {
        await load();
        const id = String(args || "").trim();
        const row = rows.find((item) => item.id === id && item.owner === ownerKey(sender, sessionId) && item.status === "pending");
        if (!row) return reply(sock, jid, "Pending reminder not found. Use !reminders to see your IDs.");
        row.status = "cancelled";
        row.cancelledAt = new Date().toISOString();
        await persist();
        return reply(sock, jid, "Reminder cancelled: " + id);
      },
    },
  ],
};
