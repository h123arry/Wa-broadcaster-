import { downloadContentFromMessage } from "@whiskeysockets/baileys";
import { spinText } from "./broadcastManager.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

function unwrapMessage(msg) {
  let m = msg?.message;
  while (
    m?.ephemeralMessage?.message ||
    m?.viewOnceMessage?.message ||
    m?.viewOnceMessageV2?.message
  ) {
    m =
      m.ephemeralMessage?.message ||
      m.viewOnceMessage?.message ||
      m.viewOnceMessageV2?.message;
  }
  return m;
}

async function streamToBuffer(mediaMsg, type) {
  const stream = await downloadContentFromMessage(mediaMsg, type);
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function extractCastPayload(msg, inlineText = "") {
  const m = unwrapMessage(msg);
  if (!m) return null;

  const quoted = m.extendedTextMessage?.contextInfo?.quotedMessage;
  const candidates = [m, quoted].filter(Boolean);

  for (const candidate of candidates) {
    if (candidate.imageMessage) {
      const buffer = await streamToBuffer(candidate.imageMessage, "image");
      const caption = (inlineText || candidate.imageMessage.caption || "").trim();
      return {
        kind: "image",
        buffer,
        caption,
        mimetype: candidate.imageMessage.mimetype || "image/jpeg",
      };
    }

    if (candidate.videoMessage) {
      const buffer = await streamToBuffer(candidate.videoMessage, "video");
      const caption = (inlineText || candidate.videoMessage.caption || "").trim();
      return {
        kind: "video",
        buffer,
        caption,
        mimetype: candidate.videoMessage.mimetype || "video/mp4",
      };
    }
  }

  const text = (
    inlineText ||
    m.conversation ||
    m.extendedTextMessage?.text ||
    quoted?.conversation ||
    quoted?.extendedTextMessage?.text ||
    ""
  ).trim();

  if (text) {
    return { kind: "text", text };
  }

  return null;
}

function buildSpunSendContent(payload, groupName = "") {
  if (payload.kind === "image") {
    return {
      image: payload.buffer,
      caption: payload.caption ? spinText(payload.caption, { name: groupName }, "everyone") : undefined,
      mimetype: payload.mimetype,
    };
  }
  if (payload.kind === "video") {
    return {
      video: payload.buffer,
      caption: payload.caption ? spinText(payload.caption, { name: groupName }, "everyone") : undefined,
      mimetype: payload.mimetype,
    };
  }
  return { text: spinText(payload.text, { name: groupName }, "everyone") };
}

function makeBar(current, total, size = 12) {
  if (!total) return "░".repeat(size);
  const filled = Math.round((current / total) * size);
  return "█".repeat(Math.min(filled, size)) + "░".repeat(Math.max(size - filled, 0));
}

export class WhatsAppGroupCaster {
  constructor(sock, config = {}) {
    this.sock = sock;
    this.config = {
      minDelayMs: config.minDelayMs ?? 4000,
      maxDelayMs: config.maxDelayMs ?? 6000,
    };
    this.running = false;
    this.paused = false;
  }

  pause() {
    this.paused = true;
  }

  async castToOneGroup(groupJid, payload) {
    const content = buildSpunSendContent(payload, "");
    await this.sock.sendMessage(groupJid, content);
    return { jid: groupJid, kind: payload.kind };
  }

  async castToGroups(payload, { onlyUnlocked = false } = {}, onProgress = async () => {}) {
    if (this.running) {
      await onProgress("⚠️ Group broadcast is already running.");
      return;
    }

    this.running = true;
    this.paused = false;

    try {
      const groupsObj = await this.sock.groupFetchAllParticipating();
      let groups = Object.values(groupsObj || {}).filter((g) => g?.id?.endsWith("@g.us"));
      const totalJoined = groups.length;

      if (onlyUnlocked) {
        groups = groups.filter((g) => !g.announce);
      }

      const total = groups.length;
      if (!total) {
        await onProgress(
          onlyUnlocked
            ? `⚠️ None of your ${totalJoined} groups are open/unlocked right now.`
            : "⚠️ No groups found on your account."
        );
        return;
      }

      let sent = 0;
      let failed = 0;
      const modeTitle = onlyUnlocked ? "OPEN GROUPS ONLY" : "ALL GROUPS";

      await onProgress(
        `📢 *GROUP BROADCAST (${modeTitle} • ${payload.kind.toUpperCase()})*\n` +
          `[${makeBar(0, total)}] *0%*\n` +
          `• Target Groups: *${total}*${onlyUnlocked ? ` (of ${totalJoined} total)` : ""}`
      );

      for (let i = 0; i < total; i++) {
        if (this.paused) {
          await onProgress(
            `⏸️ *GROUP BROADCAST PAUSED*\n• Sent: *${sent}* / ${total} | Failed: *${failed}*`
          );
          return;
        }

        const g = groups[i];
        try {
          const content = buildSpunSendContent(payload, g.subject || "");
          await this.sock.sendMessage(g.id, content);
          sent += 1;
        } catch (err) {
          failed += 1;
          console.error(`[GCAST ERROR] ${g.id}:`, err?.message || err);
        }

        const processed = i + 1;
        const pct = Math.round((processed / total) * 100);
        const waitMs = rand(this.config.minDelayMs, this.config.maxDelayMs);
        const waitSec = (waitMs / 1000).toFixed(1);

        await onProgress(
          `📢 *GROUP BROADCAST LIVE (${modeTitle})*\n` +
            `[${makeBar(processed, total)}] *${pct}%*\n` +
            `• Sent: *${sent}* | Failed: *${failed}* | Total: *${total}*\n` +
            `• Last Group: _${g.subject || g.id}_\n` +
            `_Next group in ${waitSec}s..._`
        );

        if (processed < total) {
          await sleep(waitMs);
        }
      }

      await onProgress(
        `✅ *GROUP BROADCAST COMPLETE (${modeTitle})*\n` +
          `• Sent: *${sent}* / ${total}\n` +
          `• Failed: *${failed}*`
      );
    } finally {
      this.running = false;
    }
  }
}
