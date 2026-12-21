import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const CONFIG_PATH = path.resolve("./plugin_config.json");

export class PluginEngine {
  constructor(pluginsDir = path.resolve("./src/plugins")) {
    this.pluginsDir = pluginsDir;
    this.commands = new Map();      // commandName -> entry
    this.detectors = [];          // { id, category, label, test, run }
    this.modules = [];            // loaded plugin modules
    this.config = {
      prefix: "!",
      autoDetectEnabled: true,
      disabledPlugins: [],
      disabledCommands: [],
    };
  }

  async loadConfig() {
    try {
      const raw = JSON.parse(await fs.readFile(CONFIG_PATH, "utf8"));
      this.config = { ...this.config, ...raw };
    } catch {
      // First run uses defaults
    }
    return this.config;
  }

  async saveConfig() {
    await fs.writeFile(CONFIG_PATH, JSON.stringify(this.config, null, 2));
  }

  async collectJsFiles(dir) {
    const out = [];
    let entries = [];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(...(await this.collectJsFiles(full)));
      } else if (entry.isFile() && entry.name.endsWith(".js")) {
        out.push(full);
      }
    }
    return out.sort();
  }

  async loadPlugins() {
    await this.loadConfig();
    this.commands.clear();
    this.detectors = [];
    this.modules = [];

    const files = await this.collectJsFiles(this.pluginsDir);
    for (const file of files) {
      const rel = path.relative(this.pluginsDir, file);
      const folderCat = rel.includes(path.sep) ? rel.split(path.sep)[0] : "general";
      const modUrl = `${pathToFileURL(file).href}?v=${Date.now()}`;
      const mod = await import(modUrl);
      const plugin = mod.default || mod;
      if (!plugin) continue;

      const category = String(plugin.category || folderCat).toLowerCase();
      const pluginId = String(plugin.name || path.basename(file, ".js"));
      const pluginDisabled = this.config.disabledPlugins.includes(pluginId);

      const cmdList = Array.isArray(plugin.commands) ? plugin.commands : [];
      for (const cmd of cmdList) {
        const names = [cmd.name, ...(cmd.aliases || [])]
          .map((n) => String(n || "").trim().toLowerCase())
          .filter(Boolean);
        if (!names.length) continue;

        const primary = names[0];
        if (this.config.disabledCommands.includes(primary)) continue;

        const entry = {
          name: primary,
          aliases: names.slice(1),
          category,
          pluginId,
          pluginDisabled,
          menuCategory: this.menuCategoryFor(primary, category),
          desc: cmd.desc || plugin.description || "Active feature",
          usage: cmd.usage || `${this.config.prefix}${primary}`,
          run: cmd.run,
        };

        if (this.commands.has(primary)) {
          const existing = this.commands.get(primary);
          console.warn(`[PLUGIN COLLISION] ${primary} from ${pluginId} ignored; already registered by ${existing.pluginId}.`);
          continue;
        }
        this.commands.set(primary, entry);
        for (const alias of [...new Set(names.slice(1))]) {
          if (this.commands.has(alias)) {
            const existing = this.commands.get(alias);
            console.warn(`[PLUGIN ALIAS COLLISION] ${alias} from ${pluginId} ignored; already registered by ${existing.pluginId}.`);
            continue;
          }
          this.commands.set(alias, entry);
        }
      }

      const detList = Array.isArray(plugin.detectors) ? plugin.detectors : [];
      for (const det of detList) {
        if (typeof det.test === "function" && typeof det.run === "function") {
          this.detectors.push({
            id: det.id || `${pluginId}:${det.label || "detector"}`,
            category,
            pluginId,
            pluginDisabled,
            label: det.label || det.id || "Auto-Detect",
            test: det.test,
            run: det.run,
          });
        }
      }

      this.modules.push({
        pluginId,
        category,
        file: rel,
        disabled: pluginDisabled,
        commandCount: cmdList.length,
        detectorCount: detList.length,
      });
    }

    return {
      plugins: this.modules.length,
      commands: this.uniqueCommands().length,
      detectors: this.detectors.length,
    };
  }

  uniqueCommands() {
    const seen = new Set();
    const list = [];
    for (const entry of this.commands.values()) {
      if (!entry.pluginDisabled && !seen.has(entry.name)) {
        seen.add(entry.name);
        list.push(entry);
      }
    }
    return list;
  }

  activeDetectors() {
    if (!this.config.autoDetectEnabled) return [];
    return this.detectors.filter((d) => !d.pluginDisabled);
  }

  menuCategoryFor(name, pluginCategory = "") {
    const key = String(name || "").toLowerCase();
    const category = String(pluginCategory || "").toLowerCase();
    const owner = new Set(["mode","settings","password","resetpassword","setprefix","delprefix","setcmd","delcmd","listcmd","allowcmd","addsudo","delsudo","sudolist","block","unblock","ban","unban","clearsession","cleartmp"]);
    const bot = new Set(["owner","ping","alive","runtime","repo","health","sessions","sysinfo","whoami","workstats","plugins","features","feature"]);
    const ai = new Set(["ai","gpt","qwen","allam","ask","aioptin","aioptout","autopilot","aiclear","imagine","flux","dalle","sora","imageedit","editai","bananagen"]);
    const downloader = new Set(["play","song","music","ytmp3","mp3","ytmp4","video","instagram","download","dl","tiktok","tt","facebook","fb","pinterest","movie","gitclone","apk","pixabay","gif","tourl","mediafire","tgdl","mega","xdown","ytdoc","ringtone","wikimedia","capcut","gdrive","threads","spotify","tiktokmp3"]);
    const audio = new Set(["bass","deep","blown","earrape","fast","slow","fat","squirrel","nightcore","robot","areverse","8d","echo","reverb","vibrato","tremolo","radio","alien","audiofx","tomp3","tovoice","trim","volume","tempo"]);
    const converter = new Set(["sticker","s","simage","toimg","removebg","upscale","remini","spotifycard","take","tovideo","attp","qc","emojimix","tgsticker","blur","meme","getpp","wasted","character","crop","circle","round","ttp","brat","memegen","tomp4","tovn","saudio","saudioformat","ss","vsticker","tsticker"]);
    const games = new Set(["gamelist","math","trivia","scramble","wordle","hangman","guess","ttt","tictactoe","wyr","rps","slots","tod","truth","dare","riddle","8ball","dice","coin","random","pick","guessflag","guessanime","guessgenshin","guessgame","guesslogo","guesshero","hint","giveup"]);
    const fun = new Set(["joke","fact","quote","compliment","insult","roast","flirt","ship","simp","stupid","shayari","goodnight","goodmorning","roseday","iloveyou","couplepp","coffe","quotes","joke2","question","teddy","lovemsg","handsome","pretty","weeb","waifu"]);
    const anime = new Set(["pokemon","pokepic","animepic","animewall","wallpaper","animenews"]);
    const stalk = new Set(["gitstalk","npmstalk","tgstalk","ttstalk","xstalk","thrstalk","pinstalk","genshin"]);
    const logo = new Set(["fancy","gfx","gfx2","gfx3","gfx4","gfx5","gfx6","gfx7","gfx8","gfx9","gfx10","gfx11","gfx12","metallic","ice","snow","impressive","matrix","neon","light","devil","purple","thunder","leaves","1917","arena","hacker","sand","blackpink","glitch","fire","slice","glow","gitch1","steal","avenger","marvel","glitch2","grafiti","spongebob","brandlogo"]);
    const premium = new Set(["premium","setbotpp","autoreply","groupprivate","away","schedule","filter","persona","ghost","chreact","pollvote"]);
    if (owner.has(key)) return "owner";
    if (bot.has(key) || category === "system") return "bot";
    if (games.has(key)) return "games";
    if (fun.has(key)) return "fun";
    if (anime.has(key)) return "anime";
    if (stalk.has(key)) return "stalk";
    if (logo.has(key)) return "logo";
    if (premium.has(key)) return "premium";
    if (ai.has(key)) return "ai";
    if (downloader.has(key)) return "downloader";
    if (audio.has(key)) return "audio";
    if (converter.has(key) || category === "media") return "converter";
    if (category === "groups" || category === "moderation") return "groups";
    if (["utility","campaigns","business"].includes(category)) return "tools";
    return category || "tools";
  }

  formatCategoryTitle(cat) {
    const titles = {
      owner: "👑 OWNER COMMANDS",
      bot: "💻 BOT COMMANDS",
      groups: "👥 GROUP COMMANDS",
      ai: "🤖 AI COMMANDS",
      downloader: "📥 DOWNLOADER COMMANDS",
      audio: "🎚️ AUDIO COMMANDS",
      converter: "🎨 CONVERTER COMMANDS",
      logo: "🔤 LOGO MAKER COMMANDS",
      tools: "🛠️ TOOLS COMMANDS",
      stalk: "🕵️ STALK COMMANDS",
      games: "🎮 GAMES COMMANDS",
      fun: "🎯 FUN COMMANDS",
      anime: "🌸 ANIME COMMANDS",
      premium: "👑 PREMIUM COMMANDS",
      groups: "👥 GROUP & COMMUNITY",
      moderation: "🛡️ AUTO-DETECT & GUARD",
      media: "🎬 MEDIA, AUDIO & STICKERS",
      utility: "🧰 TEXT, DATA & UTILITIES",
      campaigns: "📣 BROADCAST & CAMPAIGNS",
      system: "⚙️ SYSTEM, CONTACTS & STUDIO",
    };
    if (titles[cat]) return titles[cat];
    return `📦 ${cat.replace(/[-_]+/g, " ").toUpperCase()}`;
  }

  buildMenu(filterCategory = "") {
    const p = this.config.prefix || "!";
    const cmds = this.uniqueCommands();
    const dets = this.activeDetectors();
    const grouped = new Map();
    const filter = String(filterCategory || "").trim().toLowerCase();

    for (const command of cmds) {
      const menuCategory = command.menuCategory || command.category;
      if (filter && command.category !== filter && menuCategory !== filter) continue;
      if (!grouped.has(menuCategory)) grouped.set(menuCategory, []);
      grouped.get(menuCategory).push(command);
    }

    const categories = [...grouped.keys()].sort();
    const visibleCount = categories.reduce((total, category) => total + grouped.get(category).length, 0);
    const lines = [
      "╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮",
      "          ⚡⚡ 𝐕𝐎𝐈𝐃 𝐒𝐏𝐀𝐌 ⚡⚡",
      "     𝗪𝗛𝗔𝗧𝗦𝗔𝗣𝗣 · 𝗖𝗢𝗠𝗠𝗔𝗡𝗗 𝗖𝗘𝗡𝗧𝗥𝗘",
      "╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯",
      "",
      "  Your commands. One control centre.",
      `  📚 Available commands: ${visibleCount}${filter ? ` · ${filter.toUpperCase()}` : ""}`,
      `  🧠 Auto-detect: ${this.config.autoDetectEnabled ? "ON" : "OFF"} · ${dets.length} active rules`,
      `  ⌨️ Prefix: ${p}   ·   🔄 Reload: ${p}reload`,
      "",
      "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━",
    ];

    for (const category of categories) {
      const items = grouped.get(category).sort((a, b) => a.name.localeCompare(b.name));
      lines.push("", `┏━ ${this.formatCategoryTitle(category)} ━ ${items.length} ━┓`);
      for (const item of items) {
        lines.push(`┃  ${p}${item.name}`);
        if (item.desc) lines.push(`┃     ${String(item.desc).replace(/\\s+/g, " ").trim()}`);
        if (item.aliases?.length) lines.push(`┃     Aliases: ${item.aliases.map((alias) => `${p}${alias}`).join(", ")}`);
      }
      lines.push("┗━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
    }

    if (dets.length && !filter) {
      lines.push("", `🕵️ 𝗔𝗨𝗧𝗢-𝗗𝗘𝗧𝗘𝗖𝗧 𝗥𝗨𝗟𝗘𝗦 · ${dets.length}`);
      for (const detector of dets) {
        lines.push(`  • ${detector.label} · ${detector.category}`);
      }
    }

    lines.push(
      "",
      "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━",
      `💡 Browse a category: ${p}menu <category>`,
      `Example: ${p}menu utility`,
      "⚡ VOID SPAM · Built for control.",
      "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━",
    );
    return lines.join("\n");
  }

  async runAutoDetectors(ctx) {
    if (!this.config.autoDetectEnabled) return false;
    let handled = false;
    for (const det of this.activeDetectors()) {
      try {
        const matched = await det.test(ctx);
        if (matched) {
          await det.run(ctx, matched);
          handled = true;
        }
      } catch (err) {
        console.error(`[DETECTOR ${det.id}]`, err?.message || err);
      }
    }
    return handled;
  }

  async handleCommand(rawName, argsText, ctx) {
    return this.runCommand(rawName, argsText, ctx);
  }

  async runCommand(rawName, argsText, ctx) {
    const key = String(rawName || "").trim().toLowerCase();
    const entry = this.commands.get(key);
    if (!entry || entry.pluginDisabled) return false;
    await entry.run(ctx, argsText || "");
    return true;
  }
}
