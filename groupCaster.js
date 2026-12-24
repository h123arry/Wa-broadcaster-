import { downloadContentFromMessage } from "@whiskeysockets/baileys";
import { spinText } from "./broadcastManager.js";

function unwrapMessage(msg) {
  let m = msg?.message;
  while (m?.ephemeralMessage?.message || m?.viewOnceMessage?.message || m?.viewOnceMessageV2?.message) {
    m = m.ephemeralMessage?.message || m.viewOnceMessage?.message || m.viewOnceMessageV2?.message;
  }
  return m;
}

async function streamToBuffer(mediaMsg, type) {
  const stream = await downloadContentFromMessage(mediaMsg, type);
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

export async function extractCastPayload(msg, inlineText = "") {
  const m = unwrapMessage(msg);
  if (!m) return null;
  const quoted = m.extendedTextMessage?.contextInfo?.quotedMessage;
  for (const candidate of [m, quoted].filter(Boolean)) {
    if (candidate.imageMessage) {
      const buffer = await streamToBuffer(candidate.imageMessage, "image");
      return { kind: "image", buffer, caption: (inlineText || candidate.imageMessage.caption || "").trim(), mimetype: candidate.imageMessage.mimetype || "image/jpeg" };
    }
    if (candidate.videoMessage) {
      const buffer = await streamToBuffer(candidate.videoMessage, "video");
      return { kind: "video", buffer, caption: (inlineText || candidate.videoMessage.caption || "").trim(), mimetype: candidate.videoMessage.mimetype || "video/mp4" };
    }
  }
  const text = (inlineText || m.conversation || m.extendedTextMessage?.text || quoted?.conversation || quoted?.extendedTextMessage?.text || "").trim();
  return text ? { kind: "text", text } : null;
}

function buildSpunSendContent(payload, groupName = "") {
  if (payload.kind === "image") return { image: payload.buffer, caption: payload.caption ? spinText(payload.caption, { name: groupName }, "everyone") : undefined, mimetype: payload.mimetype };
  if (payload.kind === "video") return { video: payload.buffer, caption: payload.caption ? spinText(payload.caption, { name: groupName }, "everyone") : undefined, mimetype: payload.mimetype };
  return { text: spinText(payload.text, { name: groupName }, "everyone") };
}

function makeBar(current, total, size = 12) {
  const filled = total ? Math.round((current / total) * size) : 0;
  return "█".repeat(Math.min(filled, size)) + "░".repeat(Math.max(size - filled, 0));
}

export class WhatsAppGroupCaster {
  constructor(sock, config = {}) {
    this.sock = sock;
    this.config = { concurrency: Math.max(1, Math.min(5, Number(config.concurrency ?? process.env.GROUP_BROADCAST_CONCURRENCY) || 3)) };
    this.running = false;
    this.paused = false;
  }

  pause() { this.paused = true; }

  async castToOneGroup(groupJid, payload) {
    await this.sock.sendMessage(groupJid, buildSpunSendContent(payload, ""));
    return { jid: groupJid, kind: payload.kind };
  }

  async castToGroups(payload, { onlyUnlocked = false } = {}, onProgress = async () => {}) {
    if (this.running) return onProgress("⚠️ Group broadcast is already running.");
    this.running = true;
    this.paused = false;
    try {
      const groupsObj = await this.sock.groupFetchAllParticipating();
      let groups = Object.values(groupsObj || {}).filter((g) => g?.id?.endsWith("@g.us"));
      const totalJoined = groups.length;
      if (onlyUnlocked) groups = groups.filter((g) => !g.announce);
      const total = groups.length;
      if (!total) return onProgress(onlyUnlocked ? `⚠️ None of your ${totalJoined} groups are open/unlocked right now.` : "⚠️ No groups found on your account.");

      let sent = 0, failed = 0, nextIndex = 0, progressChain = Promise.resolve();
      const modeTitle = onlyUnlocked ? "OPEN GROUPS ONLY" : "APPROVED GROUPS";
      const report = (message) => { progressChain = progressChain.then(() => onProgress(message)); return progressChain; };
      await report(`📢 *GROUP BROADCAST (${modeTitle} • ${payload.kind.toUpperCase()})*\n[${makeBar(0, total)}] *0%*\n• Target Groups: *${total}*\n• Delivery workers: *${this.config.concurrency}*`);

      const worker = async () => {
        while (!this.paused) {
          const index = nextIndex++;
          if (index >= total) return;
          const group = groups[index];
          try {
            await this.sock.sendMessage(group.id, buildSpunSendContent(payload, group.subject || ""));
            sent++;
          } catch (err) {
            failed++;
            console.error(`[GCAST ERROR] ${group.id}:`, err?.message || err);
          }
          const processed = sent + failed;
          const pct = Math.round((processed / total) * 100);
          await report(`📢 *GROUP BROADCAST LIVE (${modeTitle})*\n[${makeBar(processed, total)}] *${pct}%*\n• Sent: *${sent}* | Failed: *${failed}* | Total: *${total}*\n• Last Group: _${group.subject || group.id}_\n• Active workers: *${this.config.concurrency}*`);
        }
      };

      await Promise.all(Array.from({ length: Math.min(this.config.concurrency, total) }, () => worker()));
      if (this.paused) {
        await report(`⏸️ *GROUP BROADCAST PAUSED*\n• Sent: *${sent}* | Failed: *${failed}* | Remaining: *${Math.max(0, total - sent - failed)}*`);
        return;
      }
      await report(`✅ *GROUP BROADCAST COMPLETE (${modeTitle})*\n• Sent: *${sent}* / ${total}\n• Failed: *${failed}*`);
    } finally {
      this.running = false;
    }
  }
}
