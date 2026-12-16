import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isDurableStateConfigured, readDurableState, writeDurableState } from "./durableStateStore.js";

const DATA_DIR = path.resolve(process.env.BOT_DATA_DIR || "./data");
const STATE_FILE = path.join(DATA_DIR, "expansion-state.json");
const AUDIT_FILE = path.join(DATA_DIR, "audit.log.json");
const STATE_KEY = "expansion-state-v1";
const AUDIT_KEY = "expansion-audit-v1";
let writeQueue = Promise.resolve();

function serializeWrite(operation) {
  const pending = writeQueue.then(operation, operation);
  writeQueue = pending.catch(() => {});
  return pending;
}

async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, "utf8")); }
  catch (error) { if (error?.code === "ENOENT") return fallback; throw error; }
}

async function atomicJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + process.pid + "." + randomUUID() + ".tmp";
  try {
    await fs.writeFile(temp, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600, flag: "wx" });
    await fs.rename(temp, file);
    await fs.chmod(file, 0o600).catch(() => {});
  } finally {
    await fs.rm(temp, { force: true }).catch(() => {});
  }
}

const emptyState = () => ({ workflows: [], leads: [], aiHistory: {}, aiAutoReply: {}, aiAutoReplyConsent: {}, featureFlags: {}, updatedAt: null });

function normalizeState(value) {
  const state = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  return {
    ...emptyState(),
    ...state,
    workflows: Array.isArray(state.workflows) ? state.workflows : [],
    leads: Array.isArray(state.leads) ? state.leads : [],
    aiHistory: state.aiHistory && typeof state.aiHistory === "object" && !Array.isArray(state.aiHistory) ? state.aiHistory : {},
    aiAutoReply: state.aiAutoReply && typeof state.aiAutoReply === "object" && !Array.isArray(state.aiAutoReply) ? state.aiAutoReply : {},
    aiAutoReplyConsent: state.aiAutoReplyConsent && typeof state.aiAutoReplyConsent === "object" && !Array.isArray(state.aiAutoReplyConsent) ? state.aiAutoReplyConsent : {},
    featureFlags: state.featureFlags && typeof state.featureFlags === "object" && !Array.isArray(state.featureFlags) ? state.featureFlags : {},
  };
}

async function loadState() {
  if (isDurableStateConfigured()) return normalizeState(await readDurableState(STATE_KEY, emptyState()));
  return normalizeState(await readJson(STATE_FILE, emptyState()));
}

async function saveState(state) {
  state.updatedAt = new Date().toISOString();
  if (isDurableStateConfigured()) {
    await writeDurableState(STATE_KEY, state);
    return state;
  }
  await atomicJson(STATE_FILE, state);
  return state;
}

export async function readExpansionState() {
  return loadState();
}

export async function writeExpansionState(state) {
  return serializeWrite(async () => saveState(normalizeState(state)));
}

// Apply read-modify-write changes in one serialized transaction. This prevents
// concurrent workflow and AI updates from overwriting one another in-process.
export async function updateExpansionState(mutator) {
  if (typeof mutator !== "function") throw new TypeError("Expansion state mutator must be a function.");
  return serializeWrite(async () => {
    const state = await loadState();
    const result = await mutator(state);
    await saveState(state);
    return result;
  });
}

export async function appendAudit(event) {
  return serializeWrite(async () => {
    const rows = isDurableStateConfigured()
      ? await readDurableState(AUDIT_KEY, [])
      : await readJson(AUDIT_FILE, []);
    const next = [...(Array.isArray(rows) ? rows : []), { at: new Date().toISOString(), ...event }].slice(-500);
    if (isDurableStateConfigured()) await writeDurableState(AUDIT_KEY, next);
    else await atomicJson(AUDIT_FILE, next);
  });
}

export async function readAudit(limit = 20) {
  const rows = isDurableStateConfigured()
    ? await readDurableState(AUDIT_KEY, [])
    : await readJson(AUDIT_FILE, []);
  return (Array.isArray(rows) ? rows : []).slice(-Math.max(1, Math.min(100, Number(limit) || 20))).reverse();
}

export function isConfiguredOwner(sender) {
  const allowed = String(process.env.BOT_OWNER_JIDS || "")
    .split(",").map((v) => v.trim()).filter(Boolean);
  return Boolean(sender && allowed.includes(String(sender)));
}

function normalizeOwnerJid(value) {
  return String(value || "").replace(/:\\d+@/, "@").trim();
}

export function isSessionOwner(sender, sessionOwner) {
  const actor = normalizeOwnerJid(sender);
  const owner = normalizeOwnerJid(sessionOwner);
  return Boolean(actor && owner && actor === owner);
}

export function requireOwner(sender, sessionOwner = "") {
  if (!isConfiguredOwner(sender) && !isSessionOwner(sender, sessionOwner)) {
    throw new Error("This action is restricted to the owner of the current WhatsApp account.");
  }
}
