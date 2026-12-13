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
    assert.match(calls[0].body.sql, /CREATE TABLE IF NOT EXISTS bot_state/);
    assert.deepEqual(calls[1].body.params.slice(0, 2), ["queue", JSON.stringify({ ready: true })]);
    assert.equal(calls[2].body.sql.includes("?"), true);
    assert.equal(calls[0].options.headers.authorization, "Bearer test-token");
  } finally {
    globalThis.fetch = previous.fetch;
    for (const [key, value] of [["CF_ACCOUNT_ID", previous.account], ["CF_D1_DATABASE_ID", previous.database], ["CF_API_TOKEN", previous.token]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
