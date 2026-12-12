import fs from "node:fs/promises";
import path from "node:path";

const DATA_DIR = path.resolve(process.env.BOT_DATA_DIR || "./data");
const STATE_FILE = path.join(DATA_DIR, "expansion-state.json");
const AUDIT_FILE = path.join(DATA_DIR, "audit.log.json");

async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, "utf8")); }
  catch (error) { if (error?.code === "ENOENT") return fallback; throw error; }
}

async function atomicJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + process.pid + ".tmp";
  await fs.writeFile(temp, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 });
  await fs.rename(temp, file);
  await fs.chmod(file, 0o600).catch(() => {});
}

export async function readExpansionState() {
  return readJson(STATE_FILE, { workflows: [], aiHistory: {}, featureFlags: {}, updatedAt: null });
}

export async function writeExpansionState(state) {
  state.updatedAt = new Date().toISOString();
  await atomicJson(STATE_FILE, state);
  return state;
}

export async function appendAudit(event) {
  const rows = await readJson(AUDIT_FILE, []);
  rows.push({ at: new Date().toISOString(), ...event });
  await atomicJson(AUDIT_FILE, rows.slice(-500));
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
