import test from "node:test";
import assert from "node:assert/strict";
import { handlePromoRoute } from "../src/promoBridge.js";

function context() {
  const sock = {
    user: { id: "bot@s.whatsapp.net" },
    ev: { on() {} },
    async sendMessage() {},
  };
  return { sessionId: "test-session", createOrGetSession: async () => ({ sock }) };
}

test("campaign rejects recipients that are not WhatsApp JIDs", async () => {
  await assert.rejects(
    handlePromoRoute("/campaign/start", { targets: ["not-a-recipient"], text: "Hello" }, context()),
    /explicit WhatsApp phone or group JIDs/
  );
});

test("campaign deduplicates explicitly supplied WhatsApp recipients", async () => {
  const result = await handlePromoRoute("/campaign/start", {
    targets: ["2348012345678@s.whatsapp.net", "2348012345678@s.whatsapp.net"],
    text: "Hello",
  }, context());
  assert.equal(result.ok, true);
  assert.equal(result.total, 1);
});

test("campaign rejects more than 200 recipients", async () => {
  const targets = Array.from({ length: 201 }, (_, i) => `${1000000000 + i}@s.whatsapp.net`);
  await assert.rejects(
    handlePromoRoute("/campaign/start", { targets, text: "Hello" }, context()),
    /limited to 200/
  );
});

test("campaign rejects messages over 4,000 characters", async () => {
  await assert.rejects(
    handlePromoRoute("/campaign/start", { targets: ["2348012345678@s.whatsapp.net"], text: "x".repeat(4001) }, context()),
    /4,000 characters or fewer/
  );
});
