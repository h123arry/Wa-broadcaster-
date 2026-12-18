import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const dashboard = await readFile(new URL("../public/dashboard.html", import.meta.url), "utf8");

test("web inbox has one authoritative composer handler", () => {
  const handlers = dashboard.match(/\$\('inboxComposer'\)\.onsubmit=async event=>/g) || [];
  assert.equal(handlers.length, 1, "a duplicate handler can silently replace voice-note support");
});

test("live inbox and Telegram polling pauses in hidden tabs and avoids overlapping polls", () => {
  assert.match(dashboard, /if\(document\.hidden\)return/);
  assert.match(dashboard, /inboxPollInFlight/);
  assert.match(dashboard, /telegramPollInFlight/);
});
