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
