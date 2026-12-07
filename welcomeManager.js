import fs from "node:fs/promises";
import path from "node:path";

const CONFIG_FILE = path.resolve("./welcome_config.json");

function phoneFromJid(jid = "") {
  return String(jid).split("@")[0].split(":")[0];
}

export class GroupWelcomeManager {
  constructor(sock, contactMap = null) {
    this.sock = sock;
    this.contactMap = contactMap;
    this.settings = {
      enabled: true,
      tagAdmins: false,
      template:
        "Welcome to *{groupName}*, *{displayName}* (@{phone})! 🎉\n" +
        "We're now *{memberCount}* members strong.",
    };
  }

  async loadConfig() {
    try {
      const raw = JSON.parse(await fs.readFile(CONFIG_FILE, "utf8"));
      this.settings = { ...this.settings, ...raw };
    } catch {
      // Keep defaults when config file doesn't exist yet
    }
    return this.settings;
  }

  async saveConfig(patch = {}) {
    this.settings = { ...this.settings, ...patch };
    await fs.writeFile(CONFIG_FILE, JSON.stringify(this.settings, null, 2));
    return this.settings;
  }

  resolveDisplayName(jid, pushName = "") {
    const cleanPush = String(pushName || "").trim();
    if (cleanPush) return cleanPush;

    if (this.contactMap instanceof Map) {
      const entry = this.contactMap.get(jid);
      if (entry?.name?.trim()) return entry.name.trim();
    } else if (this.contactMap && typeof this.contactMap === "object") {
      const entry = this.contactMap[jid];
      if (entry?.name?.trim()) return entry.name.trim();
    }

    return phoneFromJid(jid) || "Member";
  }

  async handleParticipantsUpdate(update) {
    await this.loadConfig();
    if (!this.settings.enabled) return;
    if (update?.action !== "add") return;

    const groupJid = update.id;
    const joinedList = Array.isArray(update.participants) ? update.participants : [];
    if (!groupJid || !joinedList.length) return;

    let groupName = "this group";
    let memberCount = joinedList.length;
    let adminJids = [];

    try {
      const meta = await this.sock.groupMetadata(groupJid);
      if (meta?.subject) groupName = meta.subject;
      if (Array.isArray(meta?.participants)) {
        memberCount = meta.participants.length;
        adminJids = meta.participants
          .filter((p) => p.admin === "admin" || p.admin === "superadmin")
          .map((p) => p.id);
      }
    } catch {
      // Fall back to basic values if metadata fetch fails
    }

    for (const userJid of joinedList) {
      const displayName = this.resolveDisplayName(userJid);
      const phone = phoneFromJid(userJid);

      const text = this.settings.template
        .replace(/\{displayName\}/gi, displayName)
        .replace(/\{name\}/gi, displayName)
        .replace(/\{phone\}/gi, phone)
        .replace(/\{groupName\}/gi, groupName)
        .replace(/\{memberCount\}/gi, String(memberCount));

      const mentions = [userJid];
      if (this.settings.tagAdmins && adminJids.length) {
        mentions.push(...adminJids);
      }

      await this.sock.sendMessage(groupJid, { text, mentions });
    }
  }
}
