const INVITE_RE = /chat\.whatsapp\.com\/[A-Za-z0-9]{12,}/i;
const URL_RE = /https?:\/\/[^\s]+/gi;
const MENTION_FLOOD_THRESHOLD = 12;

export default {
  name: "auto-guard",
  category: "moderation",
  description: "Live auto-detect for WhatsApp invites, URLs, view-once & mention floods",
  commands: [
    {
      name: "scanlinks",
      desc: "Extract all URLs or WhatsApp invite links from quoted/given text",
      run: async ({ sock, jid, quotedText }, args) => {
        const src = (args || quotedText || "").trim();
        if (!src) return sock.sendMessage(jid, { text: "⚠️ Reply to a message or pass text to scan links." });
        const urls = src.match(URL_RE) || [];
        await sock.sendMessage(jid, {
          text: urls.length
            ? `🔗 *Found ${urls.length} link(s):*\n${urls.map((u, i) => `${i + 1}. ${u}`).join("\n")}`
            : "ℹ️ No HTTP/HTTPS links found in that text.",
        });
      },
    },
    {
      name: "detectors",
      desc: "List active auto-detect rules and current status",
      run: async ({ sock, jid, engine }) => {
        const active = engine.activeDetectors();
        await sock.sendMessage(jid, {
          text: [
            `🕵️ *AUTO-DETECT ENGINE: ${engine.config.autoDetectEnabled ? "ENABLED" : "DISABLED"}*`,
            `• Active Rules: *${active.length}*`,
            ...active.map((d) => `  ▸ *${d.label}* (\`${d.id}\`)`),
          ].join("\n"),
        });
      },
    },
  ],
  detectors: [
    {
      id: "detect-wa-invite",
      label: "WhatsApp Group Invite Link Detector",
      test: ({ isGroup, text, fromMe }) => !fromMe && isGroup && INVITE_RE.test(text || ""),
      run: async ({ sock, jid, sender, msg, text }) => {
        const link = text.match(INVITE_RE)[0];
        await sock.sendMessage(
          jid,
          {
            text: `⚠️ *Auto-Detect Alert:* WhatsApp group link detected from @${sender.split("@")[0]}.\n\`${link}\``,
            mentions: [sender],
          },
          { quoted: msg }
        );
      },
    },
    {
      id: "detect-mention-flood",
      label: "Mass Mention Flood Detector",
      test: ({ isGroup, fromMe, mentions }) => !fromMe && isGroup && (mentions?.length || 0) >= MENTION_FLOOD_THRESHOLD,
      run: async ({ sock, jid, sender, msg, mentions }) => {
        await sock.sendMessage(
          jid,
          {
            text: `🚨 *Auto-Detect Alert:* Mass mention (${mentions.length} users) detected from @${sender.split("@")[0]}.`,
            mentions: [sender],
          },
          { quoted: msg }
        );
      },
    },
    {
      id: "detect-view-once",
      label: "View-Once Media Detector",
      test: ({ msg, fromMe }) => {
        if (fromMe) return false;
        const m = msg?.message;
        return Boolean(m?.viewOnceMessage || m?.viewOnceMessageV2 || m?.viewOnceMessageV2Extension);
      },
      run: async ({ sock, jid, sender, msg }) => {
        await sock.sendMessage(
          jid,
          {
            text: `👁️ *Auto-Detect:* View-once media received from @${sender.split("@")[0]}.`,
            mentions: [sender],
          },
          { quoted: msg }
        );
      },
    },
    {
      id: "detect-vcf-file",
      label: ".VCF Contact File Auto-Detector",
      test: ({ msg, fromMe }) => {
        if (fromMe) return false;
        const doc = msg?.message?.documentMessage;
        return Boolean(doc?.fileName && /\.vcf$/i.test(doc.fileName));
      },
      run: async ({ sock, jid, msg }) => {
        const doc = msg.message.documentMessage;
        await sock.sendMessage(
          jid,
          {
            text: `📇 *Auto-Detect:* VCF contact file *${doc.fileName}* spotted. Use \`.vcfscan\` or \`.vcfjoin\` to process it.`,
          },
          { quoted: msg }
        );
      },
    },
  ],
};
