import { generateWAMessageFromContent, prepareWAMessageMedia } from "@whiskeysockets/baileys";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isDurableStateConfigured, readDurableState, writeDurableState } from "./durableStateStore.js";
import { handleCampaignStudioRoute, restoreCampaignStudio } from "./campaignStudio.js";
import { fetchLinkPreview } from "./linkPreview.js";

const campaigns = new Map();
const legacyCampaignSessions = new Set();
const campaignHistory = [];
const campaignOptOuts = new Set();
const campaignQueues = new Map();
const scheduledCampaigns = new Map();
const welcomeConfigs = new Map();
const campaignMediaBuffers = new Map();
const SCHEDULE_FILE = path.resolve(process.env.WA_SCHEDULE_FILE || "./data/scheduled-campaigns.json");
let scheduleWriteQueue = Promise.resolve();
let scheduleWriteSequence = 0;

async function persistScheduledCampaigns() {
  const write = async () => {
    const rows = [...scheduledCampaigns.values()]
      .slice(-50)
      .map(({ timer, ...item }) => {
        if (["scheduled", "starting", "needs_review"].includes(item.status) || (item.status === "started" && item.repeatEveryDays)) return item;
        return {
          scheduleId: item.scheduleId,
          sessionId: item.sessionId,
          status: item.status,
          total: item.total,
          scheduledFor: item.scheduledFor,
          createdAt: item.createdAt,
          completedAt: item.completedAt || null,
          error: item.error || null,
        };
      });
    if (isDurableStateConfigured()) {
      await writeDurableState("scheduled-campaigns-v1", rows);
      return;
    }
    await fs.mkdir(path.dirname(SCHEDULE_FILE), { recursive: true });
    const temp = `${SCHEDULE_FILE}.${process.pid}.${++scheduleWriteSequence}.tmp`;
    try {
      await fs.writeFile(temp, JSON.stringify(rows, null, 2), { encoding: "utf8", mode: 0o600 });
      await fs.rename(temp, SCHEDULE_FILE);
    } finally {
      await fs.unlink(temp).catch((error) => {
        if (error?.code !== "ENOENT") throw error;
      });
    }
  };
  const pending = scheduleWriteQueue.then(write, write);
  scheduleWriteQueue = pending.catch(() => {});
  return pending;
}

function armScheduledCampaign(item, createOrGetSession) {
  const dueAt = Date.parse(item.scheduledFor);
  const remaining = Number.isFinite(dueAt) ? Math.max(0, dueAt - Date.now()) : 0;
  const delay = Math.min(2_147_000_000, remaining);
  item.timer = setTimeout(async () => {
    if (Number.isFinite(dueAt) && dueAt > Date.now() + 1000) {
      armScheduledCampaign(item, createOrGetSession);
      return;
    }
    if (!Number.isFinite(dueAt)) {
      item.status = "needs_review";
      item.error = "Schedule has an invalid execution time and was not started.";
      await persistScheduledCampaigns().catch((error) => console.error("[SCHEDULE PERSIST]", error?.message || error));
      return;
    }
    item.status = "starting";
    try {
      await persistScheduledCampaigns();
    } catch (error) {
      item.status = "needs_review";
      item.error = "Schedule paused because its durable checkpoint could not be saved: " + String(error?.message || error).slice(0, 160);
      console.error("[SCHEDULE CHECKPOINT]", error?.message || error);
      return;
    }
    try {
      await handlePromoRoute("/campaign/start", item.payload, { sessionId: item.sessionId, createOrGetSession });
      item.status = "started";
    } catch (error) {
      const message = String(error?.message || error);
      if (item.repeatEveryDays && item.payload?.audienceTag && /No recipients remain eligible in this audience segment/i.test(message)) {
        item.runCount = Number(item.runCount || 0) + 1;
        item.lastRunAt = new Date().toISOString();
        item.status = "scheduled";
        item.scheduledFor = new Date(Date.now() + item.repeatEveryDays * 86400000).toISOString();
        await persistScheduledCampaigns().catch((saveError) => console.error("[SCHEDULE PERSIST]", saveError?.message || saveError));
        armScheduledCampaign(item, createOrGetSession);
        return;
      }
      item.status = "failed";
      item.error = message.slice(0, 300);
    }
    if (item.status === "started" && item.repeatEveryDays) {
      let waitedMs = 0;
      while (isCampaignActive(item.sessionId) && waitedMs < 12 * 60 * 60 * 1000) {
        await sleep(5000);
        waitedMs += 5000;
      }
      if (isCampaignActive(item.sessionId)) {
        item.status = "needs_review";
        item.error = "Recurring campaign paused because the previous delivery run remained active for 12 hours. Review the campaign before restarting the schedule.";
        item.completedAt = new Date().toISOString();
        await persistScheduledCampaigns().catch((error) => console.error("[SCHEDULE PERSIST]", error?.message || error));
        return;
      }
      if (item.cancelRequested || item.status === "cancelled") return;
      item.runCount = Number(item.runCount || 0) + 1;
      item.lastRunAt = new Date().toISOString();
      item.status = "scheduled";
      item.scheduledFor = new Date(Date.now() + item.repeatEveryDays * 86400000).toISOString();
      await persistScheduledCampaigns().catch((error) => console.error("[SCHEDULE PERSIST]", error?.message || error));
      armScheduledCampaign(item, createOrGetSession);
      return;
    }
    item.completedAt = new Date().toISOString();
    await persistScheduledCampaigns().catch((error) => console.error("[SCHEDULE PERSIST]", error?.message || error));
  }, delay);
  item.timer.unref?.();
}

export async function restoreScheduledCampaigns(createOrGetSession) {
  let rows = [];
  if (isDurableStateConfigured()) {
    rows = await readDurableState("scheduled-campaigns-v1", []);
  } else {
    try {
      rows = JSON.parse(await fs.readFile(SCHEDULE_FILE, "utf8"));
    } catch (error) {
      if (error?.code !== "ENOENT") {
        console.error("[SCHEDULE RESTORE]", error?.message || error);
        return;
      }
    }
  }
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row?.scheduleId || !row?.sessionId) continue;
    if (row.status === "scheduled" && !row.payload?.targets?.length) continue;
    const item = { ...row, timer: null };
    if (item.status === "scheduled") armScheduledCampaign(item, createOrGetSession);
    else if (item.status === "starting" || (item.status === "started" && item.repeatEveryDays)) {
      item.status = "needs_review";
      item.error = "The service restarted during a recurring campaign run. Review campaign history before allowing another occurrence.";
    }
    if (["scheduled", "needs_review", "started", "failed", "cancelled"].includes(item.status)) {
      scheduledCampaigns.set(item.scheduleId, item);
    }
  }
  await persistScheduledCampaigns().catch((error) => console.error("[SCHEDULE PERSIST]", error?.message || error));
  let campaignRows = [];
  if (isDurableStateConfigured()) {
    const savedCampaignState = await readDurableState("campaign-state-v1", []);
    campaignRows = Array.isArray(savedCampaignState) ? savedCampaignState : (savedCampaignState?.campaigns || []);
    for (const row of Array.isArray(savedCampaignState?.history) ? savedCampaignState.history : []) campaignHistory.push(row);
    for (const key of Array.isArray(savedCampaignState?.optOuts) ? savedCampaignState.optOuts : []) campaignOptOuts.add(String(key));
    for (const [sessionId, jobs] of Array.isArray(savedCampaignState?.queues) ? savedCampaignState.queues : []) {
      if (!sessionId || !Array.isArray(jobs)) continue;
      campaignQueues.set(String(sessionId), jobs.filter((job) => job?.payload && Array.isArray(job.payload.targets) && !job.payload.mediaBase64).slice(0, 20));
    }
  }
  await restoreCampaignStudio().catch((error) => console.error("[CAMPAIGN STUDIO RESTORE]", error?.message || error));
  for (const row of Array.isArray(campaignRows) ? campaignRows : []) {
    if (!row?.sessionId) continue;
    const state = { ...row, sentJids: Array.isArray(row.sentJids) ? row.sentJids : [] };
    if (["running", "paused"].includes(state.status)) {
      state.status = "interrupted";
      state.interruptedAt = new Date().toISOString();
      state.uncertainRecipient = state.inFlightJid || null;
      state.inFlightJid = null;
      state.lastNotice = state.uncertainRecipient
        ? "Service restarted during delivery to one recipient. Its outcome is uncertain and it will not be retried automatically."
        : "Service restarted during campaign. Review delivery history before starting another campaign.";
    }
    campaigns.set(state.sessionId, state);
  }
}

function applySpintax(text) {
  let out = String(text || "");
  const regex = /\{([^{}]+)\}/g;
  while (regex.test(out)) {
    out = out.replace(regex, (_, choices) => {
      const parts = choices.split("|");
      return parts[Math.floor(Math.random() * parts.length)] || "";
    });
  }
  return out;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function buildNativeLinkPreview(sock, text, scrapedPreview) {
  const match = String(text || "").match(/https?:\/\/[^\s<>"']+/i);
  if (!match) return null;
  const matchedText = match[0].replace(/[),.!?;]+$/, "");
  const invite = matchedText.match(/^https?:\/\/chat\.whatsapp\.com\/([A-Za-z0-9]{15,})/i);
  let title = scrapedPreview?.title || "";
  let description = scrapedPreview?.description || "";
  let thumbnailSource = scrapedPreview?.imageUrl || null;
  if (invite && typeof sock.groupGetInviteInfo === "function") {
    try {
      const info = await sock.groupGetInviteInfo(invite[1]);
      title = String(info?.subject || title || "WhatsApp group");
      description = Number(info?.size) > 0 ? "👥 Members: " + Number(info.size) : description;
      if (info?.id && typeof sock.profilePictureUrl === "function") {
        thumbnailSource = await sock.profilePictureUrl(info.id, "image").catch(() => thumbnailSource);
      }
    } catch (error) {
      console.warn("[GROUP INVITE PREVIEW] WhatsApp metadata lookup failed:", error?.message || error);
    }
  }
  const nativePreview = {
    "canonical-url": scrapedPreview?.url || matchedText,
    "matched-text": matchedText,
    title: title || new URL(matchedText).hostname,
    description: description || "",
    previewType: 0,
  };
  try {
    let mediaInput = null;
    if (thumbnailSource) mediaInput = { image: { url: thumbnailSource } };
    else if (scrapedPreview?.imageBase64) mediaInput = { image: Buffer.from(scrapedPreview.imageBase64, "base64") };
    if (mediaInput && typeof sock.waUploadToServer === "function") {
      const prepared = await prepareWAMessageMedia(mediaInput, { upload: sock.waUploadToServer, mediaTypeOverride: "thumbnail-link" });
      const imageMessage = prepared?.imageMessage;
      if (imageMessage?.jpegThumbnail) nativePreview.jpegThumbnail = Buffer.from(imageMessage.jpegThumbnail);
      if (imageMessage) nativePreview.highQualityThumbnail = imageMessage;
    }
  } catch (error) {
    console.warn("[LINK PREVIEW] Thumbnail preparation failed; sending a text link card:", error?.message || error);
  }
  return nativePreview;
}

function classifyDeliveryError(error) {
  const message = String(error?.message || error || "").toLowerCase();
  if (/rate.?limit|429|too many|throttl/.test(message)) return "rate_limited";
  if (/not.?participant|forbidden|not authorized|permission|admin/.test(message)) return "permission";
  if (/invalid.*(jid|number|recipient)|jid.*invalid|not found|does not exist/.test(message)) return "invalid_recipient";
  if (/timeout|timed out|network|socket|connection|econn|enotfound/.test(message)) return "connection";
  return "other";
}

export function attachPromoWelcome(sock, sessionId) {
  if (!sock || sock.__promoWelcomeAttached) return;
  sock.__promoWelcomeAttached = true;

  sock.ev.on("group-participants.update", async (update) => {
    try {
      if (update.action !== "add") return;
      const cfg = welcomeConfigs.get(`${sessionId}:${update.id}`) || welcomeConfigs.get(`${sessionId}:ALL`);
      if (!cfg || !cfg.enabled || !cfg.text) return;

      for (const participant of update.participants || []) {
        const mentionTag = `@${String(participant).split("@")[0]}`;
        const body = applySpintax(cfg.text).replace(/\{user\}/gi, mentionTag);
        await sock.sendMessage(update.id, {
          text: body,
          mentions: [participant],
        });
        await sleep(1200);
      }
    } catch (err) {
      console.error(`[${sessionId}] Welcome error:`, err?.message || err);
    }
  });
}

async function persistCampaigns() {
  if (!isDurableStateConfigured()) return false;
  const rows = [...campaigns.values()].map((state) => ({ ...state }));
  const history = campaignHistory.slice(-50).map((item) => ({
    sessionId: item.sessionId,
    status: item.status,
    total: item.total,
    requestedTotal: item.requestedTotal ?? item.total,
    sent: item.sent,
    failed: item.failed,
    suppressed: item.suppressed || 0,
    skippedOptOut: item.skippedOptOut || 0,
    mediaType: item.mediaType || "text",
    startedAt: item.startedAt,
    completedAt: item.completedAt,
    errorSummary: { ...(item.errorSummary || {}) },
    retryableFailures: (item.errors || []).filter((error) => error.retryable !== false).length,
    uncertainFailures: (item.errors || []).filter((error) => error.retryable === false).length,
  }));
  await writeDurableState("campaign-state-v1", {
    campaigns: rows,
    history,
    optOuts: [...campaignOptOuts],
    queues: [...campaignQueues.entries()],
  });
  return true;
}

async function changeCampaignStatus(state, nextStatus) {
  const previousStatus = state.status;
  state.status = nextStatus;
  try {
    await persistCampaigns();
  } catch (error) {
    state.status = previousStatus;
    throw new Error("Campaign status was not changed because its checkpoint could not be saved: " + String(error?.message || error).slice(0, 180));
  }
  return state.status;
}

export function isCampaignActive(sessionId) {
  return legacyCampaignSessions.has(String(sessionId)) ||
    ["running", "paused"].includes(campaigns.get(String(sessionId))?.status);
}

export function assertSessionNotCampaignActive(sessionId, action = "modify this WhatsApp session") {
  if (isCampaignActive(sessionId)) {
    throw new Error(`Cannot ${action} while a campaign is active for this WhatsApp session. Stop or finish the campaign first.`);
  }
  return true;
}

export function setLegacyCampaignActive(sessionId, active) {
  if (active) legacyCampaignSessions.add(String(sessionId));
  else legacyCampaignSessions.delete(String(sessionId));
}

export function isCampaignOptedOut(sessionId, jid) {
  return campaignOptOuts.has(String(sessionId) + ":" + String(jid));
}

export function getCampaignSnapshot(sessionId) {
  const st = campaigns.get(sessionId);
  if (!st) return {
    sessionId, status: "idle", sent: 0, failed: 0, total: 0, remaining: 0,
    progressPercent: 0, successRate: 0, errorSummary: {},
    persistence: isDurableStateConfigured() ? "durable" : "volatile",
  };
  const processed = st.sent + st.failed + Number(st.skippedOptOut || 0);
  return {
    sessionId,
    status: st.status,
    mediaType: st.mediaType || "text",
    persistence: isDurableStateConfigured() ? "durable" : "volatile",
    sent: st.sent,
    failed: st.failed,
    total: st.total,
    remaining: Math.max(0, st.total - st.index),
    processed,
    progressPercent: st.total ? Math.round((processed / st.total) * 100) : 0,
    successRate: st.sent + st.failed ? Math.round((st.sent / (st.sent + st.failed)) * 100) : 0,
    startedAt: st.startedAt,
    completedAt: st.completedAt,
    requestedTotal: st.requestedTotal ?? st.total,
    suppressed: st.suppressed || 0,
    skippedOptOut: st.skippedOptOut || 0,
    errorSummary: { ...(st.errorSummary || {}) },
    recentErrors: (st.errors || []).slice(-5),
    uncertainRecipient: st.uncertainRecipient || null,
    lastError: st.lastError || null,
    retryableFailures: (st.errors || []).filter((item) => item.retryable !== false).length,
    uncertainFailures: (st.errors || []).filter((item) => item.retryable === false).length,
  };
}

async function startNextQueuedCampaign(sessionId, createOrGetSession, force = false) {
  const queue = campaignQueues.get(String(sessionId)) || [];
  if (!queue.length) return null;
  if (isCampaignActive(sessionId)) return { blocked: true, reason: "A campaign is still active." };
  const previous = campaigns.get(String(sessionId));
  if (!force && ["rate_limited", "checkpoint_failed", "interrupted"].includes(previous?.status)) return { blocked: true, reason: "The previous campaign needs review before the queue can continue." };
  const next = queue.shift();
  campaignQueues.set(String(sessionId), queue);
  try {
    await persistCampaigns();
  } catch (error) {
    queue.unshift(next);
    campaignQueues.set(String(sessionId), queue);
    throw error;
  }
  try {
    const result = await handlePromoRoute("/campaign/start", next.payload, { sessionId, createOrGetSession });
    return { ok: true, jobId: next.id, result };
  } catch (error) {
    next.status = "failed";
    next.error = String(error?.message || error).slice(0, 240);
    next.failedAt = new Date().toISOString();
    await persistCampaigns().catch((saveError) => console.error("[CAMPAIGN QUEUE SAVE]", saveError?.message || saveError));
    return { ok: false, jobId: next.id, error: next.error };
  }
}

export async function handlePromoRoute(reqUrl, payload, { sessionId, createOrGetSession }) {
  if (reqUrl.startsWith("/studio/")) {
    return handleCampaignStudioRoute(reqUrl, payload, {
      sessionId,
      isOptedOut: (jid) => isCampaignOptedOut(sessionId, jid),
    });
  }
  if (reqUrl === "/groups/filter") {
    const entry = await createOrGetSession(sessionId, { autoPromptCli: false });
    if (!entry.sock?.user) throw new Error(`Session '${sessionId}' not connected`);
    const raw = await entry.sock.groupFetchAllParticipating();
    const keyword = String(payload.keyword || "").toLowerCase().trim();
    const minSize = Number(payload.minSize || 0);
    const maxSize = Number(payload.maxSize || 999999);

    const groups = Object.values(raw || {})
      .map((g) => ({
        id: g.id,
        subject: g.subject || "",
        size: g.participants?.length || 0,
      }))
      .filter((g) => {
        if (keyword && !g.subject.toLowerCase().includes(keyword)) return false;
        if (g.size < minSize || g.size > maxSize) return false;
        return true;
      });

    return { ok: true, sessionId, count: groups.length, groups };
  }

  if (reqUrl === "/campaign/optout" || reqUrl === "/campaign/optin") {
    const target = String(payload.target || "").trim();
    if (!/^[0-9-]{5,40}@(s\.whatsapp\.net|g\.us)$/.test(target)) throw new Error("Opt-out target must be a valid WhatsApp phone or group JID.");
    const key = sessionId + ":" + target;
    const wasOptedOut = campaignOptOuts.has(key);
    if (reqUrl === "/campaign/optout") campaignOptOuts.add(key);
    else {
      const consentSource = String(payload.consentSource || "").trim();
      if (!consentSource) throw new Error("Renewed opt-in requires a consent source. Use /optin <phone> | <renewed consent source>.");
      const consentRecord = await handleCampaignStudioRoute("/studio/audience/renew-consent", { jid: target, consentSource }, {
        sessionId, isOptedOut: (jid) => isCampaignOptedOut(sessionId, jid),
      });
      if (!consentRecord?.recorded) throw new Error("Add this recipient to the consent-managed audience with renewed opt-in evidence before removing the suppression.");
      campaignOptOuts.delete(key);
    }
    try {
      await persistCampaigns();
    } catch (error) {
      if (wasOptedOut) campaignOptOuts.add(key);
      else campaignOptOuts.delete(key);
      throw new Error("Opt-out change was not saved: " + String(error?.message || error).slice(0, 180));
    }
    return { ok: true, sessionId, target, optedOut: campaignOptOuts.has(key) };
  }

  if (reqUrl === "/campaign/optouts") {
    const prefix = sessionId + ":";
    return { ok: true, sessionId, targets: [...campaignOptOuts].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length)) };
  }

  if (reqUrl === "/campaign/history") {
    return { ok: true, sessionId, history: campaignHistory.filter((item) => item.sessionId === sessionId).slice(-20).reverse().map((item) => ({
      status: item.status, total: item.total, sent: item.sent, failed: item.failed,
      suppressed: item.suppressed || 0, startedAt: item.startedAt, completedAt: item.completedAt,
    })) };
  }

  if (reqUrl === "/campaign/schedule") {
    const entry = await createOrGetSession(sessionId, { autoPromptCli: false });
    if (!entry.sock?.user) throw new Error(`Session '${sessionId}' not connected`);
    if (payload.mediaBase64) throw new Error("Media campaigns are available for immediate sending only. Schedule a text campaign instead.");
    const targets = [...new Set((Array.isArray(payload.targets) ? payload.targets : []).map((v) => String(v).trim()).filter(Boolean))];
    const template = String(payload.text || "").trim();
    const delayMs = Number(payload.scheduleInMs);
    const repeatEveryDays = Number(payload.repeatEveryDays || 0);
    if (![0, 1, 7, 30].includes(repeatEveryDays)) throw new Error("Recurring campaigns can repeat daily, weekly or every 30 days.");
    if (repeatEveryDays && !payload.audienceTag) throw new Error("Recurring campaigns require a consent-managed audience segment. Use /audienceschedule.");
    if (!targets.length || targets.length > 200 || !template) throw new Error("Schedule requires a message and 1–200 explicit recipients.");
    if (template.length > 4000) throw new Error("Scheduled campaign text must be 4,000 characters or fewer.");
    if (!Number.isFinite(delayMs) || delayMs < 60000 || delayMs > 30 * 24 * 60 * 60 * 1000) throw new Error("Schedule time must be between 1 minute and 30 days from now.");
    const minDelay = Number(payload.minDelayMs ?? 4000);
    const maxDelay = Number(payload.maxDelayMs ?? 8000);
    if (!Number.isFinite(minDelay) || !Number.isFinite(maxDelay) || minDelay < 3000 || maxDelay < minDelay || maxDelay > 120000) {
      throw new Error("Campaign pacing must be 3–120 seconds, with maximum delay at least the minimum.");
    }
    if (targets.some((target) => !/^[0-9-]{5,40}@(s\.whatsapp\.net|g\.us)$/.test(target))) throw new Error("Scheduled recipients must be explicit WhatsApp JIDs.");
    const scheduleId = "scheduled_" + sessionId + "_" + randomUUID();
    const scheduled = {
      scheduleId, sessionId, status: "scheduled", total: targets.length, text: template, targets,
      scheduledFor: new Date(Date.now() + delayMs).toISOString(), createdAt: new Date().toISOString(),
      payload: { targets, text: template, minDelayMs: payload.minDelayMs, maxDelayMs: payload.maxDelayMs, audienceTag: payload.audienceTag || null, cooldownDays: Number(payload.cooldownDays) || 7 },
      repeatEveryDays, runCount: 0, lastRunAt: null, timer: null,
    };
    scheduledCampaigns.set(scheduleId, scheduled);
    try {
      await persistScheduledCampaigns();
    } catch (error) {
      scheduledCampaigns.delete(scheduleId);
      throw new Error("Schedule was not saved, so it was not armed: " + String(error?.message || error).slice(0, 180));
    }
    armScheduledCampaign(scheduled, createOrGetSession);
    return {
      ok: true, scheduleId, status: scheduled.status, total: targets.length,
      scheduledFor: scheduled.scheduledFor,
      persistence: isDurableStateConfigured() ? "durable" : "local_only",
      warning: isDurableStateConfigured() ? null : "This service has no persistent disk configured. The schedule may be lost on restart.",
    };
  }

  if (reqUrl === "/campaign/scheduled") {
    return {
      ok: true,
      schedules: [...scheduledCampaigns.values()]
        .filter((item) => item.sessionId === sessionId)
        .sort((a, b) => String(a.scheduledFor || a.createdAt).localeCompare(String(b.scheduledFor || b.createdAt)))
        .map(({ timer, ...item }) => item),
      persistence: isDurableStateConfigured() ? "durable" : "local_only",
    };
  }

  if (reqUrl === "/campaign/cancel-schedule") {
    const scheduleId = String(payload.scheduleId || "");
    const scheduled = scheduledCampaigns.get(scheduleId);
    if (!scheduled || scheduled.sessionId !== sessionId) throw new Error("Scheduled campaign not found for this session.");
    if (scheduled.status !== "scheduled" && !(["started", "needs_review"].includes(scheduled.status) && scheduled.repeatEveryDays)) throw new Error("This scheduled campaign has already started or finished.");
    clearTimeout(scheduled.timer);
    scheduled.cancelRequested = true;
    scheduled.status = "cancelled";
    scheduled.completedAt = new Date().toISOString();
    await persistScheduledCampaigns();
    return { ok: true, scheduleId, status: scheduled.status };
  }

  if (reqUrl === "/campaign/enqueue") {
    const targets = [...new Set((Array.isArray(payload.targets) ? payload.targets : []).map((value) => String(value).trim()).filter(Boolean))];
    const text = String(payload.text || "").trim();
    if (!targets.length || targets.length > 200 || !text || text.length > 4000) throw new Error("Queued campaign requires 1–200 explicit recipients and 1–4,000 characters of text.");
    if (targets.some((target) => !/^[0-9-]{5,40}@(s\.whatsapp\.net|g\.us)$/.test(target))) throw new Error("Queued campaign recipients must be explicit WhatsApp JIDs.");
    const minDelay = Number(payload.minDelayMs ?? 4000);
    const maxDelay = Number(payload.maxDelayMs ?? 8000);
    if (!Number.isFinite(minDelay) || !Number.isFinite(maxDelay) || minDelay < 3000 || maxDelay < minDelay || maxDelay > 120000) throw new Error("Campaign pacing must be 3–120 seconds, with maximum delay at least the minimum.");
    if (payload.audienceTag) {
      const segment = await handleCampaignStudioRoute("/studio/audience/resolve", { tag: payload.audienceTag, cooldownDays: Number(payload.cooldownDays) || 7 }, { sessionId, isOptedOut: (target) => isCampaignOptedOut(sessionId, target) });
      const eligible = new Set(segment.targets);
      if (!targets.some((target) => eligible.has(target))) throw new Error("No recipients remain eligible in this audience segment.");
    }
    if (payload.mediaBase64 && isCampaignActive(sessionId)) throw new Error("Media campaigns cannot wait in the durable queue. Wait for the active job to finish, then send the media campaign.");
    if (!isCampaignActive(sessionId)) return handlePromoRoute("/campaign/start", payload, { sessionId, createOrGetSession });
    const queue = campaignQueues.get(String(sessionId)) || [];
    if (queue.length >= 20) throw new Error("Campaign queue is full (20 waiting jobs).");
    const job = {
      id: "cq_" + randomUUID(),
      status: "queued",
      createdAt: new Date().toISOString(),
      payload: {
        targets, text,
        minDelayMs: payload.minDelayMs,
        maxDelayMs: payload.maxDelayMs,
        audienceTag: payload.audienceTag || null,
        cooldownDays: Number(payload.cooldownDays) || 7,
      },
    };
    queue.push(job);
    campaignQueues.set(String(sessionId), queue);
    try { await persistCampaigns(); }
    catch (error) {
      queue.pop();
      throw new Error("Campaign was not queued because its checkpoint could not be saved: " + String(error?.message || error).slice(0, 180));
    }
    return { ok: true, status: "queued", jobId: job.id, queuePosition: queue.length, total: targets.length, persistence: isDurableStateConfigured() ? "durable" : "volatile" };
  }

  if (reqUrl === "/campaign/queue") {
    const queue = campaignQueues.get(String(sessionId)) || [];
    return { ok: true, queue: queue.map(({ payload, ...job }) => ({ ...job, total: payload.targets.length, audienceTag: payload.audienceTag || null })), persistence: isDurableStateConfigured() ? "durable" : "volatile" };
  }

  if (reqUrl === "/campaign/queue/start") {
    const result = await startNextQueuedCampaign(sessionId, createOrGetSession, true);
    if (!result) return { ok: true, status: "empty", queue: 0 };
    if (result.blocked) return { ok: true, status: "waiting", reason: result.reason, queue: (campaignQueues.get(String(sessionId)) || []).length };
    if (!result.ok) throw new Error("Queued campaign " + result.jobId + " could not start: " + result.error);
    return { ok: true, status: "started", jobId: result.jobId, remaining: (campaignQueues.get(String(sessionId)) || []).length };
  }

  if (reqUrl === "/campaign/retry") {
    const previous = campaigns.get(sessionId);
    if (!previous?.errors?.length) throw new Error("There are no failed recipients to retry.");
    if (["running", "paused"].includes(previous.status)) throw new Error("Pause or finish the current campaign before retrying failures.");
    const targets = [...new Set(previous.errors.filter((item) => item.retryable !== false).map((item) => item.jid).filter(Boolean))];
    if (!targets.length) throw new Error("No confirmed failed recipients are safe to retry. A connection failure or restart may have an uncertain delivery outcome.");
    return handlePromoRoute("/campaign/start", { targets, text: previous.template, minDelayMs: previous.minDelay, maxDelayMs: previous.maxDelay }, { sessionId, createOrGetSession });
  }

  if (reqUrl === "/campaign/start") {
    const entry = await createOrGetSession(sessionId, { autoPromptCli: false });
    if (!entry.sock?.user) throw new Error(`Session '${sessionId}' not connected`);
    attachPromoWelcome(entry.sock, sessionId);

    if (isCampaignActive(sessionId)) {
      throw new Error("A campaign is already active for this session. Stop or finish it before starting another.");
    }
    const rawTargets = Array.isArray(payload.targets) ? payload.targets : [];
    let requestedTargets = [...new Set(rawTargets.map((t) => String(t).trim()).filter(Boolean))];
    if (payload.audienceTag) {
      const segment = await handleCampaignStudioRoute("/studio/audience/resolve", { tag: payload.audienceTag, cooldownDays: Number(payload.cooldownDays) || 7 }, { sessionId, isOptedOut: (target) => isCampaignOptedOut(sessionId, target) });
      const eligible = new Set(segment.targets);
      requestedTargets = requestedTargets.filter((target) => eligible.has(target));
      if (!requestedTargets.length) throw new Error("No recipients remain eligible in this audience segment. Opt-outs and the frequency cap were rechecked before delivery.");
    }
    const suppressedTargets = requestedTargets.filter((target) => campaignOptOuts.has(sessionId + ":" + target));
    const targets = requestedTargets.filter((target) => !campaignOptOuts.has(sessionId + ":" + target));
    const template = String(payload.text || "").trim();
    const minDelay = Number(payload.minDelayMs ?? 4000);
    const maxDelay = Number(payload.maxDelayMs ?? 8000);
    if (!Number.isFinite(minDelay) || !Number.isFinite(maxDelay) || minDelay < 3000 || maxDelay < minDelay || maxDelay > 120000) {
      throw new Error("Campaign pacing must be 3–120 seconds, with maximum delay at least the minimum.");
    }
    if (!targets.length || !template) throw new Error(suppressedTargets.length ? "All selected recipients are on your opt-out list. No messages were sent." : "Missing targets or text");
    if (targets.length > 200) throw new Error("A campaign is limited to 200 explicitly supplied targets.");
    if (targets.some((target) => !/^[0-9-]{5,40}@(s\.whatsapp\.net|g\.us)$/.test(target))) {
      throw new Error("Campaign recipients must be explicit WhatsApp phone or group JIDs.");
    }
    if (template.length > 4000) throw new Error("Campaign text must be 4,000 characters or fewer.");

    let mediaBuffer = null;
    const mediaType = String(payload.mediaType || "").toLowerCase();
    if (payload.mediaBase64) {
      if (!["image", "video"].includes(mediaType)) throw new Error("Campaign media must be an image or video.");
      if (typeof payload.mediaBase64 !== "string" || payload.mediaBase64.length > 21 * 1024 * 1024) throw new Error("Campaign media exceeds the 15 MB upload limit.");
      mediaBuffer = Buffer.from(payload.mediaBase64, "base64");
      if (!mediaBuffer.length || mediaBuffer.length > 15 * 1024 * 1024) throw new Error("Campaign media is empty or exceeds the 15 MB upload limit.");
      campaignMediaBuffers.set(sessionId, { buffer: mediaBuffer, type: mediaType });
    }
    const campaignLinkPreview = !mediaBuffer ? await fetchLinkPreview(template) : null;
    const campaignLinkImage = campaignLinkPreview?.imageBase64 ? Buffer.from(campaignLinkPreview.imageBase64, "base64") : null;

    const state = {
      sessionId,
      status: "running",
      mediaType: mediaBuffer ? mediaType : campaignLinkImage ? "link-preview" : "text",
      linkPreview: campaignLinkPreview ? { url: campaignLinkPreview.url, title: campaignLinkPreview.title, description: campaignLinkPreview.description, thumbnail: Boolean(campaignLinkImage) } : null,
      total: targets.length,
      requestedTotal: requestedTargets.length,
      suppressed: suppressedTargets.length,
      sent: 0,
      failed: 0,
      skippedOptOut: 0,
      index: 0,
      targets,
      template,
      minDelay,
      maxDelay,
      errors: [],
      sentJids: [],
      errorSummary: { rate_limited: 0, permission: 0, invalid_recipient: 0, connection: 0, other: 0 },
      rateLimitStreak: 0,
      startedAt: new Date().toISOString(),
      completedAt: null,
    };
    campaigns.set(sessionId, state);
    try {
      await persistCampaigns();
    } catch (checkpointError) {
      state.status = "checkpoint_failed";
      campaignMediaBuffers.delete(sessionId);
      state.completedAt = new Date().toISOString();
      state.lastError = "Campaign was not started because its initial checkpoint could not be saved: " + String(checkpointError?.message || checkpointError).slice(0, 160);
      throw new Error(state.lastError);
    }

    (async () => {
      while (state.index < state.targets.length) {
        if (state.status === "stopped") break;
        if (state.status === "paused") {
          await sleep(1000);
          continue;
        }
        const jid = state.targets[state.index];
        state.index++;
        if (isCampaignOptedOut(sessionId, jid)) {
          state.skippedOptOut = Number(state.skippedOptOut || 0) + 1;
          await persistCampaigns().catch((error) => {
            state.status = "checkpoint_failed";
            state.lastError = "Could not save an opt-out suppression checkpoint: " + String(error?.message || error).slice(0, 140);
          });
          if (state.status === "checkpoint_failed") break;
          continue;
        }
        state.inFlightJid = jid;
        try {
          await persistCampaigns();
        } catch (checkpointError) {
          state.inFlightJid = null;
          state.status = "checkpoint_failed";
          state.lastError = "Delivery paused because the next recipient checkpoint could not be saved: " + String(checkpointError?.message || checkpointError).slice(0, 160);
          break;
        }
        try {
          const contactResult = await handleCampaignStudioRoute("/studio/audience/contact", { jid }, { sessionId, isOptedOut: (target) => isCampaignOptedOut(sessionId, target) }).catch(() => null);
          const recipientName = String(contactResult?.contact?.name || "there").slice(0, 80);
          const msgText = applySpintax(state.template.replace(/\{name\}/gi, recipientName));
          if (isCampaignOptedOut(sessionId, jid)) {
            state.skippedOptOut = Number(state.skippedOptOut || 0) + 1;
            continue;
          }
          const media = campaignMediaBuffers.get(sessionId);
          if (media?.buffer && media.type === "image") await entry.sock.sendMessage(jid, { image: media.buffer, caption: msgText });
          else if (media?.buffer && media.type === "video") await entry.sock.sendMessage(jid, { video: media.buffer, caption: msgText });
          else if (campaignLinkImage) await entry.sock.sendMessage(jid, { image: campaignLinkImage, caption: msgText });
          else await entry.sock.sendMessage(jid, { text: msgText });
          state.sent++;
          state.sentJids.push(jid);
          await handleCampaignStudioRoute("/studio/audience/mark-sent", { jids: [jid] }, { sessionId, isOptedOut: (target) => isCampaignOptedOut(sessionId, target) }).catch((error) => console.error("[CAMPAIGN FREQUENCY CAP]", error?.message || error));
        } catch (err) {
          state.failed++;
          const category = classifyDeliveryError(err);
          state.errorSummary[category]++;
          state.errors.push({ jid, category, retryable: category !== "connection", error: err?.message || String(err) });
          if (category === "rate_limited") {
            state.rateLimitStreak++;
            await sleep(Math.min(60000, 15000 * state.rateLimitStreak));
            if (state.rateLimitStreak >= 3) state.status = "rate_limited";
          } else {
            state.rateLimitStreak = 0;
          }
        } finally {
          state.inFlightJid = null;
        }
        try {
          await persistCampaigns();
        } catch (checkpointError) {
          state.status = "checkpoint_failed";
          state.uncertainRecipient = jid;
          state.lastError = "Campaign stopped because its delivery checkpoint could not be saved. Review the last recipient before retrying: " + String(checkpointError?.message || checkpointError).slice(0, 140);
          console.error("[CAMPAIGN CHECKPOINT]", state.lastError);
          break;
        }
        if (state.status === "rate_limited" || state.status === "checkpoint_failed") break;
        if (state.index < state.targets.length && state.status === "running") {
          const wait = Math.floor(Math.random() * (state.maxDelay - state.minDelay + 1)) + state.minDelay;
          await sleep(wait);
        }
      }
      if (state.status === "running") state.status = "completed";
      if (["completed", "stopped", "rate_limited", "checkpoint_failed"].includes(state.status)) {
        state.completedAt = new Date().toISOString();
        campaignHistory.push({ ...state, targets: [...state.targets], errors: [...state.errors] });
        if (campaignHistory.length > 50) campaignHistory.splice(0, campaignHistory.length - 50);
      }
      await persistCampaigns().catch((error) => console.error("[CAMPAIGN STATE SAVE]", error?.message || error));
      campaignMediaBuffers.delete(sessionId);
      await startNextQueuedCampaign(sessionId, createOrGetSession).catch((error) => console.error("[CAMPAIGN QUEUE START]", error?.message || error));
    })();

    return { ok: true, sessionId, status: "running", total: targets.length, suppressed: suppressedTargets.length, requestedTotal: requestedTargets.length };
  }

  if (reqUrl === "/campaign/status") {
    const st = campaigns.get(sessionId);
    if (!st) return {
      ok: true, sessionId, status: "idle", sent: 0, total: 0, failed: 0,
      persistence: isDurableStateConfigured() ? "durable" : "volatile",
    };
    return {
      ok: true,
      sessionId,
      status: st.status,
      persistence: isDurableStateConfigured() ? "durable" : "volatile",
      sent: st.sent,
      failed: st.failed,
      total: st.total,
      requestedTotal: st.requestedTotal ?? st.total,
      suppressed: st.suppressed || 0,
      skippedOptOut: st.skippedOptOut || 0,
      remaining: Math.max(0, st.total - st.index),
      processed: st.sent + st.failed + Number(st.skippedOptOut || 0),
      progressPercent: st.total ? Math.round(((st.sent + st.failed + Number(st.skippedOptOut || 0)) / st.total) * 100) : 0,
      successRate: st.sent + st.failed ? Math.round((st.sent / (st.sent + st.failed)) * 100) : 0,
      startedAt: st.startedAt,
      completedAt: st.completedAt,
      errorSummary: st.errorSummary || {},
      recentErrors: st.errors.slice(-10),
      uncertainRecipient: st.uncertainRecipient || null,
      lastError: st.lastError || null,
      retryableFailures: st.errors.filter((item) => item.retryable !== false).length,
      uncertainFailures: st.errors.filter((item) => item.retryable === false).length,
      retryAvailable: st.errors.some((item) => item.retryable !== false) && !["running", "paused", "interrupted"].includes(st.status),
    };
  }

  if (reqUrl === "/campaign/pause") {
    const st = campaigns.get(sessionId);
    if (!st) throw new Error("No active campaign");
    await changeCampaignStatus(st, "paused");
    return { ok: true, sessionId, status: st.status };
  }

  if (reqUrl === "/campaign/resume") {
    const st = campaigns.get(sessionId);
    if (!st) throw new Error("No active campaign");
    if (st.status === "interrupted" || st.status === "checkpoint_failed") throw new Error("This campaign cannot be resumed because its last delivery checkpoint is uncertain. Review the report and retry only confirmed failed recipients; the last in-flight delivery will not be retried automatically.");
    await changeCampaignStatus(st, "running");
    return { ok: true, sessionId, status: st.status };
  }

  if (reqUrl === "/campaign/stop") {
    const st = campaigns.get(sessionId);
    if (!st) throw new Error("No active campaign");
    await changeCampaignStatus(st, "stopped");
    return { ok: true, sessionId, status: st.status };
  }

  if (reqUrl === "/welcome/set") {
    const entry = await createOrGetSession(sessionId, { autoPromptCli: false });
    if (entry.sock) attachPromoWelcome(entry.sock, sessionId);
    const groupJid = String(payload.groupJid || "ALL").trim();
    const enabled = Boolean(payload.enabled);
    const text = String(payload.text || "");
    welcomeConfigs.set(`${sessionId}:${groupJid}`, { enabled, text });
    return { ok: true, sessionId, groupJid, enabled };
  }

  if (reqUrl === "/group/admin") {
    const entry = await createOrGetSession(sessionId, { autoPromptCli: false });
    if (!entry.sock?.user) throw new Error(`Session '${sessionId}' not connected`);
    const { groupJid, action, value } = payload;
    if (!groupJid || !action) throw new Error("Missing groupJid or action");

    if (action === "invitelink") {
      const code = await entry.sock.groupInviteCode(groupJid);
      return { ok: true, link: `https://chat.whatsapp.com/${code}` };
    }
    if (action === "subject") {
      await entry.sock.groupUpdateSubject(groupJid, String(value || ""));
      return { ok: true, updated: "subject" };
    }
    if (action === "desc") {
      await entry.sock.groupUpdateDescription(groupJid, String(value || ""));
      return { ok: true, updated: "description" };
    }
    if (action === "mute") {
      await entry.sock.groupSettingUpdate(groupJid, "announcement");
      return { ok: true, setting: "announcement" };
    }
    if (action === "unmute") {
      await entry.sock.groupSettingUpdate(groupJid, "not_announcement");
      return { ok: true, setting: "not_announcement" };
    }
    if (action === "export_vcf") {
      const meta = await entry.sock.groupMetadata(groupJid);
      const lines = [];
      for (const p of meta.participants || []) {
        const num = String(p.id || "").split("@")[0].replace(/\D/g, "");
        if (!num) continue;
        lines.push("BEGIN:VCARD", "VERSION:3.0", `FN:Member ${num}`, `TEL;TYPE=CELL:+${num}`, "END:VCARD");
      }
      const outDir = path.resolve("./tg_uploads");
      await fs.mkdir(outDir, { recursive: true });
      const filePath = path.join(outDir, `${sessionId}_${groupJid.split("@")[0]}.vcf`);
      await fs.writeFile(filePath, lines.join("\n"), "utf8");
      return { ok: true, filePath, count: (meta.participants || []).length };
    }
    throw new Error(`Unknown group action: ${action}`);
  }


  if (reqUrl === "/status/publish") {
    const entry = await createOrGetSession(sessionId, { autoPromptCli: false });
    if (!entry.sock?.user) throw new Error(`Session '${sessionId}' not connected`);
    const text = String(payload.text || "").trim();
    let media = String(payload.mediaBase64 || "");
    let mediaType = String(payload.mediaType || "image");
    const linkPreview = !media ? await fetchLinkPreview(text) : null;
    if (!media && linkPreview?.imageBase64) { media = linkPreview.imageBase64; mediaType = "image"; }
    if (!text && !media) throw new Error("Status needs text or an image/video.");
    if (text.length > 7000) throw new Error("Status text is too long.");
    const content = media
      ? { [mediaType === "video" ? "video" : "image"]: Buffer.from(media, "base64"), caption: text }
      : { text };
    const result = await entry.sock.sendMessage("status@broadcast", content, { broadcast: true });
    return { ok: true, sessionId, published: true, messageId: result?.key?.id || null, type: media ? mediaType : "text" };
  }

  if (reqUrl === "/group/status") {
    const entry = await createOrGetSession(sessionId, { autoPromptCli: false });
    if (!entry.sock?.user) throw new Error(`Session '${sessionId}' not connected`);
    const groupJid = String(payload.groupJid || "");
    if (!/^\d{5,40}-\d{5,40}@g\.us$/.test(groupJid)) throw new Error("Select a valid group JID.");
    const groups = await entry.sock.groupFetchAllParticipating();
    if (!groups?.[groupJid]) throw new Error("That group is not part of this WhatsApp session.");
    const text = String(payload.text || "").trim();
    let media = String(payload.mediaBase64 || "");
    let mediaType = String(payload.mediaType || "image");
    const linkPreview = !media ? await fetchLinkPreview(text) : null;
    if (!media && linkPreview?.imageBase64) { media = linkPreview.imageBase64; mediaType = "image"; }
    if (!text && !media) throw new Error("Group status needs text or an image/video.");
    const statusSourceType = media ? (mediaType === "video" ? "VIDEO" : "IMAGE") : "TEXT";
    const contextInfo = {
      isGroupStatus: true,
      statusSourceType,
      statusAttributions: [{ type: 10 }],
    };
    let groupMessage;
    if (media) {
      const mediaInput = mediaType === "video"
        ? { video: Buffer.from(media, "base64"), caption: text, mimetype: "video/mp4" }
        : { image: Buffer.from(media, "base64"), caption: text, mimetype: "image/jpeg" };
      const prepared = await prepareWAMessageMedia(mediaInput, { upload: entry.sock.waUploadToServer });
      const mediaKey = mediaType === "video" ? "videoMessage" : "imageMessage";
      if (!prepared?.[mediaKey]) throw new Error("WhatsApp could not prepare this media for a group status.");
      prepared[mediaKey].contextInfo = contextInfo;
      groupMessage = { groupStatusMessageV2: { message: prepared } };
    } else {
      groupMessage = {
        groupStatusMessageV2: {
          message: {
            extendedTextMessage: { text, contextInfo },
          },
        },
      };
    }
    const authorJid = String(entry.sock.user?.id || "").split(":")[0];
    const generated = generateWAMessageFromContent(groupJid, groupMessage, { userJid: authorJid });
    await entry.sock.relayMessage(groupJid, generated.message, { messageId: generated.key.id });
    const result = generated;
    return { ok: true, sessionId, groupJid, published: true, messageId: result?.key?.id || null };
  }

  if (reqUrl === "/message/send") {
    const entry = await createOrGetSession(sessionId, { autoPromptCli: false });
    if (!entry.sock?.user) throw new Error(`Session '${sessionId}' not connected`);
    const jid = String(payload.jid || "").trim();
    const text = String(payload.text || "").trim();
    if (!/^\d{7,16}@s\.whatsapp\.net$/.test(jid)) throw new Error("Enter a valid individual WhatsApp number, not a group JID.");
    if (!text || text.length > 4000) throw new Error("Message must contain 1–4,000 characters.");
    const result = await entry.sock.sendMessage(jid, { text });
    return { ok: true, sessionId, jid, messageId: result?.key?.id || null, sent: true };
  }

  if (reqUrl === "/groups/all") {
    const entry = await createOrGetSession(sessionId, { autoPromptCli: false });
    if (!entry.sock?.user) throw new Error(`Session '${sessionId}' not connected`);
    const map = await entry.sock.groupFetchAllParticipating();
    const groups = Object.values(map || {}).map((g) => ({ id: g.id, subject: g.subject || "", size: g.participants?.length || 0, announce: Boolean(g.announce), restrict: Boolean(g.restrict) }));
    return { ok: true, sessionId, total: groups.length, groups };
  }

  const blastResult = await handleBlastAndJoinRoute(reqUrl, payload, { sessionId, createOrGetSession });
  if (blastResult) return blastResult;

  return null;
}

// === LIVE-EDITING JOIN QUEUE, GCAST ALL & GSTATUS ALL ===
const liveJobs = new Map();

async function deliverGroupStatus(sock, groupJid, { text, media, mediaType, caption }) {
  const statusSourceType = media ? (mediaType === "video" ? "VIDEO" : "IMAGE") : "TEXT";
  const contextInfo = { isGroupStatus: true, statusSourceType, statusAttributions: [{ type: 10 }] };
  let prepared;
  if (media) {
    const mediaInput = mediaType === "video"
      ? { video: Buffer.from(media, "base64"), caption: caption || text || "", mimetype: "video/mp4" }
      : { image: Buffer.from(media, "base64"), caption: caption || text || "", mimetype: "image/jpeg" };
    prepared = await prepareWAMessageMedia(mediaInput, { upload: sock.waUploadToServer });
    const key = mediaType === "video" ? "videoMessage" : "imageMessage";
    if (!prepared?.[key]) throw new Error("WhatsApp could not prepare group-status media.");
    prepared[key].contextInfo = contextInfo;
  } else {
    prepared = { extendedTextMessage: { text: text || "", contextInfo } };
  }
  // Group Status V2 is relayed as a story payload. Never downgrade to a normal
  // group message if this protocol operation fails.
  const authorJid = String(sock.user?.id || "").split(":")[0];
  const generated = generateWAMessageFromContent(groupJid, { groupStatusMessageV2: { message: prepared } }, { userJid: authorJid });
  return sock.relayMessage(groupJid, generated.message, { messageId: generated.key.id });
}

export async function handleBlastAndJoinRoute(reqUrl, payload, { sessionId, createOrGetSession }) {
  if (reqUrl === "/join/start") {
    const entry = await createOrGetSession(sessionId, { autoPromptCli: false });
    if (!entry.sock?.user) throw new Error(`Session '${sessionId}' not connected`);

    const links = Array.isArray(payload.links) ? payload.links : [];
    const codes = [];
    const seen = new Set();
    for (const raw of links) {
      const m = String(raw).match(/chat\.whatsapp\.com\/([A-Za-z0-9]{15,})/);
      if (m && !seen.has(m[1])) {
        seen.add(m[1]);
        codes.push(m[1]);
      }
    }

    const jobId = `join_${sessionId}_${Date.now()}`;
    const delayMs = Math.max(1500, Number(payload.delayMs || 2500));
    const job = {
      jobId,
      type: "join",
      sessionId,
      status: "running",
      total: codes.length,
      processed: 0,
      joined: 0,
      failed: 0,
      currentItem: "",
      lastGroupName: "",
      errors: [],
    };
    liveJobs.set(jobId, job);

    (async () => {
      for (const code of codes) {
        if (job.status === "stopped") break;
        job.currentItem = `chat.whatsapp.com/${code}`;
        try {
          const gid = await entry.sock.groupAcceptInvite(code);
          job.joined++;
          let gName = gid;
          try {
            const meta = await entry.sock.groupMetadata(gid);
            if (meta?.subject) gName = meta.subject;
          } catch {}
          job.lastGroupName = gName;
        } catch (err) {
          job.failed++;
          job.errors.push({ code, error: err?.message || String(err) });
        }
        job.processed++;
        if (job.processed < job.total && job.status === "running") {
          await sleep(delayMs);
        }
      }
      if (job.status === "running") job.status = "completed";
    })();

    return { ok: true, jobId, total: codes.length };
  }

  if (reqUrl === "/blast/start") {
    const entry = await createOrGetSession(sessionId, { autoPromptCli: false });
    if (!entry.sock?.user) throw new Error(`Session '${sessionId}' not connected`);

    const mode = String(payload.mode || "gcast").toLowerCase(); // "gcast" or "gstatus"
    if (!["gcast", "gstatus"].includes(mode)) throw new Error("Mode must be gcast or gstatus.");
    const text = String(payload.text || "");
    const imageUrl = String(payload.imageUrl || "").trim();
    let media = String(payload.mediaBase64 || "");
    const mediaType = String(payload.mediaType || "image");
    const caption = String(payload.caption || "");
    const linkPreview = !media && !imageUrl ? await fetchLinkPreview(text || caption) : null;
    const nativeLinkPreview = !media && !imageUrl && mode === "gcast"
      ? await buildNativeLinkPreview(entry.sock, text || caption, linkPreview)
      : null;
    const resolvedMediaType = media && !payload.mediaBase64 ? "image" : mediaType;
    const delayMs = Math.max(4000, Number(payload.delayMs || 5000));

    // Gcast and Group Status are session-wide group actions. Discover the
    // groups from the authenticated WhatsApp session; never ask the operator
    // to copy or submit internal group JIDs.
    const allGroups = await entry.sock.groupFetchAllParticipating();
    const joinedGroups = Object.values(allGroups || {}).filter(
      (group) => typeof group?.id === "string" && group.id.endsWith("@g.us")
    );
    const groupNames = new Map(joinedGroups.map((group) => [group.id, group.subject || "WhatsApp group"]));
    const requestedTargets = Array.isArray(payload.targets) ? payload.targets.filter(Boolean) : [];
    // Explicit targets remain available only for trusted internal callers.
    // The normal Telegram Gcast/Group Status flow omits targets and broadcasts
    // to all groups currently joined by this connected WhatsApp session.
    const targets = requestedTargets.length
      ? [...new Set(requestedTargets.map(String))]
      : joinedGroups.map((group) => group.id);
    if (targets.length > 1000) {
      throw new Error("This session has more than 1,000 joined groups. Split the operation into smaller approved batches.");
    }
    if (targets.some((jid) => !jid.endsWith("@g.us") || !groupNames.has(jid))) {
      throw new Error("One or more targets are not groups joined by this WhatsApp session.");
    }
    if (!text && !media && !imageUrl) throw new Error("Provide text or media before starting the job.");

    const jobId = `${mode}_${sessionId}_${Date.now()}`;
    const job = {
      jobId,
      type: mode,
      sessionId,
      status: "running",
      total: targets.length,
      processed: 0,
      joined: 0,
      sent: 0,
      failed: 0,
      currentItem: "",
      lastGroupName: "",
      errors: [],
      linkPreview: linkPreview ? { url: linkPreview.url, title: linkPreview.title, description: linkPreview.description, thumbnail: Boolean(linkPreview.imageBase64) } : null,
    };
    liveJobs.set(jobId, job);

    (async () => {
      for (const jid of targets) {
        if (job.status === "stopped") break;
        const gName = groupNames.get(jid) || jid;
        job.currentItem = gName;
        job.lastGroupName = gName;
        try {
          const spunText = applySpintax(text);
          const spunCaption = applySpintax(caption || text);
          if (mode === "gstatus") {
            await deliverGroupStatus(entry.sock, jid, { text: spunText, media, mediaType: resolvedMediaType, caption: spunCaption });
          } else if (media) {
            await entry.sock.sendMessage(jid, {
              [resolvedMediaType === "video" ? "video" : "image"]: Buffer.from(media, "base64"),
              caption: spunCaption,
            });
          } else if (imageUrl) {
            await entry.sock.sendMessage(jid, {
              image: { url: imageUrl },
              caption: spunCaption,
            });
          } else {
            await entry.sock.sendMessage(jid, { text: spunText, ...(nativeLinkPreview ? { linkPreview: nativeLinkPreview } : {}) });
          }
          job.sent++;
        } catch (err) {
          job.failed++;
          job.errors.push({ jid, group: gName, error: err?.message || String(err) });
        }
        job.processed++;
        if (job.processed < job.total && job.status === "running") {
          await sleep(delayMs);
        }
      }
      if (job.status === "running") job.status = "completed";
    })();

    return { ok: true, jobId, mode, total: targets.length };
  }

  if (reqUrl === "/job/status") {
    const jobId = String(payload.jobId || "");
    const job = liveJobs.get(jobId);
    if (!job || job.sessionId !== sessionId) return { ok: false, error: "Job not found" };
    return { ok: true, job };
  }

  if (reqUrl === "/jobs/recent") {
    const jobs = [...liveJobs.values()]
      .filter((job) => job.sessionId === sessionId)
      .sort((a, b) => String(b.jobId).localeCompare(String(a.jobId)))
      .slice(0, 20)
      .map((job) => ({
        jobId: job.jobId, type: job.type, status: job.status, total: job.total,
        processed: job.processed, sent: job.sent, failed: job.failed,
        currentItem: job.currentItem || "", startedAt: job.startedAt || null,
        linkPreview: job.linkPreview || null,
      }));
    return { ok: true, jobs };
  }

  if (reqUrl === "/job/stop") {
    const jobId = String(payload.jobId || "");
    const job = liveJobs.get(jobId);
    if (!job) return { ok: false, error: "Job not found" };
    job.status = "stopped";
    return { ok: true, jobId, status: "stopped" };
  }

  return null;
}

// === 32-ACTION WHATSAPP BRIDGE EXPANSION ===
export async function handleExtendedBridgeRoute(reqUrl, payload, ctx) {
  const { sessionId, createOrGetSession } = ctx;
  const entry = await createOrGetSession(sessionId, { autoPromptCli: false });
  const sock = entry?.sock;

  const requireConnected = () => {
    if (!sock?.user) {
      throw new Error(`Session '${sessionId}' is not connected yet`);
    }
  };

  switch (reqUrl) {
    // 1-6: Session & Connection Controls
    case "/session/ping":
      return { ok: true, sessionId, connected: Boolean(sock?.user), user: sock?.user?.id || null };

    case "/session/reconnect":
      assertSessionNotCampaignActive(sessionId, "reconnect");
      if (sock?.end) {
        try { sock.end(new Error("Reconnect requested")); } catch {}
      }
      await createOrGetSession(sessionId, { autoPromptCli: false, forceNew: true });
      return { ok: true, sessionId, status: "reconnecting" };

    case "/session/logout":
      assertSessionNotCampaignActive(sessionId, "log out");
      if (sock?.logout) await sock.logout();
      return { ok: true, sessionId, status: "logged_out" };

    case "/session/profile_name":
      requireConnected();
      await sock.updateProfileName(String(payload.name || ""));
      return { ok: true, sessionId, name: payload.name || "" };

    case "/session/profile_status":
      requireConnected();
      await sock.updateProfileStatus(String(payload.status || ""));
      return { ok: true, sessionId, status: payload.status || "" };

    case "/session/presence":
      requireConnected();
      await sock.sendPresenceUpdate(String(payload.presence || "available"), payload.jid);
      return { ok: true, sessionId, presence: payload.presence || "available" };

    // 7-13: Group Discovery, Invites & Metadata
    case "/groups/all": {
      requireConnected();
      const map = await sock.groupFetchAllParticipating();
      const groups = Object.values(map || {}).map((g) => ({
        id: g.id,
        subject: g.subject || "",
        size: g.participants?.length || 0,
        announce: Boolean(g.announce),
        restrict: Boolean(g.restrict),
      }));
      return { ok: true, total: groups.length, groups };
    }

    case "/groups/stats": {
      requireConnected();
      const map = await sock.groupFetchAllParticipating();
      const list = Object.values(map || {});
      const members = list.reduce((acc, g) => acc + (g.participants?.length || 0), 0);
      return {
        ok: true,
        groupCount: list.length,
        totalMembers: members,
        largestGroup: list.sort((a, b) => (b.participants?.length || 0) - (a.participants?.length || 0))[0]?.subject || null,
      };
    }

    case "/group/info": {
      requireConnected();
      const meta = await sock.groupMetadata(String(payload.groupJid || ""));
      return {
        ok: true,
        id: meta.id,
        subject: meta.subject,
        desc: meta.desc || "",
        size: meta.participants?.length || 0,
        admins: (meta.participants || []).filter((p) => p.admin).map((p) => p.id),
      };
    }

    case "/group/invite_info": {
      requireConnected();
      const code = String(payload.code || "").replace(/^https?:\/\/chat\.whatsapp\.com\//, "").trim();
      if (!/^[A-Za-z0-9_-]{10,}$/.test(code)) throw new Error("Invalid WhatsApp invite code.");
      const info = await sock.groupGetInviteInfo(code);
      let thumbnailUrl = null;
      if (info?.id && typeof sock.profilePictureUrl === "function") {
        thumbnailUrl = await sock.profilePictureUrl(info.id, "image").catch(() => null);
      }
      return { ok: true, id: info.id, subject: info.subject, size: Number(info.size || 0), thumbnailUrl };
    }

    case "/group/revoke_code": {
      requireConnected();
      const code = await sock.groupRevokeInvite(String(payload.groupJid || ""));
      return { ok: true, link: `https://chat.whatsapp.com/${code}` };
    }

    case "/group/leave":
      requireConnected();
      await sock.groupLeave(String(payload.groupJid || ""));
      return { ok: true, left: payload.groupJid };

    case "/group/create": {
      requireConnected();
      const participants = Array.isArray(payload.participants) ? payload.participants : [];
      const created = await sock.groupCreate(String(payload.subject || "New Group"), participants);
      return { ok: true, id: created.id, subject: created.subject };
    }

    // 14-19: Participant & Admin Actions
    case "/group/participants": {
      requireConnected();
      const jid = String(payload.groupJid || "");
      const action = String(payload.action || "promote"); // add, remove, promote, demote
      const users = Array.isArray(payload.users) ? payload.users : [];
      const res = await sock.groupParticipantsUpdate(jid, users, action);
      return { ok: true, action, result: res };
    }

    case "/group/ephemeral":
      requireConnected();
      await sock.groupToggleEphemeral(String(payload.groupJid || ""), Number(payload.seconds || 0));
      return { ok: true, ephemeralSeconds: Number(payload.seconds || 0) };

    case "/group/member_add_mode":
      requireConnected();
      await sock.groupMemberAddMode(String(payload.groupJid || ""), String(payload.mode || "all_member_add"));
      return { ok: true, mode: payload.mode || "all_member_add" };

    case "/group/join_approval":
      requireConnected();
      await sock.groupJoinApprovalMode(String(payload.groupJid || ""), String(payload.mode || "off"));
      return { ok: true, mode: payload.mode || "off" };

    case "/group/admins_list": {
      requireConnected();
      const meta = await sock.groupMetadata(String(payload.groupJid || ""));
      const admins = (meta.participants || []).filter((p) => p.admin).map((p) => ({ id: p.id, role: p.admin }));
      return { ok: true, count: admins.length, admins };
    }

    case "/group/export_links": {
      requireConnected();
      const map = await sock.groupFetchAllParticipating();
      const links = [];
      for (const g of Object.values(map || {})) {
        try {
          const code = await sock.groupInviteCode(g.id);
          links.push({ id: g.id, subject: g.subject, link: `https://chat.whatsapp.com/${code}` });
        } catch {}
      }
      return { ok: true, count: links.length, links };
    }

    // 20-26: Messaging, Media & Chat Controls
    case "/msg/send": {
      requireConnected();
      const jid = String(payload.jid || "");
      const text = applySpintax(String(payload.text || ""));
      const sent = await sock.sendMessage(jid, { text });
      return { ok: true, id: sent?.key?.id || null };
    }

    case "/msg/send_image": {
      requireConnected();
      const jid = String(payload.jid || "");
      const url = String(payload.url || "");
      const caption = applySpintax(String(payload.caption || ""));
      const sent = await sock.sendMessage(jid, { image: { url }, caption });
      return { ok: true, id: sent?.key?.id || null };
    }

    case "/msg/send_video": {
      requireConnected();
      const jid = String(payload.jid || "");
      const url = String(payload.url || "");
      const caption = applySpintax(String(payload.caption || ""));
      const sent = await sock.sendMessage(jid, { video: { url }, caption });
      return { ok: true, id: sent?.key?.id || null };
    }

    case "/msg/send_doc": {
      requireConnected();
      const jid = String(payload.jid || "");
      const url = String(payload.url || "");
      const fileName = String(payload.fileName || "file.bin");
      const mimetype = String(payload.mimetype || "application/octet-stream");
      const sent = await sock.sendMessage(jid, { document: { url }, fileName, mimetype });
      return { ok: true, id: sent?.key?.id || null };
    }

    case "/chat/modify":
      requireConnected();
      await sock.chatModify(payload.mod || {}, String(payload.jid || ""));
      return { ok: true, jid: payload.jid };

    case "/chat/read_messages":
      requireConnected();
      await sock.readMessages(Array.isArray(payload.keys) ? payload.keys : []);
      return { ok: true };

    case "/user/check_exists": {
      requireConnected();
      const phones = Array.isArray(payload.phones) ? payload.phones : [];
      const res = await sock.onWhatsApp(...phones);
      return { ok: true, results: res };
    }

    // 27-32: Blast, Campaign & Job Controls
    case "/blast/gcast_all":
      return handleBlastAndJoinRoute("/blast/start", { ...payload, mode: "gcast" }, ctx);

    case "/blast/gstatus_all":
      return handleBlastAndJoinRoute("/blast/start", { ...payload, mode: "gstatus" }, ctx);

    case "/join/batch":
      return handleBlastAndJoinRoute("/join/start", payload, ctx);

    case "/campaign/quick_status":
      return handlePromoRoute("/campaign/status", payload, ctx);

    case "/campaign/quick_pause":
      return handlePromoRoute("/campaign/pause", payload, ctx);

    case "/campaign/quick_resume":
      return handlePromoRoute("/campaign/resume", payload, ctx);

    default:
      return null;
  }
}

// === DIRECT SOCKET PAIRING HANDLER (BYPASSES STALE WAIT TIMEOUT) ===
export async function handleDirectPairRoute(reqUrl, payload, ctx) {
  if (reqUrl !== "/pair/direct") return null;
  const { sessionId, requestPairingForSession } = ctx;
  if (typeof requestPairingForSession !== "function") {
    throw new Error("Shared pairing service is unavailable.");
  }
  const result = await requestPairingForSession(sessionId, payload.phone);
  return { ok: true, ...result };
}

// Group invite links use native WhatsApp preview metadata, not image-message attachments.
