import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PluginEngine } from "../src/pluginEngine.js";

test("plugin engine keeps one menu entry and first registration for duplicate commands", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wa-plugin-test-"));
  const plugins = path.join(root, "plugins");
  await fs.mkdir(path.join(plugins, "one"), { recursive: true });
  await fs.mkdir(path.join(plugins, "two"), { recursive: true });
  try {
    await fs.writeFile(path.join(plugins, "one", "first.js"), 'export default { name: "first", commands: [{ name: "sharedtest", aliases: ["sharedalias"], run: async () => {} }] };');
    await fs.writeFile(path.join(plugins, "two", "second.js"), 'export default { name: "second", commands: [{ name: "sharedtest", aliases: ["secondalias"], run: async () => {} }] };');
    const engine = new PluginEngine(plugins);
    await engine.loadPlugins();
    assert.equal(engine.uniqueCommands().filter(c => c.name === "sharedtest").length, 1);
    assert.equal(engine.commands.get("sharedtest").pluginId, "first");
    assert.equal(engine.commands.has("secondalias"), false);
    assert.equal(engine.commands.get("sharedalias").pluginId, "first");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
