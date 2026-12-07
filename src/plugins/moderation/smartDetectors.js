import fs from "node:fs/promises";
import path from "node:path";

const BADWORDS_FILE = path.resolve("./badwords.json");
const WARNS_FILE = path.resolve("./warns_store.json");

async function loadJson(filePath, fallback) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

async function saveJson(filePath, data) {
  await fs.writeFile(filePath, JSON.stringify(data, null, 2));
}

export default {
  name: "smart-detectors",
  category: "moderation",
  description: "Badword/caps/emoji flood auto-detectors, document detector & warning tracker",
  commands: [
    {
      name: "addbadword",
      desc: "Add a word to the auto-detect filter: `!addbadword <word>`",
      run: async ({ sock, jid }, args) => {
        const word = (args || "").trim().toLowerCase();
        if (!word) return sock.sendMessage(jid, { text: "⚠️ Usage: `!addbadword <word>`" });
        const list = await loadJson(BADWORDS_FILE, []);
        if (!list.includes(word)) {
          list.push(word);
          await saveJson(BADWORDS_FILE, list);
        }
        await sock.sendMessage(jid, { text: `🛡️ Added \`${word}\` to auto-detect filter (${list.length} total).` });
      },
    },
    {
      name: "delbadword",
      desc: "Remove a word from the auto-detect filter: `!delbadword <word>`",
      run: async ({ sock, jid }, args) => {
        const word = (args || "").trim().toLowerCase();
        if (!word) return sock.sendMessage(jid, { text: "⚠️ Usage: `!delbadword <word>`" });
        const list = await loadJson(BADWORDS_FILE, []);
        const next = list.filter((w) => w !== word);
        await saveJson(BADWORDS_FILE, next);
        await sock.sendMessage(jid, { text: `🗑️ Removed \`${word}\` from filter (${next.length} left).` });
      },
    },
    {
      name: "warn",
      desc: "Issue a warning to quoted/mentioned user in group",
      run: async ({ sock, jid, isGroup, quotedSender, mentions }, args) => {
        if (!isGroup) return sock.sendMessage(jid, { text: "⚠️ Use this inside a group." });
        const target = mentions[0] || quotedSender;
        if (!target) return sock.sendMessage(jid, { text: "⚠️ Reply to or @mention a user with `!warn [reason]`." });
        const reason = (args || "").trim() || "Rule violation";
        const store = await loadJson(WARNS_FILE, {});
        store[jid] = store[jid] || {};
        store[jid][target] = store[jid][target] || [];
        store[jid][target].push({ reason, at: new Date().toISOString() });
        await saveJson(WARNS_FILE, store);
        const count = store[jid][target].length;
        await sock.sendMessage(
          jid,
          {
            text: `⚠️ *Warning #${count}* issued to @${target.split("@")[0]}\n• Reason: *${reason}*`,
            mentions: [target],
          }
        );
      },
    },
    {
      name: "warns",
      desc: "Check warning count for quoted/mentioned user",
      run: async ({ sock, jid, isGroup, quotedSender, mentions, sender }) => {
        if (!isGroup) return sock.sendMessage(jid, { text: "⚠️ Use this inside a group." });
        const target = mentions[0] || quotedSender || sender;
        const store = await loadJson(WARNS_FILE, {});
        const list = store?.[jid]?.[target] || [];
        await sock.sendMessage(
          jid,
          {
            text: `📋 @${target.split("@")[0]} has *${list.length}* warning(s).`,
            mentions: [target],
          }
        );
      },
    },
    {
      name: "clearwarns",
      desc: "Reset warnings for quoted/mentioned user",
      run: async ({ sock, jid, isGroup, quotedSender, mentions }) => {
        if (!isGroup) return sock.sendMessage(jid, { text: "⚠️ Use this inside a group." });
        const target = mentions[0] || quotedSender;
        if (!target) return sock.sendMessage(jid, { text: "⚠️ Reply to or @mention a user to clear warnings." });
        const store = await loadJson(WARNS_FILE, {});
        if (store?.[jid]?.[target]) delete store[jid][target];
        await saveJson(WARNS_FILE, store);
        await sock.sendMessage(
          jid,
          {
            text: `✅ Cleared warnings for @${target.split("@")[0]}.`,
            mentions: [target],
          }
        );
      },
    },
  ],
  detectors: [
    {
      id: "detect-badwords",
      label: "Custom Badword Filter Detector",
      test: async ({ fromMe, text }) => {
        if (fromMe || !text) return false;
        const list = await loadJson(BADWORDS_FILE, []);
        const lower = text.toLowerCase();
        return list.find((w) => w && lower.includes(w)) || false;
      },
      run: async ({ sock, jid, sender, msg }, hitWord) => {
        await sock.sendMessage(
          jid,
          {
            text: `🛡️ *Auto-Detect:* Filtered term \`${hitWord}\` spotted from @${sender.split("@")[0]}.`,
            mentions: [sender],
          },
          { quoted: msg }
        );
      },
    },
    {
      id: "detect-caps-scream",
      label: "All-Caps Shout Auto-Detector",
      test: ({ fromMe, isGroup, text }) => {
        if (fromMe || !isGroup || !text) return false;
        const letters = text.replace(/[^A-Za-z]/g, "");
        if (letters.length < 18) return false;
        const upperCount = letters.replace(/[^A-Z]/g, "").length;
        return upperCount / letters.length >= 0.85;
      },
      run: async ({ sock, jid, sender, msg }) => {
        await sock.sendMessage(
          jid,
          {
            text: `🔠 *Auto-Detect:* Heavy ALL-CAPS detected from @${sender.split("@")[0]}.`,
            mentions: [sender],
          },
          { quoted: msg }
        );
      },
    },
    {
      id: "detect-data-doc",
      label: "CSV / JSON / TXT Document Auto-Detector",
      test: ({ fromMe, msg }) => {
        if (fromMe) return false;
        const doc = msg?.message?.documentMessage;
        return Boolean(doc?.fileName && /\.(csv|json|txt|log)$/i.test(doc.fileName));
      },
      run: async ({ sock, jid, msg }) => {
        const doc = msg.message.documentMessage;
        const kb = (Number(doc.fileLength || 0) / 1024).toFixed(1);
        await sock.sendMessage(
          jid,
          {
            text: `📄 *Auto-Detect:* Data file *${doc.fileName}* (${kb} KB) received.`,
          },
          { quoted: msg }
        );
      },
    },
  ],
};
