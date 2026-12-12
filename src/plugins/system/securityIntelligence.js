import { appendAudit, readAudit, isConfiguredOwner } from "../../expansionStore.js";

export default {
  name: "security-intelligence",
  category: "system",
  description: "Owner access controls, audit trail and runtime security visibility",
  commands: [
    {
      name: "security",
      aliases: ["securitycheck"],
      desc: "Show security posture and owner-control configuration",
      run: async ({ sock, jid }) => {
        const checks = [
          ["Owner allowlist", String(process.env.BOT_OWNER_JIDS || "").trim() ? "configured" : "not configured"],
          ["Session storage", process.env.WA_SESSIONS_DIR ? "custom path" : "local wa_sessions"],
          ["Telegram owner allowlist", process.env.TELEGRAM_OWNER_IDS ? "configured" : "not configured"],
          ["AI credentials", process.env.AI_API_KEY ? "configured" : "not configured (AI commands will explain fallback)"],
        ];
        await sock.sendMessage(jid, { text: "🔐 *SECURITY POSTURE*\n" + checks.map(([k,v]) => `• ${k}: *${v}*`).join("\n") + "\n\nNever share auth folders, pairing codes, bot tokens or API keys." });
      },
    },
    {
      name: "audit",
      desc: "Owner-only recent security and feature audit events",
      run: async ({ sock, jid, sender }, args) => {
        if (!isConfiguredOwner(sender)) return sock.sendMessage(jid, { text: "⛔ Owner-only command." });
        const rows = await readAudit(Number(args) || 15);
        await sock.sendMessage(jid, { text: rows.length
          ? "📜 *RECENT AUDIT EVENTS*\n" + rows.map((r) => `• ${r.at} · ${r.action || "event"} · ${r.target || r.detail || ""}`).join("\n")
          : "No audit events recorded yet." });
        await appendAudit({ actor: sender, action: "audit_view" });
      },
    },
    {
      name: "ownercheck",
      desc: "Check whether your WhatsApp identity has owner privileges",
      run: async ({ sock, jid, sender }) => {
        await sock.sendMessage(jid, { text: isConfiguredOwner(sender)
          ? "✅ Your sender identity is in BOT_OWNER_JIDS."
          : "ℹ️ This identity is not configured as owner. Set BOT_OWNER_JIDS to your exact WhatsApp JID." });
      },
    },
  ],
};
