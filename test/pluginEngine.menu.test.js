import test from "node:test";
import assert from "node:assert/strict";
import { PluginEngine } from "../src/pluginEngine.js";

function makeEngine() {
  const engine = new PluginEngine();
  engine.config.prefix = "!";
  engine.config.autoDetectEnabled = true;
  engine.commands.set("help", {
    name: "help", aliases: ["h"], category: "utility",
    pluginId: "core", pluginDisabled: false,
    desc: "Show help information",
  });
  engine.commands.set("health", {
    name: "health", aliases: [], category: "system",
    pluginId: "core", pluginDisabled: false,
    desc: "Check live system health",
  });
  engine.commands.set("hidden", {
    name: "hidden", aliases: [], category: "system",
    pluginId: "disabled-plugin", pluginDisabled: true,
    desc: "Must not appear",
  });
  engine.detectors.push({
    id: "link-guard", category: "moderation", pluginDisabled: false,
    label: "Suspicious link guard",
  });
  return engine;
}

test("WhatsApp menu uses VOID SPAM branding and lists active commands and aliases", () => {
  const menu = makeEngine().buildMenu();
  assert.match(menu, /𝐕𝐎𝐈𝐃 𝐒𝐏𝐀𝐌/);
  assert.match(menu, /𝗪𝗛𝗔𝗧𝗦𝗔𝗣𝗣 · 𝗖𝗢𝗠𝗠𝗔𝗡𝗗 𝗖𝗘𝗡𝗧𝗥𝗘/);
  assert.match(menu, /!help/);
  assert.match(menu, /Aliases: !h/);
  assert.match(menu, /!health/);
  assert.match(menu, /Suspicious link guard/);
  assert.doesNotMatch(menu, /!hidden|Must not appear/);
  assert.match(menu, /Available commands: 2/);
});

test("WhatsApp menu category filter only lists commands in that category", () => {
  const menu = makeEngine().buildMenu("utility");
  assert.match(menu, /!help/);
  assert.doesNotMatch(menu, /!health|Suspicious link guard/);
  assert.match(menu, /Available commands: 1 · UTILITY/);
});
