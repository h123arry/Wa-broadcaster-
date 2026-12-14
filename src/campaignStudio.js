import { isDurableStateConfigured, readDurableState, writeDurableState } from "./durableStateStore.js";

const STORE_KEY = "campaign-studio-v1";
const sessions = new Map();
let writeQueue = Promise.resolve();

function sessionState(sessionId) {
  const key = String(sessionId || "default");
  if (!sessions.has(key)) sessions.set(key, { audience: [], templates: [] });
  return sessions.get(key);
}

async function persist() {
  if (!isDurableStateConfigured()) return false;
  const snapshot = [...sessions.entries()].map(([sessionId, state]) => [sessionId, state]);
  const operation = writeQueue.then(() => writeDurableState(STORE_KEY, snapshot));
  writeQueue = operation.catch(() => {});
  await operation;
  return true;
}

export async function restoreCampaignStudio() {
  if (!isDurableStateConfigured()) return false;
  const saved = await readDurableState(STORE_KEY, []);
  for (const [sessionId, state] of Array.isArray(saved) ? saved : []) {
    if (!sessionId || !state || typeof state !== "object") continue;
    sessions.set(String(sessionId), {
      audience: Array.isArray(state.audience) ? state.audience : [],
      templates: Array.isArray(state.templates) ? state.templates : [],
    });
  }
  return true;
}

function normalizeJid(value) {
  const raw = String(value || "").trim();
  const jid = /^[1-9][0-9]{7,14}$/.test(raw) ? raw + "@s.whatsapp.net" : raw;
  if (!/^[0-9-]{5,40}@(s\.whatsapp\.net|g\.us)$/.test(jid)) {
    throw new Error("Recipient must be an explicit WhatsApp phone JID or group JID.");
  }
  return jid;
}

function normalizeTags(value) {
  const tags = [...new Set((Array.isArray(value) ? value : String(value || "").split(","))
    .map((item) => String(item).trim().toLowerCase())
    .filter(Boolean))];
  if (tags.length > 12 || tags.some((tag) => tag.length > 32 || !/^[a-z0-9_-]+$/.test(tag))) {
    throw new Error("Use up to 12 tags, each containing only letters, numbers, _ or - (maximum 32 characters).");
  }
  return tags;
}

export async function handleCampaignStudioRoute(route, payload = {}, { sessionId = "default", isOptedOut = () => false } = {}) {
  const state = sessionState(sessionId);

  if (route === "/studio/audience/import") {
    const rows = Array.isArray(payload.contacts) ? payload.contacts : [];
    if (!rows.length || rows.length > 500) throw new Error("Import 1–500 explicit contacts per batch.");
    const byJid = new Map(state.audience.map((row) => [row.jid, row]));
    let added = 0;
    let updated = 0;
    let rejected = 0;
    for (const input of rows) {
      try {
        const jid = normalizeJid(input?.jid);
        const name = String(input?.name || "").trim().slice(0, 80);
        const tags = normalizeTags(input?.tags);
        const source = String(input?.consentSource || "").trim().slice(0, 180);
        if (input?.consent !== true || !source) throw new Error("Explicit consent confirmation and its source are required.");
        const previous = byJid.get(jid);
        byJid.set(jid, {
          jid, name, tags, consent: true, consentSource: source,
          consentAt: previous?.consentAt || new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          lastCampaignAt: previous?.lastCampaignAt || null,
          status: "active",
        });
        if (previous) updated++;
        else added++;
      } catch { rejected++; }
    }
    const previousAudience = state.audience;
    state.audience = [...byJid.values()].slice(-5000);
    try { await persist(); } catch (error) { state.audience = previousAudience; throw error; }
    return { ok: true, added, updated, rejected, total: state.audience.length, persistence: isDurableStateConfigured() ? "durable" : "volatile" };
  }

  if (route === "/studio/audience/list") {
    const tag = String(payload.tag || "").trim().toLowerCase();
    const query = String(payload.query || "").trim().toLowerCase();
    const rows = state.audience.filter((row) => (!tag || row.tags.includes(tag)) &&
      (!query || row.jid.toLowerCase().includes(query) || row.name.toLowerCase().includes(query)));
    const active = rows.filter((row) => row.consent && row.status === "active" && !isOptedOut(row.jid));
    return {
      ok: true, total: state.audience.length, matched: rows.length,
      eligible: active.length,
      optedOut: rows.filter((row) => isOptedOut(row.jid) || row.status === "opted_out").length,
      contacts: rows.slice(0, 100).map(({ jid, name, tags, consentAt, consentSource, lastCampaignAt, status }) =>
        ({ jid, name, tags, consentAt, consentSource, lastCampaignAt, status })),
      tags: [...new Set(state.audience.flatMap((row) => row.tags))].sort(),
      tagStats: [...new Set(state.audience.flatMap((row) => row.tags))].sort().map((name) => {
        const tagged = state.audience.filter((row) => row.tags.includes(name));
        return { name, total: tagged.length, eligible: tagged.filter((row) => row.consent && row.status === "active" && !isOptedOut(row.jid)).length };
      }),
      persistence: isDurableStateConfigured() ? "durable" : "volatile",
    };
  }

  if (route === "/studio/audience/resolve") {
    const tag = String(payload.tag || "").trim().toLowerCase();
    if (!tag || !/^[a-z0-9_-]{1,32}$/.test(tag)) throw new Error("Provide one valid audience tag.");
    const cooldownDays = Math.min(90, Math.max(1, Number(payload.cooldownDays) || 7));
    const cutoff = Date.now() - cooldownDays * 86400000;
    const contacts = state.audience.filter((row) => row.consent === true && row.status === "active" &&
      row.tags.includes(tag) && !isOptedOut(row.jid) &&
      (!row.lastCampaignAt || Date.parse(row.lastCampaignAt) < cutoff));
    return {
      ok: true, tag, cooldownDays, total: contacts.length,
      targets: contacts.slice(0, 200).map((row) => row.jid),
      excludedByFrequencyCap: state.audience.filter((row) => row.tags.includes(tag) && row.lastCampaignAt && Date.parse(row.lastCampaignAt) >= cutoff).length,
      requiresConfirmation: true,
    };
  }

  if (route === "/studio/audience/remove") {
    const jid = normalizeJid(payload.jid);
    const previousAudience = state.audience;
    const before = previousAudience.length;
    state.audience = previousAudience.filter((row) => row.jid !== jid);
    try { await persist(); } catch (error) { state.audience = previousAudience; throw error; }
    return { ok: true, removed: before - state.audience.length, total: state.audience.length };
  }

  if (route === "/studio/audience/contact") {
    const jid = normalizeJid(payload.jid);
    const row = state.audience.find((item) => item.jid === jid);
    return { ok: true, contact: row ? { jid: row.jid, name: row.name, tags: row.tags, consent: row.consent, status: row.status } : null };
  }

  if (route === "/studio/audience/renew-consent") {
    const jid = normalizeJid(payload.jid);
    const consentSource = String(payload.consentSource || "").trim().slice(0, 180);
    if (!consentSource) throw new Error("A renewed-consent source is required before reactivating a recipient.");
    const row = state.audience.find((item) => item.jid === jid);
    if (row) {
      const previous = { ...row, tags: [...row.tags] };
      row.consent = true;
      row.status = "active";
      row.consentSource = consentSource;
      row.consentAt = new Date().toISOString();
      row.updatedAt = row.consentAt;
      try { await persist(); } catch (error) { Object.assign(row, previous); throw error; }
    }
    return { ok: true, jid, recorded: Boolean(row), consentSource };
  }

  if (route === "/studio/audience/mark-sent") {
    const jids = [...new Set((Array.isArray(payload.jids) ? payload.jids : []).map(normalizeJid))];
    const previousAudience = state.audience.map((row) => ({ ...row, tags: [...row.tags] }));
    const now = new Date().toISOString();
    for (const row of state.audience) if (jids.includes(row.jid)) row.lastCampaignAt = now;
    try { await persist(); } catch (error) { state.audience = previousAudience; throw error; }
    return { ok: true, updated: jids.length };
  }

  if (route === "/studio/template/save") {
    const name = String(payload.name || "").trim().toLowerCase();
    const text = String(payload.text || "").trim();
    if (!/^[a-z0-9_-]{2,32}$/.test(name)) throw new Error("Template name must be 2–32 letters, numbers, _ or -.");
    if (!text || text.length > 4000) throw new Error("Template text must contain 1–4,000 characters.");
    const previousTemplates = state.templates;
    const existing = previousTemplates.find((item) => item.name === name);
    const template = { id: existing?.id || "tpl_" + name, name, text, updatedAt: new Date().toISOString() };
    state.templates = [...previousTemplates.filter((item) => item.name !== name), template].slice(-100);
    try { await persist(); } catch (error) { state.templates = previousTemplates; throw error; }
    return { ok: true, template, total: state.templates.length };
  }

  if (route === "/studio/template/list") {
    return { ok: true, templates: state.templates.map(({ id, name, text, updatedAt }) => ({ id, name, text, updatedAt })) };
  }

  if (route === "/studio/template/get") {
    const name = String(payload.name || "").trim().toLowerCase();
    const template = state.templates.find((item) => item.name === name || item.id === name);
    if (!template) throw new Error("Template not found. Use /templates to see saved templates.");
    return { ok: true, template };
  }

  if (route === "/studio/template/delete") {
    const name = String(payload.name || "").trim().toLowerCase();
    const previousTemplates = state.templates;
    const before = previousTemplates.length;
    state.templates = previousTemplates.filter((item) => item.name !== name && item.id !== name);
    try { await persist(); } catch (error) { state.templates = previousTemplates; throw error; }
    return { ok: true, deleted: before - state.templates.length };
  }

  if (route === "/studio/analytics") {
    const history = Array.isArray(payload.history) ? payload.history : [];
    const total = history.reduce((sum, row) => sum + Number(row.total || 0), 0);
    const sent = history.reduce((sum, row) => sum + Number(row.sent || 0), 0);
    const failed = history.reduce((sum, row) => sum + Number(row.failed || 0), 0);
    return {
      ok: true, campaigns: history.length, total, sent, failed,
      successRate: sent + failed ? Math.round(sent / (sent + failed) * 100) : 0,
      audience: state.audience.length,
      eligibleAudience: state.audience.filter((row) => row.consent && row.status === "active" && !isOptedOut(row.jid)).length,
      tags: [...new Set(state.audience.flatMap((row) => row.tags))].length,
      templates: state.templates.length,
    };
  }

  return null;
}
