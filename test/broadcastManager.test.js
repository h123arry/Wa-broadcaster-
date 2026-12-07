import test from "node:test";
import assert from "node:assert/strict";
import { spinText } from "../broadcastManager.js";

test("spinText substitutes a contact name", () => {
  assert.equal(spinText("Hello {name}", { name: "Harrison" }), "Hello Harrison");
});

test("spinText uses a safe fallback for an empty contact name", () => {
  assert.equal(spinText("Hello {name}", {}), "Hello friend");
});

test("spinText resolves alternatives without leaving braces", () => {
  for (let i = 0; i < 30; i++) {
    const result = spinText("{Hello|Hi} {name}", { name: "Sam" });
    assert.ok(["Hello Sam", "Hi Sam"].includes(result));
  }
});

test("spinText handles an empty template", () => {
  assert.equal(spinText(""), "");
});
