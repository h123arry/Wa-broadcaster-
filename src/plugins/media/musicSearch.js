import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function fetchLyricsFromWeb(query) {
  // 1. Try LRCLIB search API (free, no key, fast)
  try {
    const res = await fetch(`https://lrclib.net/api/search?q=${encodeURIComponent(query)}`, {
      signal: AbortSignal.timeout(12000),
    });
    if (res.ok) {
      const list = await res.json();
      const hit = Array.isArray(list) ? list.find((item) => item?.plainLyrics) : null;
      if (hit?.plainLyrics) {
        return {
          title: hit.trackName || query,
          artist: hit.artistName || "",
          lyrics: hit.plainLyrics.trim(),
        };
      }
    }
  } catch {}

  // 2. Fallback to lyrics.ovh if formatted as "Artist - Title" or "Title by Artist"
  const byMatch = query.match(/^(.+?)\s+by\s+(.+)$/i);
  const dashMatch = query.match(/^(.+?)\s*-\s*(.+)$/);
  const artist = byMatch ? byMatch[2].trim() : dashMatch ? dashMatch[1].trim() : "";
  const title = byMatch ? byMatch[1].trim() : dashMatch ? dashMatch[2].trim() : "";

  if (artist && title) {
    try {
      const res = await fetch(
        `https://api.lyrics.ovh/v1/${encodeURIComponent(artist)}/${encodeURIComponent(title)}`,
        { signal: AbortSignal.timeout(12000) }
      );
      if (res.ok) {
        const data = await res.json();
        if (data?.lyrics) {
          return { title, artist, lyrics: data.lyrics.trim() };
        }
      }
    } catch {}
  }

  return null;
}

export default {
  name: "music-search",
  category: "media",
  description: "Search & download songs (!play) and fetch real song lyrics (!lyrics)",
  commands: [
    {
      name: "play",
      aliases: ["song", "mp3"],
      desc: "Search and send audio track: `!play Wishing Well by Juice WRLD`",
      run: async ({ sock, jid, msg }, args) => {
        const query = (args || "").trim();
        if (!query) {
          return sock.sendMessage(
            jid,
            { text: "⚠️ Usage: `!play Wishing Well by Juice WRLD`" },
            { quoted: msg }
          );
        }

        const statusMsg = await sock.sendMessage(
          jid,
          { text: `🔎 Searching & downloading: *${query}*...` },
          { quoted: msg }
        );

        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "voh-play-"));
        const outTemplate = path.join(tmpDir, "%(title).60s.%(ext)s");

        try {
          const { stdout } = await execFileAsync(
            "yt-dlp",
            [
              `ytsearch1:${query}`,
              "-x",
              "--audio-format",
              "mp3",
              "--audio-quality",
              "192K",
              "--no-playlist",
              "--max-filesize",
              "25M",
              "--print",
              "after_move:filepath",
              "-o",
              outTemplate,
            ],
            { timeout: 180000 }
          );

          const filePath = stdout
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean)
            .pop();

          if (!filePath) throw new Error("No audio file produced.");

          const fileName = path.basename(filePath);
          const audioBuf = await fs.readFile(filePath);

          await sock.sendMessage(
            jid,
            {
              audio: audioBuf,
              mimetype: "audio/mpeg",
              fileName,
            },
            { quoted: msg }
          );

          if (statusMsg?.key) {
            await sock.sendMessage(jid, {
              text: `🎵 Sent: *${fileName.replace(/\.mp3$/i, "")}*`,
              edit: statusMsg.key,
            });
          }
        } catch (err) {
          const errText = `❌ Could not fetch audio for *${query}*.\n_${err?.message || "yt-dlp error"}_`;
          if (statusMsg?.key) {
            await sock.sendMessage(jid, { text: errText, edit: statusMsg.key });
          } else {
            await sock.sendMessage(jid, { text: errText }, { quoted: msg });
          }
        } finally {
          await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
      },
    },
    {
      name: "lyrics",
      aliases: ["lyric"],
      desc: "Search & fetch song lyrics: `!lyrics Juice WRLD Wishing Well`",
      run: async ({ sock, jid, msg }, args) => {
        const query = (args || "").trim();
        if (!query) {
          return sock.sendMessage(
            jid,
            { text: "⚠️ Usage: `!lyrics Juice WRLD Wishing Well`" },
            { quoted: msg }
          );
        }

        const result = await fetchLyricsFromWeb(query);
        if (!result) {
          return sock.sendMessage(
            jid,
            { text: `❌ No lyrics found for *${query}*. Try \`!lyrics Title by Artist\`.` },
            { quoted: msg }
          );
        }

        const header = result.artist
          ? `🎤 *${result.title}* — _${result.artist}_\n\n`
          : `🎤 *${result.title}*\n\n`;
        await sock.sendMessage(
          jid,
          { text: header + result.lyrics.slice(0, 3800) },
          { quoted: msg }
        );
      },
    },
  ],
};
