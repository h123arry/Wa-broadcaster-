import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeEmail, normalizeUsername, normalizeDisplayName, validatePassword,
  hashPassword, verifyPassword, hashSessionToken,
} from "../src/accountAuth.js";

test("email and username normalization is deterministic", () => {
  assert.equal(normalizeEmail("  PERSON@Example.COM "), "person@example.com");
  assert.equal(normalizeUsername(" My_User7 "), "my_user7");
  assert.throws(() => normalizeEmail("not-an-email"), /valid email/i);
  assert.throws(() => normalizeUsername("ab"), /Username must/i);
  assert.throws(() => normalizeUsername("bad name"), /Username must/i);
});

test("display names and passwords enforce bounds", () => {
  assert.equal(normalizeDisplayName("  My   Name "), "My Name");
  assert.throws(() => normalizeDisplayName(" "), /Display name/i);
  assert.throws(() => normalizeDisplayName("x".repeat(41)), /Display name/i);
  assert.throws(() => validatePassword("short"), /Password must/i);
});

test("password hashes verify without storing the plaintext", async () => {
  const password = "correct-horse-battery-7";
  const encoded = await hashPassword(password);
  assert.match(encoded, /^scrypt\$/);
  assert.notEqual(encoded, password);
  assert.equal(await verifyPassword(password, encoded), true);
  assert.equal(await verifyPassword("wrong-password-123", encoded), false);
  assert.equal(await verifyPassword(password, "invalid"), false);
});

test("session tokens are stored as one-way SHA-256 digests", () => {
  const token = "session-secret";
  assert.equal(hashSessionToken(token).length, 64);
  assert.notEqual(hashSessionToken(token), token);
  assert.equal(hashSessionToken(token), hashSessionToken(token));
});


test("email verification and password reset tokens are claimed atomically once", async () => {
  const previousEnv = {
    account: process.env.CF_ACCOUNT_ID,
    database: process.env.CF_D1_DATABASE_ID,
    token: process.env.CF_API_TOKEN,
  };
  const originalFetch = globalThis.fetch;
  const statements = [];
  process.env.CF_ACCOUNT_ID = "account";
  process.env.CF_D1_DATABASE_ID = "database";
  process.env.CF_API_TOKEN = "test-token";
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    statements.push(body.sql);
    let rows = [];
    if (body.sql.includes("UPDATE app_email_verification_tokens SET used_at")) {
      rows = [{ user_id: "user-1" }];
    } else if (body.sql.includes("UPDATE app_password_reset_tokens SET used_at")) {
      rows = [{ user_id: "user-1" }];
    } else if (body.sql.includes("SELECT id,email,username,display_name,avatar_url,created_at FROM app_users")) {
      rows = [{ id: "user-1", email: "person@example.com", username: "person", display_name: "Person", created_at: "2026-01-01T00:00:00.000Z" }];
    }
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => ({ success: true, result: [{ results: rows }] }),
    };
  };
  try {
    const { verifyAccountEmail, resetAccountPassword } = await import("../src/accountAuth.js");
    await verifyAccountEmail("v".repeat(43));
    await resetAccountPassword("r".repeat(43), "a-new-secure-password-123");
    const claims = statements.filter((sql) =>
      sql.includes("UPDATE app_email_verification_tokens SET used_at") ||
      sql.includes("UPDATE app_password_reset_tokens SET used_at")
    );
    assert.equal(claims.length, 2);
    for (const sql of claims) {
      assert.match(sql, /expires_at\s*>\s*\?/i);
      assert.match(sql, /used_at\s+IS\s+NULL/i);
      assert.match(sql, /RETURNING user_id/i);
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (previousEnv.account === undefined) delete process.env.CF_ACCOUNT_ID; else process.env.CF_ACCOUNT_ID = previousEnv.account;
    if (previousEnv.database === undefined) delete process.env.CF_D1_DATABASE_ID; else process.env.CF_D1_DATABASE_ID = previousEnv.database;
    if (previousEnv.token === undefined) delete process.env.CF_API_TOKEN; else process.env.CF_API_TOKEN = previousEnv.token;
  }
});


test("Telegram account link codes are consumed with a conditional one-time claim", async () => {
  const previousEnv = {
    account: process.env.CF_ACCOUNT_ID,
    database: process.env.CF_D1_DATABASE_ID,
    token: process.env.CF_API_TOKEN,
  };
  const originalFetch = globalThis.fetch;
  const statements = [];
  process.env.CF_ACCOUNT_ID = "account";
  process.env.CF_D1_DATABASE_ID = "database";
  process.env.CF_API_TOKEN = "test-token";
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    statements.push(body.sql);
    let rows = [];
    if (body.sql.includes("SELECT user_id FROM app_telegram_link_codes")) rows = [{ user_id: "user-1" }];
    if (body.sql.includes("UPDATE app_telegram_link_codes SET used_at")) rows = [{ user_id: "user-1" }];
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => ({ success: true, result: [{ results: rows }] }),
    };
  };
  try {
    const { linkTelegramAccount } = await import("../src/accountAuth.js");
    const result = await linkTelegramAccount("ABCDEF123456", "123456789");
    assert.equal(result.linked, true);
    const claims = statements.filter((sql) => sql.includes("UPDATE app_telegram_link_codes SET used_at"));
    assert.equal(claims.length, 1);
    assert.match(claims[0], /expires_at\s*>\s*\?/i);
    assert.match(claims[0], /used_at\s+IS\s+NULL/i);
    assert.match(claims[0], /RETURNING user_id/i);
  } finally {
    globalThis.fetch = originalFetch;
    if (previousEnv.account === undefined) delete process.env.CF_ACCOUNT_ID; else process.env.CF_ACCOUNT_ID = previousEnv.account;
    if (previousEnv.database === undefined) delete process.env.CF_D1_DATABASE_ID; else process.env.CF_D1_DATABASE_ID = previousEnv.database;
    if (previousEnv.token === undefined) delete process.env.CF_API_TOKEN; else process.env.CF_API_TOKEN = previousEnv.token;
  }
});
