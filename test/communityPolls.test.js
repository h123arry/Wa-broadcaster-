import test from "node:test";
import assert from "node:assert/strict";
import { parsePollInput } from "../src/plugins/groups/communityPolls.js";

test("single-choice polls accept a question and 2-12 unique options", () => {
  const poll = parsePollInput("Lunch? | Rice | Pasta");
  assert.deepEqual(poll, {
    name: "Lunch?",
    values: ["Rice", "Pasta"],
    selectableCount: 1,
  });
});

test("multi-choice polls allow selecting every option", () => {
  const poll = parsePollInput("Choose topics | News | Music | Sports", true);
  assert.equal(poll.selectableCount, 3);
});

test("polls reject missing or excessive options", () => {
  assert.throws(() => parsePollInput("Question | Only one"), /between 2 and 12/);
  assert.throws(() => parsePollInput("Question | " + Array.from({length:13},(_,i)=>"Option "+i).join(" | ")), /between 2 and 12/);
});

test("polls reject duplicate options regardless of case", () => {
  assert.throws(() => parsePollInput("Question | Yes | yes"), /unique/);
});

test("polls enforce WhatsApp question and option length limits", () => {
  assert.throws(() => parsePollInput("Q".repeat(256) + " | A | B"), /255 characters/);
  assert.throws(() => parsePollInput("Question | " + "A".repeat(101) + " | B"), /100 characters/);
});
