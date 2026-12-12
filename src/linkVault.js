import fs from "node:fs/promises";
import path from "node:path";

const ROOT = path.resolve(process.env.WA_LINK_VAULT_DIR || "./data/link-vault");

function ownerKey(userId) {
  const value = String(userId || "").replace(/[^0-9]/g, "");
  if (!value) throw new Error("A valid Telegram user ID is required.");
  return value;
}

function normalizeInvite(raw) {
  const value = String(raw || "").trim();
  const match = value.match(/^https?:\/\/chat\.whatsapp\.com\/([A-Za-z0-9]{15,})(?:\?.*)?$/i);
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

export function normalizeVaultInvite(raw) {
  return normalizeInvite(raw);
}
