import test from "node:test";
import assert from "node:assert/strict";
import { BRAND_NAME, styleInlineKeyboard, styleTelegramText } from "../src/telegramPresentation.js";

test("styles VOID SPAM branding and headings while preserving normal copy", () => {
  const result = styleTelegramText("VOID SPAM\nSYSTEM STATUS\nYour WhatsApp session is connected.");
  assert.equal(result, "𝐕𝐎𝐈𝐃 𝐒𝐏𝐀𝐌\n𝗦𝗬𝗦𝗧𝗘𝗠 𝗦𝗧𝗔𝗧𝗨𝗦\nYour WhatsApp session is connected.");
});

test("styles the legacy control-centre title as VOID SPAM", () => {
  assert.equal(styleTelegramText("WA BROADCASTER CONTROL CENTRE"), BRAND_NAME + " · 𝗖𝗢𝗡𝗧𝗥𝗢𝗟 𝗖𝗘𝗡𝗧𝗥𝗘");
});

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

test("applies the official brand typography to inline keyboard labels", () => {
  const output = styleInlineKeyboard({ inline_keyboard: [[
    { text: "Open VOID SPAM app", callback_data: "app:home" },
    { text: "VOID SPAM settings", callback_data: "settings", style: "primary" },
  ]] });
  assert.equal(output.inline_keyboard[0][0].text, "Open " + BRAND_NAME + " app");
  assert.equal(output.inline_keyboard[0][1].text, BRAND_NAME + " settings");
  assert.equal(output.inline_keyboard[0][1].style, "primary");
});

test("leaves non-inline reply markup untouched", () => {
  const input = { force_reply: true };
  assert.equal(styleInlineKeyboard(input), input);
});
