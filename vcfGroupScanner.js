import fs from "node:fs/promises";
import path from "node:path";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

function extractInviteCodes(vcfText) {
  const codes = new Map();
  const linkRegex =
    /(?:https?:\/\/)?(?:chat\.whatsapp\.com\/|www\.whatsapp\.com\/accept\/\?code=)([A-Za-z0-9_-]{15,40})/gi;
  let match;
  while ((match = linkRegex.exec(vcfText)) !== null) {
    const code = match[1].trim();
    if (!codes.has(code)) {
      codes.set(code, `https://chat.whatsapp.com/${code}`);
    }
  }
  return Array.from(codes.entries()).map(([code, url]) => ({ code, url }));
}

function escapeVcf(str = "") {
  return String(str)
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,");
}

function buildFilteredVcf(goodGroups) {
  return goodGroups
    .map((g, idx) => {
      const fn = escapeVcf(`${g.subject || "Group"} [${g.size} members]`);
      const note = escapeVcf(
        `Link: ${g.url} | Members: ${g.size}${g.id ? ` | G-ID: ${g.id}` : ""}`
      );
      return [
        "BEGIN:VCARD",
        "VERSION:3.0",
        `FN:${fn}`,
        `N:;${escapeVcf(g.subject || `Group_${idx + 1}`)};;;`,
        `URL:${g.url}`,
        `NOTE:${note}`,
        "END:VCARD",
      ].join("\r\n");
    })
    .join("\r\n");
}

function makeBar(current, total, size = 12) {
  if (!total) return "░".repeat(size);
  const filled = Math.round((current / total) * size);
  return "█".repeat(Math.min(filled, size)) + "░".repeat(Math.max(size - filled, 0));
}

export class VcfGroupScanner {
  constructor(sock, config = {}) {
    this.sock = sock;
    this.config = {
      minMembers: config.minMembers ?? 50,
      minDelayMs: config.minDelayMs ?? 350,
      maxDelayMs: config.maxDelayMs ?? 700,
    };
  }

  async scanAndFilterVcf(vcfFilePath, onProgress = async () => {}) {
    const rawText = await fs.readFile(path.resolve(vcfFilePath), "utf8");
    const items = extractInviteCodes(rawText);
    const total = items.length;

    if (!total) {
      return {
        totalLinks: 0,
        keptCount: 0,
        droppedDead: 0,
        droppedSmall: 0,
        outputPath: null,
        keptGroups: [],
      };
    }

    const keptGroups = [];
    let droppedDead = 0;
    let droppedSmall = 0;

    await onProgress(
      `🧪 *VCF QUALITY SCAN STARTED*\n` +
        `[${makeBar(0, total)}] *0%*\n` +
        `• Total Links Found: *${total}*\n` +
        `• Minimum Size Rule: *${this.config.minMembers}+ members*`
    );

    for (let i = 0; i < total; i++) {
      const entry = items[i];
      try {
        const info = await this.sock.groupGetInviteInfo(entry.code);
        const memberCount = Number(info?.size || 0);

        if (!info || memberCount < this.config.minMembers) {
          droppedSmall += 1;
        } else {
          keptGroups.push({
            code: entry.code,
            url: entry.url,
            id: info.id || "",
            subject: info.subject || `Group_${i + 1}`,
            size: memberCount,
          });
        }
      } catch {
        droppedDead += 1;
      }

      const processed = i + 1;
      if (processed % 10 === 0 || processed === total) {
        const pct = Math.round((processed / total) * 100);
        await onProgress(
          `🧪 *VCF QUALITY SCAN LIVE*\n` +
            `[${makeBar(processed, total)}] *${pct}%*\n` +
            `• Scanned: *${processed}* / ${total}\n` +
            `• Kept (50+): *${keptGroups.length}*\n` +
            `• Dropped Dead/Bad: *${droppedDead}* | Under 50: *${droppedSmall}*`
        );
      }

      if (processed < total) {
        await sleep(rand(this.config.minDelayMs, this.config.maxDelayMs));
      }
    }

    await fs.mkdir("./vcf_filtered", { recursive: true });
    const outPath = path.resolve(
      "./vcf_filtered",
      `filtered_50plus_${Date.now()}.vcf`
    );
    const vcfContent = buildFilteredVcf(keptGroups);
    await fs.writeFile(outPath, vcfContent, "utf8");

    return {
      totalLinks: total,
      keptCount: keptGroups.length,
      droppedDead,
      droppedSmall,
      outputPath: outPath,
      keptGroups,
    };
  }
}
