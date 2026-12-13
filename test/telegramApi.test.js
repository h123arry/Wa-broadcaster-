import test from "node:test";
import assert from "node:assert/strict";
import { createTelegramApi } from "../src/telegramApi.js";

function response(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

test("Telegram API honors retry_after and retries a rate-limited request", async () => {
  const calls = [];
  const waits = [];
  const queue = [
    response(429, { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 2 } }),
    response(200, { ok: true, result: { message_id: 42 } }),
  ];
  const api = createTelegramApi({
    token: "test-token",
    fetchImpl: async (url, init) => { calls.push({ url, init }); return queue.shift(); },
    wait: async (ms) => { waits.push(ms); },
  });
  const result = await api("sendMessage", { chat_id: 1, text: "hello" });
  assert.deepEqual(result, { message_id: 42 });
  assert.deepEqual(waits, [2000]);
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /\/bottest-token\/sendMessage$/);
});

test("callback acknowledgements are never delayed by rate-limit retries", async () => {
  let calls = 0;
  const api = createTelegramApi({
    token: "test-token",
    fetchImpl: async () => {
      calls++;
      return response(429, { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 1 } });
    },
    wait: async () => { throw new Error("callback acknowledgement must not sleep"); },
  });
  await assert.rejects(api("answerCallbackQuery", { callback_query_id: "abc" }), /Too Many Requests/);
  assert.equal(calls, 1);
});

test("non-rate-limit failures are surfaced without blind retries", async () => {
  let calls = 0;
  const api = createTelegramApi({
    token: "test-token",
    fetchImpl: async () => { calls++; return response(500, { ok: false, description: "Internal Server Error" }); },
    wait: async () => { throw new Error("must not retry"); },
  });
  await assert.rejects(api("sendMessage", { chat_id: 1, text: "hello" }), /Internal Server Error/);
  assert.equal(calls, 1);
});

test("rate-limit retry budget is bounded", async () => {
  let calls = 0;
  const api = createTelegramApi({
    token: "test-token",
    maxRateLimitRetries: 2,
    fetchImpl: async () => { calls++; return response(429, { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 0 } }); },
    wait: async () => {},
  });
  await assert.rejects(api("sendMessage", { chat_id: 1, text: "hello" }), /Too Many Requests/);
  assert.equal(calls, 3);
});

test("Telegram network failures do not expose the bot token in error messages", async () => {
  const token = "sensitive-test-token";
  const api = createTelegramApi({
    token,
    fetchImpl: async () => { throw new Error("request failed for https://api.telegram.org/bot" + token + "/sendMessage"); },
  });
  await assert.rejects(api("sendMessage", { chat_id: 1, text: "hello" }), (error) => {
    assert.equal(error.code, "TELEGRAM_NETWORK_ERROR");
    assert.equal(String(error.message).includes(token), false);
    return true;
  });
});
