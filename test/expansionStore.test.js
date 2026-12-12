import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

async function loadStore(t, prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const prior = process.env.BOT_DATA_DIR;
  process.env.BOT_DATA_DIR = dir;
  const url = pathToFileURL(path.resolve("src/expansionStore.js")).href + `?test=${Date.now()}-${Math.random()}`;
  const store = await import(url);
  t.after(async () => {
    if (prior === undefined) delete process.env.BOT_DATA_DIR;
    else process.env.BOT_DATA_DIR = prior;
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { dir, store };
}

test("expansion state transactions preserve concurrent updates", async (t) => {
  const { dir, store } = await loadStore(t, "wa-expansion-");
  await Promise.all(Array.from({ length: 40 }, (_, index) =>
    store.updateExpansionState((state) => {
      state.workflows ||= [];
      state.workflows.push({ id: `wf-${index}` });
    })
  ));
  const state = await store.readExpansionState();
  assert.equal(state.workflows.length, 40);
  assert.equal(new Set(state.workflows.map((row) => row.id)).size, 40);
  assert.ok(state.updatedAt);
  const stat = await fs.stat(path.join(dir, "expansion-state.json"));
  assert.equal(stat.mode & 0o077, 0, "state file must not be group/world accessible");
});

test("audit writes remain ordered, bounded and newest-first", async (t) => {
  const { store } = await loadStore(t, "wa-audit-");
  await Promise.all(Array.from({ length: 520 }, (_, index) =>
    store.appendAudit({ action: "test", target: String(index) })
  ));
  const rows = await store.readAudit(100);
  assert.equal(rows.length, 100);
  assert.equal(rows[0].target, "519");
  assert.equal(rows.at(-1).target, "420");
  const all = await store.readAudit(100);
  assert.equal(all.length, 100);
  assert.equal(all.at(-1).target, "420");
});

test("legacy state writer remains compatible", async (t) => {
  const { store } = await loadStore(t, "wa-legacy-");
  const state = await store.readExpansionState();
  state.workflows.push({ id: "legacy", keyword: "hello" });
  await store.writeExpansionState(state);
  assert.equal((await store.readExpansionState()).workflows[0].id, "legacy");
});
