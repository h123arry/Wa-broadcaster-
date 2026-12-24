import { generateWAMessageFromContent } from "@whiskeysockets/baileys";

function normalizeGroupJid(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  return s.endsWith("@g.us") ? s : `${s}@g.us`;
}

function makeBar(current, total, size = 12) {
  const filled = total ? Math.round((current / total) * size) : 0;
  return "█".repeat(Math.min(filled, size)) + "░".repeat(Math.max(size - filled, 0));
}

export class BaileysGroupStatusManager {
  constructor(sock, config = {}) {
    this.sock = sock;
    this.config = {
      concurrency: Math.max(1, Math.min(5, Number(config.concurrency ?? process.env.GROUP_STATUS_CONCURRENCY) || 3)),
      backgroundColor: config.backgroundColor ?? "#7138FF",
    };
    this.running = false;
    this.paused = false;
  }

  pause() { this.paused = true; }

  async postStatusToGroup(groupJid, text) {
    try {
      await this.sock.sendMessage(groupJid, { groupStatusMessage: { text, backgroundColor: this.config.backgroundColor } });
      return { ok: true, mode: "groupStatusMessage" };
    } catch (firstErr) {
      try {
        if (this.sock.user?.id && typeof this.sock.relayMessage === "function") {
          const contentMsg = generateWAMessageFromContent(groupJid, { groupStatusMessageV2: { message: { extendedTextMessage: { text } } } }, { userJid: this.sock.user.id });
          await this.sock.relayMessage(groupJid, contentMsg.message, { messageId: contentMsg.key.id });
          return { ok: true, mode: "groupStatusRelay" };
        }
      } catch { /* use ordinary text fallback */ }
      await this.sock.sendMessage(groupJid, { text });
      return { ok: true, mode: "fallback_text", reason: firstErr?.message || "group status format unsupported" };
    }
  }

  async sendToOneGroup(rawGroupJid, text) {
    const jid = normalizeGroupJid(rawGroupJid);
    if (!jid) throw new Error("Invalid group JID.");
    return { jid, ...(await this.postStatusToGroup(jid, text)) };
  }

  async sendToAllGroups(text, onProgress = async () => {}) {
    if (this.running) return onProgress("⚠️ Group status broadcast is already running.");
    this.running = true;
    this.paused = false;
    try {
      const groupsObj = await this.sock.groupFetchAllParticipating();
      const groups = Object.values(groupsObj || {}).filter((g) => g?.id?.endsWith("@g.us"));
      const total = groups.length;
      if (!total) return onProgress("⚠️ No joined groups found.");
      let done = 0, failed = 0, nextIndex = 0, progressChain = Promise.resolve();
      const report = (message) => { progressChain = progressChain.then(() => onProgress(message)); return progressChain; };
      await report(`🟢 *GROUP STATUS STARTED*\n[${makeBar(0, total)}] *0%*\nGroups found: *${total}*\nDelivery workers: *${this.config.concurrency}*`);

      const worker = async () => {
        while (!this.paused) {
          const index = nextIndex++;
          if (index >= total) return;
          const group = groups[index];
          try { await this.postStatusToGroup(group.id, text); done++; }
          catch (err) { failed++; console.error(`[GS ERROR] ${group.id}:`, err?.message || err); }
          const processed = done + failed;
          await report(`🟢 *GROUP STATUS LIVE*\n[${makeBar(processed, total)}] *${Math.round((processed / total) * 100)}%*\n• Posted: *${done}* | Failed: *${failed}* | Total: *${total}*\n• Last Group: _${group.subject || group.id}_`);
        }
      };
      await Promise.all(Array.from({ length: Math.min(this.config.concurrency, total) }, () => worker()));
      if (this.paused) {
        await report(`⏸️ *GROUP STATUS PAUSED*\n• Posted: *${done}* | Failed: *${failed}* | Remaining: *${Math.max(0, total - done - failed)}*`);
        return;
      }
      await report(`✅ *GROUP STATUS COMPLETE*\n• Posted: *${done}* / ${total}\n• Failed: *${failed}*`);
    } finally { this.running = false; }
  }
}
