import test from "node:test";
import assert from "node:assert/strict";
import { isDurableStateConfigured, readDurableState, writeDurableState } from "../src/durableStateStore.js";

test("D1 state store reports missing configuration without credentials", () => {
  const previous = {
    account: process.env.CF_ACCOUNT_ID,
    database: process.env.CF_D1_DATABASE_ID,
    token: process.env.CF_API_TOKEN,
  };
  delete process.env.CF_ACCOUNT_ID;
  delete process.env.CF_D1_DATABASE_ID;
  delete process.env.CF_API_TOKEN;
  assert.equal(isDurableStateConfigured(), false);
  Object.assign(process.env, {
    ...(previous.account ? { CF_ACCOUNT_ID: previous.account } : {}),
    ...(previous.database ? { CF_D1_DATABASE_ID: previous.database } : {}),
    ...(previous.token ? { CF_API_TOKEN: previous.token } : {}),
  });
});

test("D1 state store writes and reads JSON using parameterized requests", async () => {
  const previous = {
    account: process.env.CF_ACCOUNT_ID,
    database: process.env.CF_D1_DATABASE_ID,
    token: process.env.CF_API_TOKEN,
    fetch: globalThis.fetch,
  };
  process.env.CF_ACCOUNT_ID = "account";
  process.env.CF_D1_DATABASE_ID = "database";
  process.env.CF_API_TOKEN = "test-token";
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) });
    const result = calls.length <= 2
      ? [{ success: true, results: [], meta: { changes: 1 } }]
      : [{ success: true, results: [{ state_json: JSON.stringify({ ready: true }) }] }];
    return { ok: true, status: 200, json: async () => ({ success: true, result }) };
  };
  try {
    assert.equal(isDurableStateConfigured(), true);
    await writeDurableState("queue", { ready: true });
    const value = await readDurableState("queue", null);
    assert.deepEqual(value, { ready: true });
    const schemaCall = calls.find((call) => call.body.sql.includes("CREATE TABLE IF NOT EXISTS bot_state"));
    const writeCall = calls.find((call) => call.body.sql.startsWith("INSERT INTO bot_state"));
    const readCall = calls.find((call) => call.body.sql.startsWith("SELECT state_json"));
    assert.ok(schemaCall, "D1 schema should be initialized before the first state operation");
    assert.deepEqual(writeCall.body.params.slice(0, 2), ["queue", JSON.stringify({ ready: true })]);
    assert.equal(readCall.body.sql.includes("?"), true);
    assert.equal(writeCall.options.headers.authorization, "Bearer test-token");
  } finally {
    globalThis.fetch = previous.fetch;
    for (const [key, value] of [["CF_ACCOUNT_ID", previous.account], ["CF_D1_DATABASE_ID", previous.database], ["CF_API_TOKEN", previous.token]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
