import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const CONFIG_PATH = path.resolve("./plugin_config.json");

export class PluginEngine {
  constructor(pluginsDir = path.resolve("./src/plugins"), configPath = CONFIG_PATH) {
    this.pluginsDir = pluginsDir;
    this.configPath = configPath;
    this.commands = new Map();      // commandName -> entry
    this.detectors = [];          // { id, category, label, test, run }
    this.modules = [];            // loaded plugin modules
    this.loadErrors = [];          // isolated plugin load failures
    this.conflicts = [];           // duplicate command names/aliases
    this.config = {
      prefix: "!",
      autoDetectEnabled: true,
      disabledPlugins: [],
      disabledCommands: [],
    };
  }

  async loadConfig() {
    try {
      const parsed = JSON.parse(await fs.readFile(this.configPath, "utf8"));
      const raw = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
      this.config = {
        ...this.config,
        ...raw,
        prefix: typeof raw.prefix === "string" && raw.prefix.trim() ? raw.prefix.trim().slice(0, 4) : this.config.prefix,
        disabledPlugins: Array.isArray(raw.disabledPlugins) ? raw.disabledPlugins.filter((v) => typeof v === "string") : this.config.disabledPlugins,
        disabledCommands: Array.isArray(raw.disabledCommands) ? raw.disabledCommands.filter((v) => typeof v === "string") : this.config.disabledCommands,
        autoDetectEnabled: typeof raw.autoDetectEnabled === "boolean" ? raw.autoDetectEnabled : this.config.autoDetectEnabled,
      };
    } catch {
      // First run uses defaults
    }
    return this.config;
  }

  async saveConfig() {
    const tempPath = `${this.configPath}.tmp`;
    await fs.writeFile(tempPath, JSON.stringify(this.config, null, 2), { mode: 0o600 });
    await fs.rename(tempPath, CONFIG_PATH);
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
    this.loadErrors = [];
    this.conflicts = [];

    const files = await this.collectJsFiles(this.pluginsDir);
    for (const file of files) {
      const rel = path.relative(this.pluginsDir, file);
      const folderCat = rel.includes(path.sep) ? rel.split(path.sep)[0] : "general";
      const modUrl = `${pathToFileURL(file).href}?v=${Date.now()}`;
      let mod;
      try {
        mod = await import(modUrl);
      } catch (error) {
        this.loadErrors.push({ file: rel, error: error?.message || String(error) });
        console.error(`[PLUGIN LOAD] ${rel}:`, error?.message || error);
        continue;
      }
      const plugin = mod.default || mod;
      if (!plugin || typeof plugin !== "object") {
        this.loadErrors.push({ file: rel, error: "Plugin must export an object or default object." });
        continue;
      }

      const category = String(plugin.category || folderCat).toLowerCase();
      const pluginId = String(plugin.name || path.basename(file, ".js"));
      const pluginDisabled = this.config.disabledPlugins.includes(pluginId);

      const cmdList = Array.isArray(plugin.commands) ? plugin.commands : [];
      for (const cmd of cmdList) {
        if (!cmd || typeof cmd !== "object") {
          this.loadErrors.push({ file: rel, error: "Command entry must be an object." });
          continue;
        }
        const aliases = Array.isArray(cmd.aliases) ? cmd.aliases : [];
        const names = [cmd.name, ...aliases]
          .map((n) => String(n || "").trim().toLowerCase())
          .filter(Boolean);
        if (!names.length) continue;

        if (typeof cmd.run !== "function") {
          this.loadErrors.push({ file: rel, error: `Command "${names[0]}" has no run function.` });
          continue;
        }
        const primary = names[0];
        if (names.some((name) => this.config.disabledCommands.includes(name))) continue;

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

        for (const aliasOrName of names) {
          const existing = this.commands.get(aliasOrName);
          if (existing) {
            this.conflicts.push({ command: aliasOrName, kept: existing.pluginId, skipped: pluginId, file: rel });
            continue;
          }
          this.commands.set(aliasOrName, entry);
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
      errors: this.loadErrors.length,
      conflicts: this.conflicts.length,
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

    for (const command of cmds) {
      if (filterCategory && command.category !== filterCategory.toLowerCase()) continue;
      if (!grouped.has(command.category)) grouped.set(command.category, []);
      grouped.get(command.category).push(command);
    }

    const categories = [...grouped.keys()].sort();
    const visibleCount = categories.reduce((total, category) => total + grouped.get(category).length, 0);
    const lines = [
      "╭━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╮",
      "       ⚡ WA BOT COMMAND CENTRE",
      "╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯",
      "",
      `  📚 Commands: ${visibleCount}${filterCategory ? ` in ${filterCategory}` : ""}`,
      `  🧠 Auto-detect: ${this.config.autoDetectEnabled ? "ON" : "OFF"} (${dets.length} active)`,
      `  ⌨️ Prefix: ${p}    🔄 Reload: ${p}reload`,
      "",
      "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━",
    ];

    for (const category of categories) {
      const items = grouped.get(category).sort((a, b) => a.name.localeCompare(b.name));
      lines.push("", `┏━ ${this.formatCategoryTitle(category)} ━ (${items.length})`);
      for (const item of items) {
        lines.push(`┃  ${p}${item.name}`);
        if (item.desc) lines.push(`┃     ${String(item.desc).replace(/\s+/g, " ").trim()}`);
      }
      lines.push("┗━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
    }

    if (dets.length && !filterCategory) {
      lines.push("", `🕵️ AUTO-DETECT RULES (${dets.length})`);
      for (const detector of dets) {
        lines.push(`  • ${detector.label} · ${detector.category}`);
      }
    }

    lines.push(
      "",
      "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━",
      `💡 Filter: ${p}menu <category>`,
      `Example: ${p}menu utility`,
      "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━",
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
