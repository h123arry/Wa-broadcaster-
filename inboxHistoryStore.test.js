import test from "node:test";
import assert from "node:assert/strict";
import { isInboxHistoryConfigured, loadInboxHistory, saveInboxHistory, loadInboxChatState, saveInboxChatState } from "./src/inboxHistoryStore.js";

test("inbox history safely falls back when Cloudflare D1 is not configured", async () => {
  const names = ["CF_ACCOUNT_ID", "CF_D1_DATABASE_ID", "CF_API_TOKEN"];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    for (const name of names) delete process.env[name];
    assert.equal(isInboxHistoryConfigured(), false);
    assert.equal(await loadInboxHistory("default"), null);
    assert.equal(await saveInboxHistory("default", []), false);\n    assert.deepEqual(await loadInboxChatState("default"), {});\n    assert.equal(await saveInboxChatState("default", {}), false);
  } finally {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
});
