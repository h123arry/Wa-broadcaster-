import test from "node:test";
import assert from "node:assert/strict";
import { styleInlineKeyboard } from "../src/telegramPresentation.js";

test("styles navigation, positive and destructive inline actions", () => {
  const input = { inline_keyboard: [[
    { text: "Dashboard", callback_data: "dashboard" },
    { text: "Pair WhatsApp", callback_data: "pair" },
    { text: "Disconnect", callback_data: "logout" },
    { text: "Unstyled action", callback_data: "unknown" },
  ]] };
  const output = styleInlineKeyboard(input);
  assert.deepEqual(output.inline_keyboard[0].map((button) => button.style), ["primary", "success", "danger", undefined]);
  assert.equal(input.inline_keyboard[0][0].style, undefined);
});

test("leaves non-inline reply markup untouched", () => {
  const input = { force_reply: true };
  assert.equal(styleInlineKeyboard(input), input);
});
