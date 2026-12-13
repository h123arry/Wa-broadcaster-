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


test("getUpdates retries transient gateway failures without replaying actions", async () => {
  let calls = 0;
  const waits = [];
  const api = createTelegramApi({
    token: "test-token",
    fetchImpl: async () => {
      calls++;
      if (calls === 1) return response(502, { ok: false, error_code: 502, description: "Bad Gateway" });
      return response(200, { ok: true, result: [{ update_id: 9 }] });
    },
    wait: async (ms) => { waits.push(ms); },
  });
  assert.deepEqual(await api("getUpdates"), [{ update_id: 9 }]);
  assert.equal(calls, 2);
  assert.deepEqual(waits, [750]);
});

test("getUpdates retries transient network failures", async () => {
  let calls = 0;
  const api = createTelegramApi({
    token: "test-token",
    fetchImpl: async () => {
      calls++;
      if (calls === 1) throw new TypeError("socket disconnected");
      return response(200, { ok: true, result: [] });
    },
    wait: async () => {},
  });
  assert.deepEqual(await api("getUpdates"), []);
  assert.equal(calls, 2);
});

test("cancelled polling requests stop immediately", async () => {
  let calls = 0;
  const controller = new AbortController();
  controller.abort(new Error("service stopping"));
  const api = createTelegramApi({
    token: "test-token",
    fetchImpl: async () => { calls++; throw new TypeError("aborted"); },
    wait: async () => {},
  });
  await assert.rejects(api("getUpdates", {}, { signal: controller.signal }), /service stopping/);
  assert.equal(calls, 1); // the mocked fetch receives the already-aborted signal
});
