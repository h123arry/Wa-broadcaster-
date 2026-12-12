const LINK_RE = /(?:https?:\/\/|www\.)[^\s]+|chat\.whatsapp\.com\/[^\s]+/gi;
const FLOOD_WINDOW_MS = 12000;
const FLOOD_LIMIT = 7;
const ALERT_COOLDOWN_MS = 30000;
const recent = new Map();
const lastFloodAlert = new Map();

export function hasSuspiciousGroupLink(text) {
  const links = String(text || "").match(LINK_RE) || [];
  return links.some((raw) => {
    const candidate = /^www\./i.test(raw) ? `https://${raw}` : /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    try {
      const host = new URL(candidate).hostname.toLowerCase().replace(/^www\./, "");
      return host !== "chat.whatsapp.com";
    } catch {
      return false;
    }
  });
}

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
        await sock.sendMessage(jid, { text: "🛡️ *GROUP INTELLIGENCE*\n• Suspicious external links: monitored\n• Message bursts: monitored\n• Alerts are rate-limited\n• Automatic removals: disabled by default\n• Admin review: recommended before enforcement." });
      },
    },
    {
      name: "groupinfo",
      aliases: ["groupinsights", "ginfo"],
      desc: "Show live group details, member count and admin count",
      run: async ({ sock, jid, isGroup }) => {
        if (!isGroup) return sock.sendMessage(jid, { text: "Use this inside a group." });
        try {
          const metadata = await sock.groupMetadata(jid);
          const participants = Array.isArray(metadata?.participants) ? metadata.participants : [];
          const admins = participants.filter((member) => member.admin === "admin" || member.admin === "superadmin");
          const created = metadata?.creation ? new Date(metadata.creation * 1000).toLocaleString() : "Not available";
          await sock.sendMessage(jid, { text: [
            "👥 *GROUP INSIGHTS*",
            `• Name: ${metadata.subject || "Unnamed group"}`,
            `• Group ID: ${jid}`,
            `• Members: ${participants.length}`,
            `• Admins: ${admins.length}`,
            `• Created: ${created}`,
            `• Announcements only: ${metadata.announce ? "Yes" : "No"}`,
            `• Member edits restricted: ${metadata.restrict ? "Yes" : "No"}`,
          ].join("\n") });
        } catch (error) {
          await sock.sendMessage(jid, { text: `Could not load group details: ${error?.message || "WhatsApp metadata unavailable"}` });
        }
      },
    },
  ],
  detectors: [
    {
      id: "group-link-risk-alert",
      label: "Suspicious external group link detector",
      test: ({ isGroup, fromMe, text }) => Boolean(isGroup && !fromMe && text && hasSuspiciousGroupLink(text)),
      run: async ({ sock, jid, sender, msg }) => {
        await sock.sendMessage(jid, { text: `🔎 Link review: an external URL was shared by @${String(sender).split("@")[0]}. Group admins should verify it before members open it.`, mentions: [sender] }, { quoted: msg });
      },
    },
    {
      id: "group-message-flood-alert",
      label: "Rapid message burst detector",
      test: ({ isGroup, fromMe, sender, sessionId, jid }) => {
        if (!isGroup || fromMe || !sender) return false;
        const now = Date.now();
        const key = `${sessionId || "default"}:${jid}:${sender}`;
        const prior = (recent.get(key) || []).filter((time) => now - time < FLOOD_WINDOW_MS);
        prior.push(now);
        recent.set(key, prior);
        if (recent.size > 1500) {
          for (const [entryKey, times] of recent) {
            if (!times.length || now - times[times.length - 1] > FLOOD_WINDOW_MS * 4) {
              recent.delete(entryKey);
              lastFloodAlert.delete(entryKey);
            }
          }
        }
        if (prior.length < FLOOD_LIMIT) return false;
        const lastAlert = lastFloodAlert.get(key) || 0;
        if (now - lastAlert < ALERT_COOLDOWN_MS) return false;
        lastFloodAlert.set(key, now);
        return true;
      },
      run: async ({ sock, jid, sender, msg }) => {
        await sock.sendMessage(jid, { text: `🚦 Possible message flood from @${String(sender).split("@")[0]}. Admin review suggested.`, mentions: [sender] }, { quoted: msg });
      },
    },
  ],
};
