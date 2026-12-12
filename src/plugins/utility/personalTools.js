import fs from "node:fs/promises";
import path from "node:path";

const ROOT = path.resolve(process.env.BOT_DATA_DIR || "./data");
const FILE = path.join(ROOT, "personal-tools.json");

async function readStore() {
  try {
    const value = JSON.parse(await fs.readFile(FILE, "utf8"));
    return { contacts: Array.isArray(value.contacts) ? value.contacts : [], replies: Array.isArray(value.replies) ? value.replies : [] };
  } catch (error) {
    if (error?.code === "ENOENT") return { contacts: [], replies: [] };
    throw new Error("Personal tools storage could not be read; existing data was left untouched.");
  }
}

async function writeStore(store) {
  await fs.mkdir(ROOT, { recursive: true, mode: 0o700 });
  const temp = FILE + "." + process.pid + ".tmp";
  await fs.writeFile(temp, JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), ...store }, null, 2), { mode: 0o600 });
  await fs.rename(temp, FILE);
  await fs.chmod(FILE, 0o600).catch(() => {});
}

function clean(value, max = 500) { return String(value || "").trim().slice(0, max); }
function ownerKey(sender, sessionId) { return String(sender || "") + "|" + String(sessionId || "default"); }

export default {
  name: "personal-tools",
  category: "utility",
  description: "Saved replies, reusable message templates and a private contact book",
  commands: [
    {
      name: "quickreply",
      aliases: ["savedreply", "template"],
      desc: "Save/list/use/delete reusable replies: !quickreply add name | message",
      run: async ({ sock, jid, sender, sessionId }, args) => {
        const [action = "list", ...parts] = String(args || "").trim().split(/\\s+/);
        const key = ownerKey(sender, sessionId);
        const store = await readStore();
        const rows = store.replies.filter((row) => row.owner === key);
        if (action === "list") {
          return sock.sendMessage(jid, { text: rows.length
            ? "📝 YOUR SAVED REPLIES\\n" + rows.map((row, i) => `${i + 1}. ${row.name}\\n   ${row.text}`).join("\\n")
            : "No saved replies yet. Add one with !quickreply add name | message" });
        }
        if (action === "add") {
          const raw = parts.join(" ");
          const [nameRaw, ...body] = raw.split("|");
          const name = clean(nameRaw, 40).toLowerCase();
          const text = clean(body.join("|"), 1000);
          if (!/^[a-z0-9][a-z0-9 _-]{0,39}$/.test(name) || !text) return sock.sendMessage(jid, { text: "Usage: !quickreply add name | message (up to 1,000 characters)" });
          const existing = store.replies.find((row) => row.owner === key && row.name === name);
          if (existing) existing.text = text;
          else store.replies.push({ id: "qr_" + Date.now().toString(36), owner: key, name, text, createdAt: new Date().toISOString() });
          await writeStore(store);
          return sock.sendMessage(jid, { text: `Saved reply "${name}" ${existing ? "updated" : "created"}.` });
        }
        if (action === "use") {
          const name = clean(parts.join(" "), 40).toLowerCase();
          const row = rows.find((item) => item.name === name);
          return sock.sendMessage(jid, { text: row ? row.text : "Saved reply not found. Use !quickreply list." });
        }
        if (action === "delete") {
          const name = clean(parts.join(" "), 40).toLowerCase();
          const before = store.replies.length;
          store.replies = store.replies.filter((row) => !(row.owner === key && row.name === name));
          if (before === store.replies.length) return sock.sendMessage(jid, { text: "Saved reply not found." });
          await writeStore(store);
          return sock.sendMessage(jid, { text: `Deleted saved reply "${name}".` });
        }
        return sock.sendMessage(jid, { text: "Use !quickreply list, add name | message, use name, or delete name." });
      },
    },
    {
      name: "contacts",
      aliases: ["contactbook", "mycontacts"],
      desc: "Manage your private contacts: add/list/search/delete",
      run: async ({ sock, jid, sender, sessionId }, args) => {
        const [action = "list", ...parts] = String(args || "").trim().split(/\\s+/);
        const key = ownerKey(sender, sessionId);
        const store = await readStore();
        const rows = store.contacts.filter((row) => row.owner === key);
        if (action === "list" || action === "search") {
          const query = clean(parts.join(" "), 80).toLowerCase();
          const matches = (action === "search" ? rows.filter((row) => (row.name + " " + row.phone).toLowerCase().includes(query)) : rows).slice(0, 60);
          return sock.sendMessage(jid, { text: matches.length
            ? "📇 YOUR CONTACTS\\n" + matches.map((row, i) => `${i + 1}. ${row.name} · +${row.phone}${row.note ? "\\n   " + row.note : ""}`).join("\\n")
            : "No matching contacts. Add one with !contacts add 2348012345678 | Name | Note" });
        }
        if (action === "add") {
          const [phoneRaw, nameRaw, ...noteParts] = parts.join(" ").split("|");
          const phone = clean(phoneRaw, 20).replace(/\\D/g, "");
          const name = clean(nameRaw, 60);
          const note = clean(noteParts.join("|"), 160);
          if (!/^[1-9]\\d{7,14}$/.test(phone) || !name) return sock.sendMessage(jid, { text: "Usage: !contacts add 2348012345678 | Name | optional note" });
          const existing = store.contacts.find((row) => row.owner === key && row.phone === phone);
          if (existing) { existing.name = name; existing.note = note; }
          else store.contacts.push({ id: "ct_" + Date.now().toString(36), owner: key, phone, name, note, createdAt: new Date().toISOString() });
          await writeStore(store);
          return sock.sendMessage(jid, { text: `Contact ${name} saved.` });
        }
        if (action === "delete") {
          const phone = clean(parts.join(" "), 20).replace(/\\D/g, "");
          const before = store.contacts.length;
          store.contacts = store.contacts.filter((row) => !(row.owner === key && row.phone === phone));
          if (before === store.contacts.length) return sock.sendMessage(jid, { text: "Contact not found." });
          await writeStore(store);
          return sock.sendMessage(jid, { text: "Contact deleted." });
        }
        return sock.sendMessage(jid, { text: "Use !contacts list, search name, add phone | name | note, or delete phone." });
      },
    },
  ],
};
