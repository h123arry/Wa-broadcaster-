import fs from "node:fs/promises";
import path from "node:path";

const REPORT_FILE = path.resolve("./groups_report.json");

function makeBar(current, total, size = 12) {
  if (!total) return "░".repeat(size);
  const filled = Math.round((current / total) * size);
  return "█".repeat(Math.min(filled, size)) + "░".repeat(Math.max(size - filled, 0));
}

export class WhatsAppGroupInspector {
  constructor(sock) {
    this.sock = sock;
  }

  async scanGroups(sock, onProgress = async () => {}) {
    const activeSock = sock || this.sock;
    await onProgress("🔎 *Scanning all groups on your WhatsApp account...*");

    const groupsObj = await activeSock.groupFetchAllParticipating();
    const rawGroups = Object.values(groupsObj || {}).filter((g) => g?.id?.endsWith("@g.us"));
    const total = rawGroups.length;

    const list = [];
    for (let i = 0; i < total; i++) {
      const g = rawGroups[i];
      const memberCount = Array.isArray(g.participants)
        ? g.participants.length
        : Number(g.size || 0);

      list.push({
        index: i + 1,
        name: g.subject || "Untitled Group",
        gid: g.id,
        members: memberCount,
        announce: Boolean(g.announce),
      });

      if ((i + 1) % 15 === 0 || i === total - 1) {
        await onProgress(
          `🔎 *Inspecting Groups (${i + 1}/${total})*\n` +
            `[${makeBar(i + 1, total)}] *${Math.round(((i + 1) / total) * 100)}%*\n` +
            `• Total Groups Found: *${total}*`
        );
      }
    }

    await fs.writeFile(REPORT_FILE, JSON.stringify(list, null, 2));
    return list;
  }

  formatSummaryMessages(groups) {
    const total = groups.length;
    if (!total) {
      return ["📋 *TOTAL GROUPS IN ACCOUNT:* *0*\nNo groups found."];
    }

    const lines = groups.map(
      (g) => `${g.index}. *${g.name}*\n   • G-ID: \`${g.gid}\`\n   • Members: *${g.members}*`
    );

    const header = `📋 *ALL GROUPS REPORT*\n• *Total Groups:* *${total}*\n\n`;
    const chunks = [];
    let current = header;

    for (const line of lines) {
      const block = `${line}\n`;
      if ((current + block).length > 3500) {
        chunks.push(current.trimEnd());
        current = `📋 *ALL GROUPS (CONTINUED — Total: ${total})*\n\n${block}`;
      } else {
        current += block;
      }
    }

    if (current.trim()) {
      chunks.push(current.trimEnd());
    }

    return chunks;
  }
}
