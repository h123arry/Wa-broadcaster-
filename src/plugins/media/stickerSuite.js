import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { downloadContentFromMessage } from "@whiskeysockets/baileys";

const execFileAsync = promisify(execFile);

export const STICKER_AUTHOR =
  "Mʀ々ĦȺɌ ⁰⁰¹ 𓂀 ༉𒋲 𓉳 ʀᴇᴠᴇɴᴀɴᴛ ᴏꜰ ᴛʜᴇ ᴠᴏɪᴅ • ᴛʜᴇ ꜰᴏʀɢᴏᴛᴛᴇɴ ᴋɪɴɢ𓋹༉ᬼ⃟";
export const STICKER_PACK = "VOH STUDIO";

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

async function downloadBuffer(mediaObj, kind) {
  const stream = await downloadContentFromMessage(mediaObj, kind);
  const chunks = [];
  for await (const c of stream) chunks.push(c);
  return Buffer.concat(chunks);
}

async function normalizeWebpSticker(inputBuffer, tmpDir, animated = false) {
  const inPath = path.join(tmpDir, animated ? "in_anim.webp" : "in_static.webp");
  const outPath = path.join(tmpDir, "out_sticker.webp");
  await fs.writeFile(inPath, inputBuffer);

  const args = animated
    ? [
        "-y",
        "-i",
        inPath,
        "-vf",
        "fps=12,scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000",
        "-vcodec",
        "libwebp",
        "-loop",
        "0",
        "-preset",
        "default",
        "-an",
        "-vsync",
        "0",
        outPath,
      ]
    : [
        "-y",
        "-i",
        inPath,
        "-vf",
        "scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000",
        "-vcodec",
        "libwebp",
        "-lossless",
        "0",
        "-q:v",
        "85",
        outPath,
      ];

  await execFileAsync("ffmpeg", args, { timeout: 120000 });
  return fs.readFile(outPath);
}

async function renderTextStickerPng(text, outPng) {
  const safeText = String(text || "").slice(0, 140).replace(/'/g, "’");
  const lines = safeText
    .split(/\s+/)
    .reduce((acc, word) => {
      const cur = acc[acc.length - 1] || "";
      if (!cur || (cur + " " + word).length <= 16) {
        acc[acc.length - 1] = cur ? `${cur} ${word}` : word;
      } else {
        acc.push(word);
      }
      return acc;
    }, [])
    .slice(0, 6)
    .join("\n")
    .replace(/:/g, "\\:")
    .replace(/\\/g, "\\\\");

  await execFileAsync(
    "ffmpeg",
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=#050914:s=512x512:d=1",
      "-vf",
      `drawtext=text='${lines}':fontcolor=white:fontsize=44:x=(w-text_w)/2:y=(h-text_h)/2:line_spacing=10:borderw=3:bordercolor=#7138FF`,
      "-frames:v",
      "1",
      outPng,
    ],
    { timeout: 60000 }
  );
}

export default {
  name: "sticker-suite",
  category: "media",
  description: "Steal stickers (!ss) and convert videos (!vsticker) or text (!tsticker)",
  commands: [
    {
      name: "ss",
      aliases: ["steal", "take"],
      desc: "Steal a replied sticker and send it back",
      run: async ({ sock, jid, msg }) => {
        const m = unwrapMessage(msg);
        const sticker =
          m?.extendedTextMessage?.contextInfo?.quotedMessage?.stickerMessage ||
          m?.stickerMessage;

        if (!sticker) {
          return sock.sendMessage(
            jid,
            { text: "⚠️ Reply to a sticker with `!ss` to steal it." },
            { quoted: msg }
          );
        }

        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "voh-ss-"));
        try {
          const rawBuf = await downloadBuffer(sticker, "sticker");
          const outBuf = await normalizeWebpSticker(rawBuf, tmpDir, Boolean(sticker.isAnimated));
          await sock.sendMessage(jid, { sticker: outBuf }, { quoted: msg });
        } finally {
          await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
      },
    },
    {
      name: "vsticker",
      aliases: ["s", "sticker"],
      desc: "Convert a replied/sent video, GIF, or image into a sticker",
      run: async ({ sock, jid, msg }) => {
        const m = unwrapMessage(msg);
        const q = m?.extendedTextMessage?.contextInfo?.quotedMessage;
        const vid = q?.videoMessage || m?.videoMessage;
        const img = q?.imageMessage || m?.imageMessage;

        if (!vid && !img) {
          return sock.sendMessage(
            jid,
            { text: "⚠️ Reply to or send a video, GIF, or image with `!vsticker`." },
            { quoted: msg }
          );
        }

        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "voh-vst-"));
        const isVideo = Boolean(vid);
        const inFile = path.join(tmpDir, isVideo ? "input.mp4" : "input.jpg");
        const outWebp = path.join(tmpDir, "output.webp");

        try {
          await fs.writeFile(inFile, await downloadBuffer(vid || img, isVideo ? "video" : "image"));
          await execFileAsync(
            "ffmpeg",
            isVideo
              ? [
                  "-y",
                  "-i",
                  inFile,
                  "-t",
                  "6",
                  "-vf",
                  "fps=12,scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000",
                  "-vcodec",
                  "libwebp",
                  "-loop",
                  "0",
                  "-preset",
                  "default",
                  "-an",
                  "-vsync",
                  "0",
                  outWebp,
                ]
              : [
                  "-y",
                  "-i",
                  inFile,
                  "-vf",
                  "scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000",
                  "-vcodec",
                  "libwebp",
                  "-lossless",
                  "0",
                  "-q:v",
                  "85",
                  outWebp,
                ],
            { timeout: 120000 }
          );
          await sock.sendMessage(jid, { sticker: await fs.readFile(outWebp) }, { quoted: msg });
        } finally {
          await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
      },
    },
    {
      name: "tsticker",
      aliases: ["textsticker", "txtsticker"],
      desc: "Turn text into a sticker: `!tsticker Your text`",
      run: async ({ sock, jid, msg, quotedText }, args) => {
        const text = (args || quotedText || "").trim();
        if (!text) {
          return sock.sendMessage(
            jid,
            { text: "⚠️ Usage: `!tsticker Your text here`" },
            { quoted: msg }
          );
        }

        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "voh-tst-"));
        const pngFile = path.join(tmpDir, "text.png");
        const webpFile = path.join(tmpDir, "text.webp");

        try {
          await renderTextStickerPng(text, pngFile);
          await execFileAsync(
            "ffmpeg",
            [
              "-y",
              "-i",
              pngFile,
              "-vcodec",
              "libwebp",
              "-lossless",
              "0",
              "-q:v",
              "85",
              webpFile,
            ],
            { timeout: 60000 }
          );
          await sock.sendMessage(jid, { sticker: await fs.readFile(webpFile) }, { quoted: msg });
        } finally {
          await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
      },
    },
  ],
};
