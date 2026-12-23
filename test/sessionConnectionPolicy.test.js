import test from "node:test";
import assert from "node:assert/strict";
import { isCurrentWhatsAppSocket, reconnectDelayMs } from "../src/sessionConnectionPolicy.js";

test("only the active WhatsApp socket generation may update session state", () => {
  const oldSocket = {};
  const activeSocket = {};
  const entry = { sock: activeSocket, socketGeneration: 2 };

  assert.equal(isCurrentWhatsAppSocket(entry, activeSocket, 2), true);
  assert.equal(isCurrentWhatsAppSocket(entry, oldSocket, 1), false);
  assert.equal(isCurrentWhatsAppSocket(entry, oldSocket, 2), false);
  assert.equal(isCurrentWhatsAppSocket(entry, activeSocket, 1), false);
});

test("reconnect delay backs off and is capped", () => {
  assert.equal(reconnectDelayMs(0), 1500);
  assert.equal(reconnectDelayMs(1), 3000);
  assert.equal(reconnectDelayMs(2), 6000);
  assert.equal(reconnectDelayMs(5), 30000);
  assert.equal(reconnectDelayMs(20), 30000);
});
