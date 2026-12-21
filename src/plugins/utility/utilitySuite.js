import crypto from "node:crypto";

function evalSpintax(input = "") {
  let out = String(input);
  let guard = 0;
  while (/\{[^{}]+\}/.test(out) && guard++ < 50) {
    out = out.replace(/\{([^{}]+)\}/g, (_, group) => {
      const parts = group.split("|");
      return parts[Math.floor(Math.random() * parts.length)];
    });
  }
  return out;
}

function safeMath(expr) {
  const cleaned = String(expr || "").replace(/[^0-9+\-*/().%\s]/g, "").trim();
  if (!cleaned) throw new Error("Empty math expression");
  return Function(`"use strict"; return (${cleaned});`)();
}

export default {
  name: "utility-suite",
  category: "utility",
  description: "Spintax, math, encoding, hashing, word count, IDs & time utilities",
  commands: [
    {
      name: "spin",
      desc: "Evaluate nested spintax: `.spin {Hello|Hi} {Harrison|friend}!`",
      run: async ({ sock, jid }, args) => {
        if (!args.trim()) return sock.sendMessage(jid, { text: "⚠️ Usage: `.spin {Option A|Option B}`" });
        await sock.sendMessage(jid, { text: evalSpintax(args) });
      },
    },
    {
      name: "calc",
      aliases: ["math", "calculator"],
      desc: "Evaluate arithmetic expression: `!calc (240 / 60) * 15`",
      run: async ({ sock, jid }, args) => {
        try {
          const val = safeMath(args);
          await sock.sendMessage(jid, { text: `🧮 \`${args.trim()}\` = *${val}*` });
        } catch (err) {
          await sock.sendMessage(jid, { text: `❌ Invalid expression: ${err.message}` });
        }
      },
    },
    {
      name: "base64",
      desc: "Encode or decode base64: `!base64 enc <text>` or `!base64 dec <b64>`",
      run: async ({ sock, jid }, args) => {
        const [mode, ...rest] = (args || "").trim().split(/\s+/);
        const payload = rest.join(" ");
        if (!payload || !["enc", "dec"].includes((mode || "").toLowerCase())) {
          return sock.sendMessage(jid, { text: "⚠️ Usage: `.base64 enc hello` or `.base64 dec aGVsbG8=`" });
        }
        const out =
          mode.toLowerCase() === "enc"
            ? Buffer.from(payload, "utf8").toString("base64")
            : Buffer.from(payload, "base64").toString("utf8");
        await sock.sendMessage(jid, { text: `\`${out}\`` });
      },
    },
    {
      name: "hash",
      desc: "Generate SHA-256 or MD5 hash: `!hash sha256 <text>`",
      run: async ({ sock, jid }, args) => {
        const [algoRaw, ...rest] = (args || "").trim().split(/\s+/);
        const algo = ["sha256", "sha1", "md5"].includes((algoRaw || "").toLowerCase())
          ? algoRaw.toLowerCase()
          : "sha256";
        const text = (["sha256", "sha1", "md5"].includes((algoRaw || "").toLowerCase()) ? rest.join(" ") : args).trim();
        if (!text) return sock.sendMessage(jid, { text: "⚠️ Usage: `.hash sha256 my text`" });
        const digest = crypto.createHash(algo).update(text).digest("hex");
        await sock.sendMessage(jid, { text: `🔐 *${algo.toUpperCase()}:*\n\`${digest}\`` });
      },
    },
    {
      name: "uuid",
      aliases: ["randid"],
      desc: "Generate a random UUID v4",
      run: async ({ sock, jid }) => {
        await sock.sendMessage(jid, { text: `🆔 \`${crypto.randomUUID()}\`` });
      },
    },
    {
      name: "count",
      aliases: ["wc", "wordcount"],
      desc: "Count characters, words & lines in text or quoted message",
      run: async ({ sock, jid, quotedText }, args) => {
        const src = (args || quotedText || "").trim();
        if (!src) return sock.sendMessage(jid, { text: "⚠️ Provide text or reply to a message." });
        const chars = src.length;
        const words = src.split(/\s+/).filter(Boolean).length;
        const lines = src.split(/\r?\n/).length;
        await sock.sendMessage(jid, { text: `📝 *Text Stats:* ${words} words • ${chars} chars • ${lines} lines` });
      },
    },
    {
      name: "reverse",
      desc: "Reverse text string",
      run: async ({ sock, jid, quotedText }, args) => {
        const src = (args || quotedText || "").trim();
        if (!src) return sock.sendMessage(jid, { text: "⚠️ Provide text to reverse." });
        await sock.sendMessage(jid, { text: [...src].reverse().join("") });
      },
    },
    {
      name: "upper",
      desc: "Convert text to UPPERCASE",
      run: async ({ sock, jid, quotedText }, args) => {
        const src = (args || quotedText || "").trim();
        if (!src) return sock.sendMessage(jid, { text: "⚠️ Provide text." });
        await sock.sendMessage(jid, { text: src.toUpperCase() });
      },
    },
    {
      name: "lower",
      desc: "Convert text to lowercase",
      run: async ({ sock, jid, quotedText }, args) => {
        const src = (args || quotedText || "").trim();
        if (!src) return sock.sendMessage(jid, { text: "⚠️ Provide text." });
        await sock.sendMessage(jid, { text: src.toLowerCase() });
      },
    },
    {
      name: "now",
      aliases: ["time", "timestamp"],
      desc: "Show current server ISO timestamp & Unix epoch",
      run: async ({ sock, jid }) => {
        const now = new Date();
        await sock.sendMessage(jid, {
          text: `🕒 *Time*\n• Local/Server: \`${now.toISOString()}\`\n• Unix (s): \`${Math.floor(now.getTime() / 1000)}\``,
        });
      },
    },
    {
      name: "jsonfmt",
      desc: "Pretty-format valid JSON text",
      run: async ({ sock, jid, quotedText }, args) => {
        const raw = (args || quotedText || "").trim();
        if (!raw) return sock.sendMessage(jid, { text: "⚠️ Pass JSON text or reply to a JSON message." });
        try {
          const formatted = JSON.stringify(JSON.parse(raw), null, 2);
          await sock.sendMessage(jid, { text: `\`\`\`json\n${formatted.slice(0, 3500)}\n\`\`\`` });
        } catch (err) {
          await sock.sendMessage(jid, { text: `❌ Invalid JSON: ${err.message}` });
        }
      },
    },
  ],
};
