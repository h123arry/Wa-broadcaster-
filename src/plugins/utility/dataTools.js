import crypto from "node:crypto";
import dns from "node:dns/promises";

export default {
  name: "data-tools",
  category: "utility",
  description: "QR image generator, DNS/IP lookup, live currency converter, passwords & selectors",
  commands: [
    {
      name: "qr",
      desc: "Generate a QR code image from text or URL: `!qr https://example.com`",
      run: async ({ sock, jid, msg, quotedText }, args) => {
        const payload = (args || quotedText || "").trim();
        if (!payload) return sock.sendMessage(jid, { text: "⚠️ Usage: `!qr <text or link>`" }, { quoted: msg });
        const url = `https://api.qrserver.com/v1/create-qr-code/?size=512x512&data=${encodeURIComponent(payload)}`;
        const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
        if (!res.ok) return sock.sendMessage(jid, { text: "❌ Failed to generate QR code." }, { quoted: msg });
        const buf = Buffer.from(await res.arrayBuffer());
        await sock.sendMessage(jid, { image: buf, caption: `🔳 QR for: *${payload.slice(0, 80)}*` }, { quoted: msg });
      },
    },
    {
      name: "dns",
      aliases: ["lookup"],
      desc: "Resolve domain IPv4/IPv6 records: `!dns example.com`",
      run: async ({ sock, jid }, args) => {
        const host = (args || "").trim().replace(/^https?:\/\//i, "").split("/")[0];
        if (!host) return sock.sendMessage(jid, { text: "⚠️ Usage: `!dns example.com`" });
        try {
          const res = await dns.lookup(host, { all: true });
          const addrs = res.map((r) => `• \`${r.address}\` (IPv${r.family})`).join("\n");
          await sock.sendMessage(jid, { text: `🌐 *DNS for ${host}:*\n${addrs}` });
        } catch (err) {
          await sock.sendMessage(jid, { text: `❌ DNS lookup failed: ${err.message}` });
        }
      },
    },
    {
      name: "fx",
      aliases: ["convertfx"],
      desc: "Convert currency live: `!fx 100 USD NGN`",
      run: async ({ sock, jid }, args) => {
        const parts = (args || "").trim().split(/\s+/);
        const amount = Number(parts[0]);
        const from = (parts[1] || "").toUpperCase();
        const to = (parts[2] || "").toUpperCase();
        if (!amount || !from || !to) {
          return sock.sendMessage(jid, { text: "⚠️ Usage: `!fx 100 USD NGN`" });
        }
        try {
          const res = await fetch(
            `https://open.er-api.com/v6/latest/${encodeURIComponent(from)}`,
            { signal: AbortSignal.timeout(12000) }
          );
          const data = await res.json();
          const rate = data?.rates?.[to];
          if (!rate) return sock.sendMessage(jid, { text: `❌ Unsupported currency pair *${from} -> ${to}*.` });
          const converted = (amount * rate).toFixed(2);
          await sock.sendMessage(
            jid,
            { text: `💱 *${amount} ${from}* = *${converted} ${to}*\n_Rate: 1 ${from} = ${rate} ${to}_` }
          );
        } catch (err) {
          await sock.sendMessage(jid, { text: `❌ FX lookup error: ${err.message}` });
        }
      },
    },
    {
      name: "pass",
      aliases: ["password"],
      desc: "Generate a strong random password: `!pass 16`",
      run: async ({ sock, jid }, args) => {
        const len = Math.max(8, Math.min(64, parseInt(args, 10) || 16));
        const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*";
        const bytes = crypto.randomBytes(len);
        let pass = "";
        for (let i = 0; i < len; i++) pass += chars[bytes[i] % chars.length];
        await sock.sendMessage(jid, { text: `🔑 \`${pass}\`` });
      },
    },
    {
      name: "choose",
      aliases: ["pick"],
      desc: "Pick randomly from `|` options: `!choose Paris | London | Dubai`",
      run: async ({ sock, jid }, args) => {
        const items = (args || "")
          .split("|")
          .map((s) => s.trim())
          .filter(Boolean);
        if (items.length < 2) return sock.sendMessage(jid, { text: "⚠️ Usage: `!choose Option 1 | Option 2`" });
        const picked = items[crypto.randomInt(0, items.length)];
        await sock.sendMessage(jid, { text: `🎯 Picked: *${picked}*` });
      },
    },
    {
      name: "coin",
      aliases: ["flip"],
      desc: "Flip a coin (Heads or Tails)",
      run: async ({ sock, jid }) => {
        const side = crypto.randomInt(0, 2) === 0 ? "Heads" : "Tails";
        await sock.sendMessage(jid, { text: `🪙 *${side}!*` });
      },
    },
    {
      name: "dice",
      aliases: ["roll"],
      desc: "Roll a 6-sided (or custom N-sided) die: `!dice 20`",
      run: async ({ sock, jid }, args) => {
        const sides = Math.max(2, Math.min(1000, parseInt(args, 10) || 6));
        const roll = crypto.randomInt(1, sides + 1);
        await sock.sendMessage(jid, { text: `🎲 Rolled *${roll}* (1–${sides})` });
      },
    },
    {
      name: "nums",
      desc: "Extract all numbers from text or quoted message",
      run: async ({ sock, jid, quotedText }, args) => {
        const src = (args || quotedText || "").trim();
        if (!src) return sock.sendMessage(jid, { text: "⚠️ Provide text or reply to a message." });
        const matches = src.match(/-?\d+(?:\.\d+)?/g) || [];
        await sock.sendMessage(
          jid,
          { text: matches.length ? `🔢 *Numbers (${matches.length}):* \`${matches.join(", ")}\`` : "ℹ️ No numbers found." }
        );
      },
    },
    {
      name: "slug",
      desc: "Convert text into a clean URL slug: `!slug Timeless And Gone`",
      run: async ({ sock, jid, quotedText }, args) => {
        const src = (args || quotedText || "").trim();
        if (!src) return sock.sendMessage(jid, { text: "⚠️ Provide text to slugify." });
        const slug = src
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "");
        await sock.sendMessage(jid, { text: `🔗 \`${slug || "item"}\`` });
      },
    },
  ],
};
