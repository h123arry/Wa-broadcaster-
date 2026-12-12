import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PluginEngine } from "../src/pluginEngine.js";

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wa-broadcaster-plugins-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test("plugin engine loads commands and aliases", async (t) => {
  const dir = await fixture(t);
  await fs.writeFile(path.join(dir, "hello.js"), `export default { name: "hello", commands: [{ name: "hello", aliases: ["hi"], run: async () => {} }] };`);
  const engine = new PluginEngine(dir);
  const result = await engine.loadPlugins();
  assert.equal(result.plugins, 1);
  assert.equal(result.commands, 1);
  assert.equal(await engine.handleCommand("hi", "", {}), true);
});

test("a broken plugin does not prevent healthy plugins from loading", async (t) => {
  const dir = await fixture(t);
  await fs.writeFile(path.join(dir, "broken.js"), "export default {");
  await fs.writeFile(path.join(dir, "healthy.js"), `export default { commands: [{ name: "alive", run: async () => {} }] };`);
  const engine = new PluginEngine(dir);
  const result = await engine.loadPlugins();
  assert.equal(result.commands, 1);
  assert.equal(result.errors, 1);
  assert.equal(await engine.handleCommand("alive", "", {}), true);
});

test("duplicate command names and aliases never silently replace the first plugin", async (t) => {
  const dir = await fixture(t);
  await fs.writeFile(path.join(dir, "a.js"), `export default { name: "first", commands: [{ name: "start", aliases: ["go"], run: async () => {} }] };`);
  await fs.writeFile(path.join(dir, "b.js"), `export default { name: "second", commands: [{ name: "begin", aliases: ["go"], run: async () => {} }] };`);
  const engine = new PluginEngine(dir);
  const result = await engine.loadPlugins();
  assert.equal(result.conflicts, 1);
  assert.equal(engine.commands.get("go").pluginId, "first");
  assert.equal(engine.commands.get("begin").pluginId, "second");
});

test("commands without handlers are reported and not registered", async (t) => {
  const dir = await fixture(t);
  await fs.writeFile(path.join(dir, "invalid.js"), `export default { commands: [{ name: "broken" }] };`);
  const engine = new PluginEngine(dir);
  const result = await engine.loadPlugins();
  assert.equal(result.commands, 0);
  assert.equal(result.errors, 1);
});

test("disabling an alias disables the entire command entry", async (t) => {
  const dir = await fixture(t);
  await fs.writeFile(path.join(dir, "hello.js"), `export default { commands: [{ name: "hello", aliases: ["hi"], run: async () => {} }] };`);
  const configPath = path.join(dir, "plugin_config.json");
  await fs.writeFile(configPath, JSON.stringify({ disabledCommands: ["hi"] }));
  const engine = new PluginEngine(dir, configPath);
  const result = await engine.loadPlugins();
  assert.equal(result.commands, 0);
});
