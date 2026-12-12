import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "wa-link-vault-"));
process.env.WA_LINK_VAULT_DIR = tempRoot;
const vault = await import("../src/linkVault.js?test=" + Date.now());

test("vault validates and deduplicates invite links by invite code", async () => {
  const url = "https://chat.whatsapp.com/AbCdEfGhIjKlMnOpQr";
  const result = await vault.addVaultLinks("10001", [url, url, "https://example.com/not-a-group"]);
  assert.equal(result.added, 1);
  assert.equal(result.duplicates, 1);
  assert.equal(result.rejected.length, 1);
  const saved = await vault.listVaultLinks("10001");
  assert.equal(saved.length, 1);
  assert.equal(saved[0].status, "unverified");
  assert.equal(saved[0].url, url);
});

test("vault data is isolated by Telegram user ID", async () => {
  await vault.addVaultLinks("10002", ["https://chat.whatsapp.com/ZyXwVuTsRqPoNmLkJi"]);
  assert.equal((await vault.listVaultLinks("10001")).length, 1);
  assert.equal((await vault.listVaultLinks("10002")).length, 1);
});

test("vault rejects malformed invite URLs", async () => {
  const result = await vault.addVaultLinks("10003", ["chat.whatsapp.com/no-protocol", "https://chat.whatsapp.com/short"]);
  assert.equal(result.added, 0);
  assert.equal(result.rejected.length, 2);
});

test.after(async () => {
  await fs.rm(tempRoot, { recursive: true, force: true });
});
