import fs from "node:fs/promises";
import path from "node:path";
import { isDurableStateConfigured, readDurableState, writeDurableState } from "./durableStateStore.js";

const ROOT = path.resolve(process.env.WA_LINK_VAULT_DIR || "./data/link-vault");
const COMMUNITY_KEY = "void-spam-community-link-vault-v1";
let communityWriteQueue = Promise.resolve();

function ownerKey(userId) {
  const value = String(userId || "").replace(/[^0-9]/g, "");
  if (!value) throw new Error("A valid Telegram user ID is required.");
  return value;
}

function normalizeInvite(raw) {
  const value = String(raw || "").trim().replace(/[),.;]+$/, "");
  const match = value.match(/^https?:\/\/chat\.whatsapp\.com\/([A-Za-z0-9]{15,})(?:\?[^\s]*)?$/i);
  if (!match) throw new Error("Invalid WhatsApp invite URL. Expected https://chat.whatsapp.com/<invite-code>.");
  return { url: `https://chat.whatsapp.com/${match[1]}`, code: match[1] };
}

async function readVault(userId) {
  const file = path.join(ROOT, `${ownerKey(userId)}.json`);
  try {
    const data = JSON.parse(await fs.readFile(file, "utf8"));
    return Array.isArray(data.links) ? data.links : [];
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw new Error("The link vault could not be read. Its data was left untouched.");
  }
}

async function writeVault(userId, links) {
  await fs.mkdir(ROOT, { recursive: true });
  const file = path.join(ROOT, `${ownerKey(userId)}.json`);
  const temp = `${file}.tmp`;
  await fs.writeFile(temp, JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), links }, null, 2), { mode: 0o600 });
  await fs.rename(temp, file);
}

// Private user vault remains available for personal links.
export async function addVaultLinks(userId, rawLinks, source = "telegram") {
  const existing = await readVault(userId);
  const byCode = new Map(existing.map((item) => [item.code, item]));
  const added = [];
  const rejected = [];
  for (const raw of rawLinks) {
    try {
      const link = normalizeInvite(raw);
      if (byCode.has(link.code)) continue;
      const item = { ...link, source: String(source).slice(0, 40), status: "unverified", addedAt: new Date().toISOString() };
      byCode.set(link.code, item);
      added.push(item);
    } catch (error) {
      rejected.push({ value: String(raw).slice(0, 120), reason: error.message });
    }
  }
  const links = [...byCode.values()];
  await writeVault(userId, links);
  return { added: added.length, duplicates: rawLinks.length - added.length - rejected.length, rejected, total: links.length };
}

export async function listVaultLinks(userId) {
  return readVault(userId);
}

export async function clearVaultLinks(userId) {
  await writeVault(userId, []);
  return { cleared: true };
}

async function readCommunityState() {
  if (!isDurableStateConfigured()) throw new Error("The shared Community Vault requires Cloudflare D1. It is unavailable until durable storage is configured.");
  const saved = await readDurableState(COMMUNITY_KEY, { version: 1, links: [], updatedAt: null });
  return saved && Array.isArray(saved.links) ? saved : { version: 1, links: [], updatedAt: null };
}

async function writeCommunityState(state) {
  if (!isDurableStateConfigured()) throw new Error("The shared Community Vault requires Cloudflare D1. No links were saved.");
  await writeDurableState(COMMUNITY_KEY, state);
}

export async function addCommunityVaultLinks(rawLinks, source = "owner-import") {
  const operation = communityWriteQueue.then(async () => {
  const state = await readCommunityState();
  const byCode = new Map(state.links.map((item) => [item.code, item]));
  const rejected = [];
  let added = 0;
  let duplicates = 0;
  for (const raw of rawLinks) {
    try {
      const link = normalizeInvite(raw);
      if (byCode.has(link.code)) { duplicates++; continue; }
      byCode.set(link.code, {
        ...link,
        id: link.code,
        source: String(source).slice(0, 40),
        status: "unverified",
        addedAt: new Date().toISOString(),
        reports: 0,
      });
      added++;
    } catch (error) {
      rejected.push({ value: String(raw).slice(0, 120), reason: error.message });
    }
  }
  const links = [...byCode.values()];
  const updatedAt = new Date().toISOString();
  await writeCommunityState({ version: 1, links, updatedAt });
  return { added, duplicates, rejected, total: links.length, updatedAt };
  });
  communityWriteQueue = operation.catch(() => {});
  return operation;
}

export async function listCommunityVaultLinks({ query = "", offset = 0, limit = 10 } = {}) {
  const state = await readCommunityState();
  const term = String(query || "").trim().toLowerCase().slice(0, 80);
  const filtered = term
    ? state.links.filter((item) => item.code.toLowerCase().includes(term) || item.url.toLowerCase().includes(term) || String(item.category || "").toLowerCase().includes(term) || String(item.label || "").toLowerCase().includes(term))
    : state.links;
  const start = Math.max(0, Math.floor(Number(offset) || 0));
  const size = Math.min(25, Math.max(1, Math.floor(Number(limit) || 10)));
  return {
    links: filtered.slice(start, start + size),
    total: filtered.length,
    offset: start,
    limit: size,
    updatedAt: state.updatedAt,
  };
}

export function normalizeVaultInvite(raw) {
  return normalizeInvite(raw);
}

export async function getCommunityVaultLinksByCodes(codes = []) {
  const state = await readCommunityState();
  const wanted = new Set(codes.map((value) => String(value)));
  return state.links.filter((item) => wanted.has(item.code));
}
