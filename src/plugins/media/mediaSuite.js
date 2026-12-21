import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { downloadContentFromMessage } from "@whiskeysockets/baileys";

const execFileAsync = promisify(execFile);

function unwrapMessage(msg) {
  let m = msg?.message;
  while (
    m?.ephemeralMessage?.message ||
    m?.viewOnceMessage?.message ||
    m?.viewOnceMessageV2?.message
  ) {
    m =
      m.ephemeralMessage?.message ||
      m.viewOnceMessage?.message ||
      m.viewOnceMessageV2?.message;
  }
  return m;
}

async function downloadMediaBuffer(mediaObj, kind) {
  const stream = await downloadContentFromMessage(mediaObj, kind);
  const chunks = [];
  for await (const c of stream) chunks.push(c);
  return Buffer.concat(chunks);
}

export default {
  name: "media-suite",
  category: "media",
  description: "Real media inspection, audio/video conversion & sticker utilities",
  commands: [
    {
      name: "mediainfo",
      desc: "Inspect MIME type, file size & duration of replied media",
      run: async ({ sock, jid, msg }) => {
        const m = unwrapMessage(msg);
        const q = m?.extendedTextMessage?.contextInfo?.quotedMessage;
        const target =
          q?.imageMessage ||
          q?.videoMessage ||
          q?.audioMessage ||
          q?.documentMessage ||
          m?.imageMessage ||
          m?.videoMessage ||
          m?.audioMessage ||
          m?.documentMessage;
        if (!target) {
          return sock.sendMessage(jid, { text: "⚠️ Reply to or send an image, audio, video, or document." });
        }
        const bytes = Number(target.fileLength || 0);
        const kb = (bytes / 1024).toFixed(1);
        const mb = (bytes / (1024 * 1024)).toFixed(2);
        await sock.sendMessage(jid, {
          text: [
            `🎞️ *MEDIA INFO*`,
            `• MIME: \`${target.mimetype || "unknown"}\``,
            `• Size: *${kb} KB* (${mb} MB)`,
            target.seconds ? `• Duration: *${target.seconds}s*` : null,
            target.width && target.height ? `• Dimensions: *${target.width}x${target.height}*` : null,
          ]
            .filter(Boolean)
            .join("\n"),
        });
      },
    },
    {
      name: "tomp3",
      aliases: ["mp3"],
      desc: "Convert replied audio or video into a clean 192kbps MP3",
      run: async ({ sock, jid, msg }) => {
        const m = unwrapMessage(msg);
        const q = m?.extendedTextMessage?.contextInfo?.quotedMessage;
        const audio = q?.audioMessage || m?.audioMessage;
        const video = q?.videoMessage || m?.videoMessage;
        if (!audio && !video) {
          return sock.sendMessage(jid, { text: "⚠️ Reply to an audio note or video with `!tomp3`." });
        }
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "voh-mp3-"));
        const inPath = path.join(tmpDir, audio ? "in.ogg" : "in.mp4");
        const outPath = path.join(tmpDir, "out.mp3");
        try {
          const buf = await downloadMediaBuffer(audio || video, audio ? "audio" : "video");
          await fs.writeFile(inPath, buf);
          await execFileAsync("ffmpeg", ["-y", "-i", inPath, "-vn", "-ac", "2", "-ab", "192k", outPath], {
            timeout: 120000,
          });
          await sock.sendMessage(jid, {
            audio: await fs.readFile(outPath),
            mimetype: "audio/mpeg",
            fileName: "converted.mp3",
          });
        } finally {
          await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
      },
    },
    {
      name: "toimg",
      desc: "Convert a replied sticker into a PNG image",
      run: async ({ sock, jid, msg }) => {
        const m = unwrapMessage(msg);
        const sticker = m?.extendedTextMessage?.contextInfo?.quotedMessage?.stickerMessage || m?.stickerMessage;
        if (!sticker) return sock.sendMessage(jid, { text: "⚠️ Reply to a sticker with `.toimg`." });
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "voh-img-"));
        const inPath = path.join(tmpDir, "in.webp");
        const outPath = path.join(tmpDir, "out.png");
        try {
          await fs.writeFile(inPath, await downloadMediaBuffer(sticker, "sticker"));
          await execFileAsync("ffmpeg", ["-y", "-i", inPath, outPath], { timeout: 60000 });
          await sock.sendMessage(jid, { image: await fs.readFile(outPath), caption: "🖼️ Converted sticker" });
        } finally {
          await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
      },
    },
    {
      name: "tovoice",
      desc: "Convert replied audio into a WhatsApp voice note (PTT)",
      run: async ({ sock, jid, msg }) => {
        const m = unwrapMessage(msg);
        const audio = m?.extendedTextMessage?.contextInfo?.quotedMessage?.audioMessage || m?.audioMessage;
        if (!audio) return sock.sendMessage(jid, { text: "⚠️ Reply to an audio file with `.tovoice`." });
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "voh-ptt-"));
        const inPath = path.join(tmpDir, "in.audio");
        const outPath = path.join(tmpDir, "out.ogg");
        try {
          await fs.writeFile(inPath, await downloadMediaBuffer(audio, "audio"));
          await execFileAsync("ffmpeg", ["-y", "-i", inPath, "-c:a", "libopus", "-b:a", "48k", outPath], {
            timeout: 120000,
          });
          await sock.sendMessage(jid, {
            audio: await fs.readFile(outPath),
            mimetype: "audio/ogg; codecs=opus",
            ptt: true,
          });
        } finally {
          await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
      },
    },
    {
      name: "trim",
      desc: "Trim replied audio/video: `.trim <startSec> <durSec>`",
      run: async ({ sock, jid, msg }, args) => {
        const [startRaw, durRaw] = (args || "").trim().split(/\s+/);
        const startSec = Math.max(0, Number(startRaw || 0));
        const durSec = Math.max(1, Math.min(300, Number(durRaw || 15)));
        const m = unwrapMessage(msg);
        const q = m?.extendedTextMessage?.contextInfo?.quotedMessage;
        const target = q?.audioMessage || q?.videoMessage || m?.audioMessage || m?.videoMessage;
        const kind = q?.audioMessage || m?.audioMessage ? "audio" : "video";
        if (!target) return sock.sendMessage(jid, { text: "⚠️ Reply to audio/video: `.trim 0 15`" });

        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "voh-trim-"));
        const ext = kind === "audio" ? "mp3" : "mp4";
        const inPath = path.join(tmpDir, `in.${ext}`);
        const outPath = path.join(tmpDir, `out.${ext}`);
        try {
          await fs.writeFile(inPath, await downloadMediaBuffer(target, kind));
          await execFileAsync(
            "ffmpeg",
            ["-y", "-ss", String(startSec), "-t", String(durSec), "-i", inPath, "-c", "copy", outPath],
            { timeout: 120000 }
          );
          const buf = await fs.readFile(outPath);
          if (kind === "audio") {
            await sock.sendMessage(jid, { audio: buf, mimetype: "audio/mpeg", fileName: "trimmed.mp3" });
          } else {
            await sock.sendMessage(jid, { video: buf, caption: `✂️ Trimmed (${startSec}s + ${durSec}s)` });
          }
        } finally {
          await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
      },
    },
  ],
};
