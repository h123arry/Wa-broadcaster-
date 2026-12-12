const LINK_RE = /https?:\/\/\S+|www\.\S+|chat\.whatsapp\.com\/\S+/i;
const FLOOD_WINDOW_MS = 12000;
const FLOOD_LIMIT = 7;
const recent = new Map();

export default {
  name: "group-intelligence",
  category: "moderation",
  description: "Group anti-flood and suspicious-link detection with non-destructive alerts",
  commands: [
    {
      name: "groupguard",
      aliases: ["guardstatus"],
      desc: "Show group anti-flood and suspicious-link detector status",
      run: async ({ sock, jid, isGroup }) => {
        if (!isGroup) return sock.sendMessage(jid, { text: "Use this inside a group." });
        await sock.sendMessage(jid, { text: "🛡️ *GROUP INTELLIGENCE*\n• Suspicious links: monitored\n• Message bursts: monitored\n• Automatic removals: disabled by default\n• Admin review: recommended before enforcement." });
      },
    },
  ],
  detectors: [
    {
      id: "group-link-risk-alert",
      label: "Suspicious group link detector",
      test: ({ isGroup, fromMe, text }) => Boolean(isGroup && !fromMe && text && LINK_RE.test(text) && !/chat\\.whatsapp\\.com\\//i.test(text)),
      run: async ({ sock, jid, sender, msg }) => {
        await sock.sendMessage(jid, { text: `🔎 Link review: a URL was shared by @${String(sender).split("@")[0]}. Group admins should verify it before members open it.`, mentions: [sender] }, { quoted: msg });
      },
    },
    {
      id: "group-message-flood-alert",
      label: "Rapid message burst detector",
      test: ({ isGroup, fromMe, sender, sessionId, jid }) => {
        if (!isGroup || fromMe || !sender) return false;
        const now = Date.now();
        const key = `${sessionId || "default"}:${jid}:${sender}`;
        const prior = (recent.get(key) || []).filter(t => now - t < FLOOD_WINDOW_MS);
        prior.push(now);
        recent.set(key, prior);
        if (recent.size > 1500) {
          for (const [entryKey, times] of recent) {
            if (!times.length || now - times[times.length - 1] > FLOOD_WINDOW_MS * 4) recent.delete(entryKey);
          }
        }
        return prior.length === FLOOD_LIMIT;
      },
      run: async ({ sock, jid, sender, msg }) => {
        await sock.sendMessage(jid, { text: `🚦 Possible message flood from @${String(sender).split("@")[0]}. Admin review suggested.`, mentions: [sender] }, { quoted: msg });
      },
    },
  ],
};
