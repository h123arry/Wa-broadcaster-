import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

test("expansion state persists and audit history is bounded/readable", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wa-expansion-test-"));
  process.env.BOT_DATA_DIR = dir;
  const store = await import("../src/expansionStore.js?test=" + Date.now());
  try {
    const state = await store.readExpansionState();
    state.workflows.push({ id: "wf_test", keyword: "hello" });
    await store.writeExpansionState(state);
    assert.equal((await store.readExpansionState()).workflows[0].id, "wf_test");
    await store.appendAudit({ actor: "tester", action: "test_event" });
    const audit = await store.readAudit(5);
    assert.equal(audit[0].action, "test_event");
    const stat = await fs.stat(path.join(dir, "expansion-state.json"));
    assert.ok((stat.mode & 0o077) === 0, "runtime state should not be group/world accessible");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
