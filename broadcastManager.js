import fs from "node:fs/promises";
import path from "node:path";

const STATE_FILE = path.resolve("./broadcast_state.json");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

function normalizeJid(raw) {
  const str = String(raw || "").trim();
  if (!str) return null;
  if (str.includes("@")) return str;
  const digits = str.replace(/\D/g, "");
  return digits ? `${digits}@s.whatsapp.net` : null;
}

/**
 * Resolves nested spintax like "{{Hi|Hello} {name}|Hey there}" from innermost braces outward.
 * If contact.name is empty, replaces {name} with fallback ("friend") cleanly.
 */
export function spinText(template, contact = {}, nameFallback = "friend") {
  let result = String(template || "");
  const cleanName = String(contact?.name || "").trim() || nameFallback;

  // Replace {name} token first
  result = result.replace(/\{name\}/gi, cleanName);

  // Iteratively resolve innermost {a|b|c} blocks so nested spintax works
  const innerBraceRegex = /\{([^{}]+)\}/g;
  let guard = 0;
  while (innerBraceRegex.test(result) && guard < 15) {
    result = result.replace(innerBraceRegex, (_, group) => {
      const opts = group.split("|");
      return opts[rand(0, opts.length - 1)];
    });
    guard += 1;
  }

  return result.replace(/\s{2,}/g, " ").trim();
}

function makeBar(current, total, size = 12) {
  if (!total) return "░".repeat(size);
  const filled = Math.round((current / total) * size);
  return "█".repeat(Math.min(filled, size)) + "░".repeat(Math.max(size - filled, 0));
}

export class BaileysBroadcaster {
  constructor(sock, config = {}) {
    this.sock = sock;
    this.config = {
      minDelayMs: config.minDelayMs ?? 4000,
      maxDelayMs: config.maxDelayMs ?? 6000,
      batchSize: config.batchSize ?? 35,
      batchPauseMinMs: config.batchPauseMinMs ?? 60000,
      batchPauseMaxMs: config.batchPauseMaxMs ?? 120000,
      dailyCap: config.dailyCap ?? 1000,
      maxConsecutiveErrors: config.maxConsecutiveErrors ?? 8,
    };
    this.running = false;
    this.paused = false;
  }

  async loadState() {
    try {
      return JSON.parse(await fs.readFile(STATE_FILE, "utf8"));
    } catch {
      return {
        status: "idle",
        mediaType: "text",
        mediaPath: null,
        mimetype: null,
        template: "",
        dayKey: new Date().toISOString().slice(0, 10),
        sentToday: 0,
        queue: [],
      };
    }
  }

  async saveState(state) {
    await fs.writeFile(STATE_FILE, JSON.stringify(state, null, 2));
  }

  setPace(minSec, maxSec) {
    const min = Math.max(1, Number(minSec) || 4);
    const max = Math.max(min, Number(maxSec) || min);
    this.config.minDelayMs = Math.round(min * 1000);
    this.config.maxDelayMs = Math.round(max * 1000);
    return { min, max };
  }

  generatePreviews(template, sampleNames = ["David", "Sarah", ""]) {
    return sampleNames.map((name, i) => `${i + 1}. ${spinText(template, { name })}`);
  }

  async loadContacts(rawList, template, mediaSpec = null, onProgress = async () => {}) {
    await onProgress(`⏳ *Loading Queue...*\nDeduplicating ${rawList.length} contacts...`);
    const seen = new Set();
    const queue = [];

    for (const entry of rawList) {
      const raw = typeof entry === "string" ? entry : entry?.jid || entry?.phone;
      const jid = normalizeJid(raw);
      if (!jid || seen.has(jid)) continue;
      seen.add(jid);
      queue.push({
        jid,
        name: typeof entry === "object" ? entry?.name || "" : "",
        status: "pending",
        attempts: 0,
        sentAt: null,
      });
    }

    const prev = await this.loadState();
    const today = new Date().toISOString().slice(0, 10);
    const state = {
      status: "ready",
      mediaType: mediaSpec?.mediaType || "text",
      mediaPath: mediaSpec?.mediaPath || null,
      mimetype: mediaSpec?.mimetype || null,
      template: template || "",
      dayKey: today,
      sentToday: prev.dayKey === today ? prev.sentToday : 0,
      queue,
    };
    await this.saveState(state);
    return state;
  }

  async requeueFailed() {
    const state = await this.loadState();
    let count = 0;
    for (const item of state.queue || []) {
      if (item.status === "failed") {
        item.status = "pending";
        item.attempts = 0;
        count += 1;
      }
    }
    if (count > 0) state.status = "ready";
    await this.saveState(state);
    return count;
  }

  async resetQueue() {
    const prev = await this.loadState();
    const state = {
      status: "idle",
      mediaType: "text",
      mediaPath: null,
      mimetype: null,
      template: "",
      dayKey: prev.dayKey || new Date().toISOString().slice(0, 10),
      sentToday: prev.sentToday || 0,
      queue: [],
    };
    await this.saveState(state);
    return state;
  }

  pause() {
    this.paused = true;
  }

  formatDashboard(state, extraNote = "") {
    const total = state.queue.length;
    const sent = state.queue.filter((x) => x.status === "sent").length;
    const failed = state.queue.filter((x) => x.status === "failed").length;
    const skipped = state.queue.filter((x) => x.status === "skipped_unregistered").length;
    const done = sent + failed + skipped;
    const pending = total - done;
    const pct = total ? Math.round((done / total) * 100) : 0;
    const modeLabel = (state.mediaType || "text").toUpperCase();

    return [
      `📡 *LIVE BROADCAST MONITOR (${modeLabel})*`,
      `Status: *${state.status.toUpperCase()}*`,
      `[${makeBar(done, total)}] *${pct}%*`,
      ``,
      `✅ Sent: *${sent}* / ${total}`,
      `⏳ Pending: *${pending}*`,
      `❌ Failed: *${failed}* | 🚫 Invalid: *${skipped}*`,
      `📅 Sent Today: *${state.sentToday}* / ${this.config.dailyCap}`,
      extraNote ? `\n_${extraNote}_` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  async start(onUpdate = async () => {}) {
    if (this.running) {
      await onUpdate("⚠️ Broadcast is already running.");
      return;
    }

    this.running = true;
    this.paused = false;

    try {
      const state = await this.loadState();
      const hasPending = state.queue.some((x) => x.status === "pending");
      if (!state.queue.length || !hasPending) {
        this.running = false;
        await onUpdate("⚠️ Nothing queued to send. Run *.bcscan* then *.bcload <message>* first.");
        return;
      }

      let mediaBuffer = null;
      if (state.mediaType === "image" || state.mediaType === "video") {
        if (!state.mediaPath) {
          this.running = false;
          await onUpdate("❌ Media file path missing in queue state. Reload with *.bcload*.");
          return;
        }
        mediaBuffer = await fs.readFile(state.mediaPath);
      }

      state.status = "running";
      await this.saveState(state);
      const paceMin = (this.config.minDelayMs / 1000).toFixed(1);
      const paceMax = (this.config.maxDelayMs / 1000).toFixed(1);
      await onUpdate(this.formatDashboard(state, `Starting ${state.mediaType} queue (${paceMin}–${paceMax}s)...`));

      let consecutiveErrors = 0;
      let batchCount = 0;

      for (const item of state.queue) {
        if (this.paused) {
          state.status = "paused";
          await this.saveState(state);
          await onUpdate(this.formatDashboard(state, "⏸️ Paused. Send *.bcstart* to resume."));
          return;
        }

        const today = new Date().toISOString().slice(0, 10);
        if (state.dayKey !== today) {
          state.dayKey = today;
          state.sentToday = 0;
        }

        if (item.status !== "pending") continue;

        if (state.sentToday >= this.config.dailyCap) {
          state.status = "daily_cap_reached";
          await this.saveState(state);
          await onUpdate(this.formatDashboard(state, "🛑 Daily cap reached."));
          return;
        }

        if (consecutiveErrors >= this.config.maxConsecutiveErrors) {
          state.status = "halted_errors";
          await this.saveState(state);
          await onUpdate(this.formatDashboard(state, "⚠️ Halted after consecutive errors."));
          return;
        }

        try {
          let targetJid = item.jid;
          if (targetJid.endsWith("@s.whatsapp.net")) {
            const [exists] = await this.sock.onWhatsApp(targetJid);
            if (!exists?.exists) {
              item.status = "skipped_unregistered";
              await this.saveState(state);
              continue;
            }
            if (exists.jid) targetJid = exists.jid;
          }

          const finalCaptionOrText = state.template ? spinText(state.template, item) : "";

          if (state.mediaType === "image" && mediaBuffer) {
            await this.sock.sendMessage(targetJid, {
              image: mediaBuffer,
              caption: finalCaptionOrText || undefined,
              mimetype: state.mimetype || "image/jpeg",
            });
          } else if (state.mediaType === "video" && mediaBuffer) {
            await this.sock.sendMessage(targetJid, {
              video: mediaBuffer,
              caption: finalCaptionOrText || undefined,
              mimetype: state.mimetype || "video/mp4",
            });
          } else {
            await this.sock.sendMessage(targetJid, { text: finalCaptionOrText });
          }

          item.status = "sent";
          item.sentAt = new Date().toISOString();
          state.sentToday += 1;
          batchCount += 1;
          consecutiveErrors = 0;
          await this.saveState(state);
        } catch (err) {
          item.attempts += 1;
          consecutiveErrors += 1;
          if (item.attempts >= 3) item.status = "failed";
          await this.saveState(state);
          console.error(`[BC ERROR] ${item.jid}:`, err?.message || err);
        }

        const remainingPending = state.queue.filter((x) => x.status === "pending").length;
        if (remainingPending === 0) break;

        if (batchCount > 0 && batchCount % this.config.batchSize === 0) {
          const cooldown = rand(this.config.batchPauseMinMs, this.config.batchPauseMaxMs);
          const secs = Math.round(cooldown / 1000);
          await onUpdate(this.formatDashboard(state, `🧊 Batch cooldown: ${secs}s...`));
          await sleep(cooldown);
        } else {
          const delay = rand(this.config.minDelayMs, this.config.maxDelayMs);
          const secs = (delay / 1000).toFixed(1);
          await onUpdate(this.formatDashboard(state, `Next message in ${secs}s...`));
          await sleep(delay);
        }
      }

      state.status = "completed";
      await this.saveState(state);
      await onUpdate(this.formatDashboard(state, "✅ Broadcast finished!"));
    } finally {
      this.running = false;
    }
  }

  async getStats() {
    const state = await this.loadState();
    return this.formatDashboard(state);
  }
}
