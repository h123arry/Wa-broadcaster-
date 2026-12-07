import { generateWAMessageFromContent } from "@whiskeysockets/baileys";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

function normalizeGroupJid(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  return s.endsWith("@g.us") ? s : `${s}@g.us`;
}

function makeBar(current, total, size = 12) {
  if (!total) return "░".repeat(size);
  const filled = Math.round((current / total) * size);
  return "█".repeat(Math.min(filled, size)) + "░".repeat(Math.max(size - filled, 0));
}

export class BaileysGroupStatusManager {
  constructor(sock, config = {}) {
    this.sock = sock;
    this.config = {
      minDelayMs: config.minDelayMs ?? 4000,
      maxDelayMs: config.maxDelayMs ?? 6000,
      backgroundColor: config.backgroundColor ?? "#7138FF",
    };
    this.running = false;
  }

  async postStatusToGroup(groupJid, text) {
    // 1. Try direct groupStatusMessage content if supported by runtime build
    try {
      await this.sock.sendMessage(groupJid, {
        groupStatusMessage: {
          text,
          backgroundColor: this.config.backgroundColor,
        },
      });
      return { ok: true, mode: "groupStatusMessage" };
    } catch (firstErr) {
      // 2. Try relayMessage with groupStatusMessageProto structure
      try {
        if (this.sock.user?.id && typeof this.sock.relayMessage === "function") {
          const contentMsg = generateWAMessageFromContent(
            groupJid,
            {
              groupStatusMessageV2: {
                message: {
                  extendedTextMessage: {
                    text,
                  },
                },
              },
            },
            { userJid: this.sock.user.id }
          );
          await this.sock.relayMessage(groupJid, contentMsg.message, {
            messageId: contentMsg.key.id,
          });
          return { ok: true, mode: "groupStatusRelay" };
        }
      } catch {
        // Fall through to standard group text
      }

      // 3. Reliable fallback so the group still receives the message
      await this.sock.sendMessage(groupJid, { text });
      return {
        ok: true,
        mode: "fallback_text",
        reason: firstErr?.message || "groupStatusMessage unsupported on this build",
      };
    }
  }

  async sendToOneGroup(rawGroupJid, text) {
    const jid = normalizeGroupJid(rawGroupJid);
    if (!jid) throw new Error("Invalid group JID.");
    const res = await this.postStatusToGroup(jid, text);
    return { jid, ...res };
  }

  async sendToAllGroups(text, onProgress = async () => {}) {
    if (this.running) {
      await onProgress("⚠️ Group status broadcast is already running.");
      return;
    }

    this.running = true;
    try {
      const groupsObj = await this.sock.groupFetchAllParticipating();
      const groups = Object.values(groupsObj || {}).filter((g) => g?.id?.endsWith("@g.us"));
      const total = groups.length;

      if (!total) {
        await onProgress("⚠️ No joined groups found.");
        return;
      }

      let done = 0;
      let failed = 0;

      await onProgress(
        `🟢 *ALL-GROUPS STATUS STARTED*\n` +
          `[${makeBar(0, total)}] *0%*\n` +
          `Groups found: *${total}*`
      );

      for (const group of groups) {
        const subject = group.subject || group.id;
        try {
          await this.postStatusToGroup(group.id, text);
          done += 1;
        } catch (err) {
          failed += 1;
          console.error(`[GS ERROR] ${group.id}:`, err?.message || err);
        }

        const processed = done + failed;
        const pct = Math.round((processed / total) * 100);
        const waitMs = rand(this.config.minDelayMs, this.config.maxDelayMs);
        const waitSec = (waitMs / 1000).toFixed(1);

        await onProgress(
          `🟢 *ALL-GROUPS STATUS LIVE*\n` +
            `[${makeBar(processed, total)}] *${pct}%*\n` +
            `• Posted: *${done}* | Failed: *${failed}* | Total: *${total}*\n` +
            `• Last Group: _${subject}_\n` +
            `_Next group in ${waitSec}s..._`
        );

        if (processed < total) {
          await sleep(waitMs);
        }
      }

      await onProgress(
        `✅ *ALL-GROUPS STATUS COMPLETE*\n` +
          `• Posted: *${done}* / ${total}\n` +
          `• Failed: *${failed}*`
      );
    } finally {
      this.running = false;
    }
  }
}
