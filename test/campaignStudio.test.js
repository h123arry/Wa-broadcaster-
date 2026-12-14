import test from "node:test";
import assert from "node:assert/strict";
import { handleCampaignStudioRoute } from "../src/campaignStudio.js";

const sessionId = "studio-test-" + process.pid;

async function route(name, payload = {}, isOptedOut = () => false) {
  return handleCampaignStudioRoute(name, payload, { sessionId, isOptedOut });
}

test("audience import requires explicit consent and a recorded source", async () => {
  const result = await route("/studio/audience/import", { contacts: [
    { jid: "2348012345678", name: "Ada", tags: ["launch", "customers"], consent: true, consentSource: "Website opt-in form" },
    { jid: "2348012345679", name: "No consent", tags: ["launch"], consent: false, consentSource: "" },
  ] });
  assert.equal(result.added, 1);
  assert.equal(result.rejected, 1);
  assert.equal(result.total, 1);
});

test("audience resolution applies opt-out and seven-day frequency exclusions", async () => {
  const first = await route("/studio/audience/resolve", { tag: "launch", cooldownDays: 7 });
  assert.deepEqual(first.targets, ["2348012345678@s.whatsapp.net"]);

  const marked = await route("/studio/audience/mark-sent", { jids: first.targets });
  assert.equal(marked.updated, 1);

  const capped = await route("/studio/audience/resolve", { tag: "launch", cooldownDays: 7 });
  assert.equal(capped.total, 0);
  assert.equal(capped.excludedByFrequencyCap, 1);

  const optedOut = await route("/studio/audience/resolve", { tag: "launch" }, () => true);
  assert.equal(optedOut.total, 0);
});

test("template library creates, retrieves, lists and deletes templates", async () => {
  const saved = await route("/studio/template/save", { name: "launch-note", text: "Hello {name}, visit our launch page." });
  assert.equal(saved.template.name, "launch-note");

  const fetched = await route("/studio/template/get", { name: "launch-note" });
  assert.equal(fetched.template.text, "Hello {name}, visit our launch page.");

  const listed = await route("/studio/template/list");
  assert.ok(listed.templates.some((item) => item.name === "launch-note"));

  const deleted = await route("/studio/template/delete", { name: "launch-note" });
  assert.equal(deleted.deleted, 1);
});

test("invalid WhatsApp recipient identifiers are rejected", async () => {
  const result = await route("/studio/audience/import", { contacts: [
    { jid: "not-a-number", name: "Bad", tags: ["launch"], consent: true, consentSource: "Form" },
  ] });
  assert.equal(result.rejected, 1);
  assert.equal(result.total, 1);
});
