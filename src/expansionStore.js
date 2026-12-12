import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

const DATA_DIR = path.resolve(process.env.BOT_DATA_DIR || "./data");
const STATE_FILE = path.join(DATA_DIR, "expansion-state.json");
const AUDIT_FILE = path.join(DATA_DIR, "audit.log.json");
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

const emptyState = () => ({ workflows: [], aiHistory: {}, featureFlags: {}, updatedAt: null });

export async function readExpansionState() {
  return readJson(STATE_FILE, emptyState());
}

export async function writeExpansionState(state) {
  return serializeWrite(async () => {
    state.updatedAt = new Date().toISOString();
    await atomicJson(STATE_FILE, state);
    return state;
  });
}

// Apply read-modify-write changes in one serialized transaction. This prevents
// concurrent workflow and AI updates from overwriting one another in-process.
export async function updateExpansionState(mutator) {
  if (typeof mutator !== "function") throw new TypeError("Expansion state mutator must be a function.");
  return serializeWrite(async () => {
    const state = await readJson(STATE_FILE, emptyState());
    const result = await mutator(state);
    state.updatedAt = new Date().toISOString();
    await atomicJson(STATE_FILE, state);
    return result;
  });
}

export async function appendAudit(event) {
  return serializeWrite(async () => {
    const rows = await readJson(AUDIT_FILE, []);
    rows.push({ at: new Date().toISOString(), ...event });
    await atomicJson(AUDIT_FILE, rows.slice(-500));
  });
}

export async function readAudit(limit = 20) {
  const rows = await readJson(AUDIT_FILE, []);
  return rows.slice(-Math.max(1, Math.min(100, Number(limit) || 20))).reverse();
}

export function isConfiguredOwner(sender) {
  const allowed = String(process.env.BOT_OWNER_JIDS || "")
    .split(",").map((v) => v.trim()).filter(Boolean);
  return Boolean(sender && allowed.includes(String(sender)));
}

export function requireOwner(sender) {
  if (!isConfiguredOwner(sender)) throw new Error("This action is restricted to the bot owner. Set BOT_OWNER_JIDS to your WhatsApp JID to enable owner controls.");
}
