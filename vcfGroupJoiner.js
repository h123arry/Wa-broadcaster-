import fs from "node:fs/promises";
import path from "node:path";

const JOIN_STATE_FILE = path.resolve("./group_join_state.json");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

function extractGroupTargetsFromVcf(vcfText) {
  const found = new Map();

  // 1. Match full WhatsApp invite links anywhere in the VCF
  const linkRegex = /(?:https?:\/\/)?(?:chat\.whatsapp\.com\/|www\.whatsapp\.com\/accept\/\?code=)([A-Za-z0-9_-]{15,40})/gi;
  let match;
  while ((match = linkRegex.exec(vcfText)) !== null) {
    const code = match[1].trim();
    const key = `code:${code}`;
    if (!found.has(key)) {
      found.set(key, { type: "invite", value: code, raw: match[0] });
    }
  }

  // 2. Match @g.us group JIDs if present in VCF fields
  const jidRegex = /([0-9]{10,20}(?:-[0-9]+)?@g\.us)/g;
  while ((match = jidRegex.exec(vcfText)) !== null) {
    const jid = match[1].trim();
    const key = `jid:${jid}`;
    if (!found.has(key)) {
      found.set(key, { type: "jid", value: jid, raw: jid });
    }
  }

  return Array.from(found.values());
}

function makeBar(current, total, size = 12) {
  if (!total) return "░".repeat(size);
  const filled = Math.round((current / total) * size);
  return "█".repeat(Math.min(filled, size)) + "░".repeat(Math.max(size - filled, 0));
}

export class VcfGroupJoiner {
  constructor(sock, config = {}) {
    this.sock = sock;
    this.config = {
      // ~2–3 groups per 5 seconds -> ~1,600 to 2,400 ms per group
      minDelayMs: config.minDelayMs ?? 1600,
      maxDelayMs: config.maxDelayMs ?? 2400,
      maxConsecutiveErrors: config.maxConsecutiveErrors ?? 8,
    };
    this.running = false;
    this.paused = false;
  }

  async loadState() {
    try {
      return JSON.parse(await fs.readFile(JOIN_STATE_FILE, "utf8"));
    } catch {
      return { status: "idle", vcfPath: "", queue: [] };
    }
  }

  async saveState(state) {
    await fs.writeFile(JOIN_STATE_FILE, JSON.stringify(state, null, 2));
  }

  async loadFromVcf(vcfFilePath) {
    const resolved = path.resolve(vcfFilePath);
    const rawText = await fs.readFile(resolved, "utf8");
    const targets = extractGroupTargetsFromVcf(rawText);

    const state = {
      status: "ready",
      vcfPath: resolved,
      queue: targets.map((t, idx) => ({
        id: idx + 1,
        type: t.type,
        value: t.value,
        status: "pending",
        attempts: 0,
        joinedAt: null,
        error: null,
      })),
    };

    await this.saveState(state);
    return state;
  }

  pause() {
    this.paused = true;
  }

  formatCard(state, extraNote = "") {
    const total = state.queue.length;
    const joined = state.queue.filter((x) => x.status === "joined").length;
    const failed = state.queue.filter((x) => x.status === "failed").length;
    const done = joined + failed;
    const pending = total - done;
    const pct = total ? Math.round((done / total) * 100) : 0;

    return [
      `👥 *VCF MASS GROUP JOINER*`,
      `Status: *${state.status.toUpperCase()}*`,
      `[${makeBar(done, total)}] *${pct}%*`,
      ``,
      `✅ Joined: *${joined}* / ${total}`,
      `⏳ Pending: *${pending}* | ❌ Failed: *${failed}*`,
      extraNote ? `\n_${extraNote}_` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  async joinOne(item) {
    if (item.type === "invite") {
      return await this.sock.groupAcceptInvite(item.value);
    }
    // Fallback if a @g.us JID is provided and socket supports joining by JID
    if (typeof this.sock.groupJoin === "function") {
      return await this.sock.groupJoin(item.value);
    }
    throw new Error("Invite code required to join group via WhatsApp");
  }

  async start(onUpdate = async () => {}) {
    if (this.running) {
      await onUpdate("⚠️ Group joiner is already running.");
      return;
    }

    this.running = true;
    this.paused = false;

    try {
      const state = await this.loadState();
      const hasPending = state.queue.some((x) => x.status === "pending");
      if (!state.queue.length || !hasPending) {
        this.running = false;
        await onUpdate("⚠️ No pending group links in queue. Reply to a *.vcf* file with *.vcfjoin* first.");
        return;
      }

      state.status = "running";
      await this.saveState(state);
      await onUpdate(this.formatCard(state, "Joining ~2–3 groups every 5s..."));

      let consecutiveErrors = 0;

      for (const item of state.queue) {
        if (this.paused) {
          state.status = "paused";
          await this.saveState(state);
          await onUpdate(this.formatCard(state, "⏸️ Paused. Send *.vcfresume* to continue."));
          return;
        }

        if (item.status !== "pending") continue;

        if (consecutiveErrors >= this.config.maxConsecutiveErrors) {
          state.status = "halted_errors";
          await this.saveState(state);
          await onUpdate(this.formatCard(state, "⚠️ Halted after repeated join errors to protect number."));
          return;
        }

        try {
          await this.joinOne(item);
          item.status = "joined";
          item.joinedAt = new Date().toISOString();
          item.error = null;
          consecutiveErrors = 0;
          await this.saveState(state);
        } catch (err) {
          item.attempts += 1;
          consecutiveErrors += 1;
          item.error = err?.message || "Join failed";
          if (item.attempts >= 2) item.status = "failed";
          await this.saveState(state);
          console.error(`[VCF JOIN ERROR] #${item.id} (${item.value}):`, item.error);
        }

        const remaining = state.queue.filter((x) => x.status === "pending").length;
        if (remaining === 0) break;

        const waitMs = rand(this.config.minDelayMs, this.config.maxDelayMs);
        const waitSec = (waitMs / 1000).toFixed(1);
        await onUpdate(this.formatCard(state, `Next group in ${waitSec}s (${remaining} left)...`));
        await sleep(waitMs);
      }

      state.status = "completed";
      await this.saveState(state);
      await onUpdate(this.formatCard(state, "✅ VCF group joining finished!"));
    } finally {
      this.running = false;
    }
  }

  async getStats() {
    const state = await this.loadState();
    return this.formatCard(state);
  }
}
