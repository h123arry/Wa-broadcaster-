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

  formatCategoryTitle(cat) {
    const titles = {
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
      if (filter && command.category !== filter) continue;
      if (!grouped.has(command.category)) grouped.set(command.category, []);
      grouped.get(command.category).push(command);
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
