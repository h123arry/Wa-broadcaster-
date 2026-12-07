import fs from "node:fs/promises";
import path from "node:path";

const CONTACTS_FILE = path.resolve("./contacts.json");

function isTargetJid(jid) {
  if (typeof jid !== "string") return false;
  if (jid.endsWith("@g.us") || jid.endsWith("@newsletter") || jid === "status@broadcast") {
    return false;
  }
  return jid.endsWith("@s.whatsapp.net") || jid.endsWith("@lid");
}

export class WhatsAppContactScanner {
  constructor() {
    this.map = new Map();
  }

  async init() {
    try {
      const saved = JSON.parse(await fs.readFile(CONTACTS_FILE, "utf8"));
      if (Array.isArray(saved)) {
        for (const item of saved) {
          if (item?.jid) this.map.set(item.jid, item);
        }
      }
    } catch {
      // Fresh start
    }
  }

  add(jid, name = "") {
    if (!isTargetJid(jid)) return;
    const existing = this.map.get(jid);
    const cleanName = String(name || "").trim();
    if (!existing) {
      this.map.set(jid, { jid, name: cleanName });
    } else if (!existing.name && cleanName) {
      this.map.set(jid, { jid, name: cleanName });
    }
  }

  attach(sock) {
    sock.ev.on("messaging-history.set", ({ contacts = [], chats = [] }) => {
      for (const c of contacts) {
        this.add(c.id || c.jid, c.name || c.notify || c.verifiedName || "");
      }
      for (const chat of chats) {
        this.add(chat.id || chat.jid, chat.name || "");
      }
      this.save().catch(() => {});
    });

    sock.ev.on("contacts.upsert", (contacts = []) => {
      for (const c of contacts) {
        this.add(c.id || c.jid, c.name || c.notify || c.verifiedName || "");
      }
      this.save().catch(() => {});
    });

    sock.ev.on("chats.upsert", (chats = []) => {
      for (const chat of chats) {
        this.add(chat.id || chat.jid, chat.name || "");
      }
    });
  }

  async save() {
    const list = Array.from(this.map.values());
    await fs.writeFile(CONTACTS_FILE, JSON.stringify(list, null, 2));
    return list;
  }

  async scanAll(sock, onProgress = async () => {}) {
    await this.init();
    await onProgress(`🔍 *Scanning WhatsApp...*\n• Synced from chats/contacts: *${this.map.size}*\n• Fetching groups...`);

    try {
      const groups = await sock.groupFetchAllParticipating();
      const groupList = Object.values(groups || {});
      const totalGroups = groupList.length;

      for (let i = 0; i < totalGroups; i++) {
        const group = groupList[i];
        for (const p of group.participants || []) {
          // Prefer phone JID if exposed, otherwise capture ID
          const targetId = p.phoneNumber || p.id;
          this.add(targetId, "");
        }

        // Update live message every 5 groups or on the final group
        if ((i + 1) % 5 === 0 || i === totalGroups - 1) {
          await onProgress(
            `🔍 *Scanning Groups (${i + 1}/${totalGroups})*\n` +
            `• Current: _${group.subject || "Group"}_\n` +
            `• Unique Contacts Found: *${this.map.size}*`
          );
        }
      }
    } catch (err) {
      console.error("[SCAN ERROR]", err?.message || err);
    }

    return await this.save();
  }
}
