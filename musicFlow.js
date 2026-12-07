import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { downloadContentFromMessage } from "@whiskeysockets/baileys";

const sessions = new Map();

function unwrap(msg) {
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

function makeBar(pct, size = 12) {
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  const filled = Math.round((clamped / 100) * size);
  return "█".repeat(filled) + "░".repeat(Math.max(0, size - filled));
}

function formatRenderCard(mins, durationSec, pct, stage, lyricsLen) {
  return [
    `🎛️ *RENDERING ${mins}-MIN (${durationSec}s) TRACK*`,
    `[${makeBar(pct)}] *${pct}%*`,
    `• Stage: _${stage}_`,
    `• Lyrics: *${lyricsLen} chars*`,
  ].join("\n");
}

function runPythonEngineWithProgress(args, onProgress) {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", args, { cwd: process.cwd() });
    let stderr = "";
    let lastPushAt = 0;
    let lastPct = -1;

    const pushProgress = async (pct, stage, force = false) => {
      const now = Date.now();
      if (!force && pct === lastPct && now - lastPushAt < 1500) return;
      if (!force && now - lastPushAt < 900 && pct < 100) return;
      lastPct = pct;
      lastPushAt = now;
      await onProgress(pct, stage);
    };

    child.stdout.on("data", (chunk) => {
      const lines = chunk.toString("utf8").split(/\r?\n/);
      for (const line of lines) {
        const match = line.match(/^PROGRESS:\s*(\d{1,3})\s*\|\s*(.+)$/);
        if (match) {
          const pct = Math.max(1, Math.min(100, parseInt(match[1], 10)));
          const stage = match[2].trim();
          pushProgress(pct, stage, pct === 100).catch(() => {});
        }
      }
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `music_engine.py exited with code ${code}`));
    });
  });
}

export function getMusicSession(jid) {
  return sessions.get(jid) || null;
}

export async function getMusicStatusText(jid) {
  const s = sessions.get(jid);
  if (!s) return "ℹ️ No active music session right now. Send *.make* to start.";
  const pct = s.progressPct ?? 0;
  return [
    `🎵 *MUSIC STUDIO STATUS*`,
    `• Step: *${s.step}*`,
    pct > 0 ? `• Progress: *[${makeBar(pct)}] ${pct}%* (${s.stage || "working"})` : ``,
    `• Lyrics Saved: *${s.lyrics ? `${s.lyrics.length} chars` : "No"}*`,
    `• Length: *${Math.round(s.durationSec / 60)} min (${s.durationSec}s)*`,
    `• Voice Ref: *${s.voicePath ? "Uploaded" : "Waiting"}*`,
  ]
    .filter(Boolean)
    .join("\n");
}

export async function startMusicFlow(sock, jid) {
  sessions.set(jid, {
    step: "WAITING_LYRICS",
    lyrics: "",
    durationSec: 240,
    voicePath: null,
    progressPct: 0,
    stage: "Waiting for lyrics",
    startedAt: Date.now(),
  });
  await sock.sendMessage(jid, {
    text:
      "🎵 *LOCAL MUSIC STUDIO (No Cloud API)*\n\n" +
      "Step 1/3: Send your *lyrics* now (or type `.cancel` to exit).",
  });
}

export async function handleMusicStep(sock, msg, jid, text, updateCard) {
  const session = sessions.get(jid);
  if (!session) return false;

  const lower = (text || "").trim().toLowerCase();
  if (lower === ".cancel") {
    sessions.delete(jid);
    await sock.sendMessage(jid, { text: "🛑 Music session cancelled." });
    return true;
  }
  if (lower === ".musicstatus") {
    await sock.sendMessage(jid, { text: await getMusicStatusText(jid) });
    return true;
  }

  const m = unwrap(msg);
  const quotedAudio = m?.extendedTextMessage?.contextInfo?.quotedMessage?.audioMessage;
  const audioMsg = m?.audioMessage || quotedAudio;

  if (session.step === "WAITING_LYRICS") {
    if (!text) {
      await sock.sendMessage(jid, { text: "⚠️ Please send your lyrics text (or `.cancel`)." });
      return true;
    }
    session.lyrics = text;
    session.step = "WAITING_LENGTH";
    sessions.set(jid, session);
    await sock.sendMessage(jid, {
      text:
        "✅ Lyrics saved!\n\n" +
        "Step 2/3: How long should the track be? Reply with *2*, *3*, *4*, or *5* (minutes).",
    });
    return true;
  }

  if (session.step === "WAITING_LENGTH") {
    const mins = parseInt((text || "").replace(/\D/g, ""), 10);
    if (!mins || mins < 1 || mins > 7) {
      await sock.sendMessage(jid, {
        text: "⚠️ Reply with a number of minutes between *2* and *5* (e.g., `4`).",
      });
      return true;
    }
    session.durationSec = mins * 60;
    session.step = "WAITING_VOICE";
    sessions.set(jid, session);
    await sock.sendMessage(jid, {
      text:
        `⏱️ Track length set to *${mins} minutes (${session.durationSec}s)*.\n\n` +
        "Step 3/3: Send or reply with a *voice note or audio file* of your voice.",
    });
    return true;
  }

  if (session.step === "WAITING_VOICE") {
    if (!audioMsg) {
      await sock.sendMessage(jid, {
        text: "⚠️ Send or reply to a *voice note / audio clip* so I can mix your voice into the track.",
      });
      return true;
    }

    await fs.mkdir("./music_work", { recursive: true });
    const stream = await downloadContentFromMessage(audioMsg, "audio");
    const chunks = [];
    for await (const c of stream) chunks.push(c);
    const voicePath = path.resolve("./music_work", `voice_${Date.now()}.ogg`);
    await fs.writeFile(voicePath, Buffer.concat(chunks));

    session.voicePath = voicePath;
    session.step = "RENDERING";
    session.progressPct = 1;
    session.stage = "Voice uploaded, starting engine";
    sessions.set(jid, session);

    const mins = Math.round(session.durationSec / 60);
    const outAudio = path.resolve("./music_work", `track_${Date.now()}.mp3`);
    await updateCard(
      formatRenderCard(mins, session.durationSec, 1, session.stage, session.lyrics.length)
    );

    await runPythonEngineWithProgress(
      [
        "./music_engine.py",
        "--lyrics",
        session.lyrics,
        "--voice",
        voicePath,
        "--duration",
        String(session.durationSec),
        "--out",
        outAudio,
      ],
      async (pct, stage) => {
        session.progressPct = pct;
        session.stage = stage;
        sessions.set(jid, session);
        await updateCard(
          formatRenderCard(mins, session.durationSec, pct, stage, session.lyrics.length)
        );
      }
    );

    await sock.sendMessage(jid, {
      audio: await fs.readFile(outAudio),
      mimetype: "audio/mpeg",
      fileName: `voh_${mins}min_track.mp3`,
    });

    await updateCard(
      formatRenderCard(mins, session.durationSec, 100, "Sent to WhatsApp!", session.lyrics.length)
    );
    sessions.delete(jid);
    return true;
  }

  return true;
}
