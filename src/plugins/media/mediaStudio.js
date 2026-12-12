import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);

export default {
  name: "media-studio",
  category: "media",
  description: "Media processing capability checks and conversion workflow guidance",
  commands: [
    {
      name: "mediahealth",
      aliases: ["ffmpegcheck"],
      desc: "Check whether FFmpeg is available for audio/video conversions",
      run: async ({ sock, jid }) => {
        try {
          const { stdout } = await execFileAsync("ffmpeg", ["-version"], { timeout: 5000, maxBuffer: 1024 * 1024 });
          await sock.sendMessage(jid, { text: `🎬 *MEDIA STUDIO*\n• FFmpeg: available\n• Version: ${String(stdout).split("\n")[0].slice(0, 180)}\n• Existing tools: sticker conversion, audio extraction and media inspection.` });
        } catch {
          await sock.sendMessage(jid, { text: "🎬 *MEDIA STUDIO*\n• FFmpeg: not installed or not on PATH\n• Existing media inspection still works. Audio/video conversion commands need FFmpeg on the host." });
        }
      },
    },
    {
      name: "mediahelp",
      desc: "List supported media processing commands",
      run: async ({ sock, jid, engine }) => {
        const rows = (engine?.uniqueCommands?.() || []).filter(c => c.category === "media");
        await sock.sendMessage(jid, { text: "🎞️ *MEDIA STUDIO COMMANDS*\n" + rows.map(c => `• !${c.name} · ${c.desc}`).join("\n") });
      },
    },
  ],
};
