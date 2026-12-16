import os from "node:os";
import { appendAudit, isConfiguredOwner } from "../../expansionStore.js";

function uptime(seconds) {
  const s = Math.floor(seconds);
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m ${s % 60}s`;
}

export default {
  name: "advanced-control-centre",
  category: "system",
  description: "Live session, feature, system-health and audit control centre",
  commands: [
    {
      name: "health",
      aliases: ["bothealth"],
      desc: "Live bot health, memory, uptime and WhatsApp session count",
      run: async ({ sock, jid, sessions, session, sessionId, sender }) => {
        if (!isConfiguredOwner(sender)) {
          const current = session || sessions?.get?.(sessionId || "default");
          return sock.sendMessage(jid, { text: [
            "⚡ *YOUR WHATSAPP HEALTH*",
            "• Session: " + (sessionId || current?.id || "current"),
            "• Connection: " + (current?.status || "unknown"),
            "• Authenticated: " + (current?.sock?.user ? "Yes" : "No"),
            "• Runtime: " + uptime(process.uptime()),
          ].join("\n") });
        }
        const list = [...(sessions?.values?.() || [])];
        const connected = list.filter((s) => s.status === "connected").length;
        const mem = process.memoryUsage();
        await sock.sendMessage(jid, { text: [
          "⚡ *BOT HEALTH CENTRE*",
          `• Process: *Healthy* · Node ${process.version}`,
          `• Uptime: *${uptime(process.uptime())}*`,
          `• RAM: *${Math.round(mem.rss / 1048576)} MB RSS*`,
          `• Host free RAM: *${Math.round(os.freemem() / 1048576)} MB*`,
          `• WhatsApp sessions: *${connected}/${list.length} connected*`,
          `• CPU: *${os.loadavg().map(v => v.toFixed(2)).join(" / ")}*`,
        ].join("\n") });
      },
    },
    {
      name: "sessions",
      aliases: ["sessionlist"],
      desc: "List WhatsApp session IDs and live connection states",
      run: async ({ sock, jid, sessions, session, sessionId, sender }) => {
        const rows = isConfiguredOwner(sender)
          ? [...(sessions?.values?.() || [])]
          : [session || sessions?.get?.(sessionId || "default")].filter(Boolean);
        await sock.sendMessage(jid, { text: rows.length
          ? "🗂 *WHATSAPP SESSIONS*\n" + rows.map((s, i) => `${i + 1}. ${s.id}: *${s.status}*`).join("\n")
          : "No WhatsApp sessions are currently loaded." });
      },
    },
    {
      name: "features",
      aliases: ["featurelist"],
      desc: "List loaded bot feature modules and their status",
      run: async ({ sock, jid, engine }) => {
        const rows = engine?.modules || [];
        await sock.sendMessage(jid, { text: "🧩 *FEATURE CONTROL*\n" + rows.map((m) => `• ${m.pluginId} · ${m.category} · ${m.disabled ? "OFF" : "ON"}`).join("\n") });
      },
    },
    {
      name: "feature",
      desc: "Owner-only feature toggle: !feature plugin-id on|off",
      run: async ({ sock, jid, sender, engine }, args) => {
        if (!isConfiguredOwner(sender)) return sock.sendMessage(jid, { text: "⛔ Owner-only control. Configure BOT_OWNER_JIDS first." });
        const [id, action] = String(args || "").trim().split(/\s+/);
        if (!id || !["on", "off"].includes(action)) return sock.sendMessage(jid, { text: "Usage: !feature <plugin-id> on|off" });
        const known = engine.modules.some((m) => m.pluginId === id);
        if (!known) return sock.sendMessage(jid, { text: `Unknown feature: ${id}. Use !features.` });
        const list = new Set(engine.config.disabledPlugins || []);
        if (action === "off") list.add(id); else list.delete(id);
        engine.config.disabledPlugins = [...list];
        await engine.saveConfig();
        const result = await engine.loadPlugins();
        await appendAudit({ actor: sender, action: "feature_toggle", target: id, value: action });
        await sock.sendMessage(jid, { text: `✅ ${id} is now ${action === "on" ? "ON" : "OFF"}. Reloaded ${result.plugins} modules / ${result.commands} unique commands.` });
      },
    },
  ],
};
