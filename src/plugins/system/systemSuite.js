import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

function formatUptime(sec) {
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return `${h}h ${m}m ${r}s`;
}

export default {
  name: "system-suite",
  category: "system",
  description: "Live host telemetry, contact count, workspace stats & plugin diagnostics",
  commands: [
    {
      name: "ping",
      desc: "Check live response latency & uptime",
      run: async ({ sock, jid, msg }) => {
        const sentMs = Number(msg?.messageTimestamp || 0) * 1000;
        const delta = sentMs > 0 ? Math.max(1, Date.now() - sentMs) : null;
        await sock.sendMessage(jid, {
          text: `🏓 *Pong!*${delta ? ` (~${delta}ms)` : ""}\n• Process Uptime: *${formatUptime(process.uptime())}*`,
        });
      },
    },
    {
      name: "sysinfo",
      aliases: ["stats", "hostinfo"],
      desc: "Show real memory, CPU arch, platform & loaded contact count",
      run: async ({ sock, jid, scanner }) => {
        const totalMb = Math.round(os.totalmem() / (1024 * 1024));
        const freeMb = Math.round(os.freemem() / (1024 * 1024));
        const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
        const contacts = scanner?.map?.size ?? 0;
        await sock.sendMessage(jid, {
          text: [
            `🖥️ *SYSTEM TELEMETRY*`,
            `• Arch/Platform: *${os.arch()}* (${os.platform()})`,
            `• RAM Free/Total: *${freeMb} MB / ${totalMb} MB*`,
            `• Bot RSS Memory: *${rssMb} MB*`,
            `• Scanned Contacts: *${contacts}*`,
            `• Uptime: *${formatUptime(process.uptime())}*`,
          ].join("\n"),
        });
      },
    },
    {
      name: "whoami",
      aliases: ["jid"],
      desc: "Show sender and current chat JIDs",
      run: async ({ sock, jid, sender }) => {
        await sock.sendMessage(jid, {
          text: `🪪 *IDENTITIES*\n• You: \`${sender}\`\n• Chat: \`${jid}\``,
        });
      },
    },
    {
      name: "workstats",
      desc: "Show file counts in working folders (vcf, media, music)",
      run: async ({ sock, jid }) => {
        const dirs = ["vcf_uploads", "vcf_filtered", "campaign_media", "music_work"];
        const lines = ["📁 *WORKSPACE FOLDERS*"];
        for (const d of dirs) {
          const full = path.resolve(".", d);
          try {
            const list = await fs.readdir(full);
            lines.push(`• \`./${d}\`: *${list.length}* file(s)`);
          } catch {
            lines.push(`• \`./${d}\`: *0* (not created yet)`);
          }
        }
        await sock.sendMessage(jid, { text: lines.join("\n") });
      },
    },
    {
      name: "plugins",
      desc: "List all dynamically loaded plugin modules",
      run: async ({ sock, jid, engine }) => {
        const rows = engine.modules.map(
          (m) => `• *${m.pluginId}* [${m.category}] — ${m.commandCount} cmd, ${m.detectorCount} det${m.disabled ? " (OFF)" : ""}`
        );
        await sock.sendMessage(jid, { text: `🧩 *LOADED PLUGINS (${engine.modules.length})*\n${rows.join("\n")}` });
      },
    },
  ],
};
