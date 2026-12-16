import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(scryptCallback);
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PASSWORD_BYTES = 64;
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

const env = () => ({
  accountId: String(process.env.CF_ACCOUNT_ID || "").trim(),
  databaseId: String(process.env.CF_D1_DATABASE_ID || "").trim(),
  token: String(process.env.CF_API_TOKEN || "").trim(),
});

export function normalizeEmail(value) {
  const email = String(value || "").trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error("Enter a valid email address.");
  }
  return email;
}

export function normalizeUsername(value) {
  const username = String(value || "").trim().toLowerCase();
  if (!/^[a-z0-9_]{3,24}$/.test(username)) {
    throw new Error("Username must be 3–24 characters using letters, numbers or underscores.");
  }
  return username;
}

export function normalizeDisplayName(value) {
  const name = String(value || "").trim().replace(/\s+/g, " ");
  if (!name || name.length > 40) throw new Error("Display name must contain 1–40 characters.");
  return name;
}

export function validatePassword(value) {
  const password = String(value || "");
  if (password.length < 10 || password.length > 128) {
    throw new Error("Password must be 10–128 characters.");
  }
  return password;
}

export function hashSessionToken(token) {
  return createHash("sha256").update(String(token)).digest("hex");
}

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const derived = await scrypt(validatePassword(password), salt, PASSWORD_BYTES, SCRYPT_OPTIONS);
  return `scrypt$${salt.toString("hex")}$${Buffer.from(derived).toString("hex")}`;
}

export async function verifyPassword(password, stored) {
  if (String(password || "").length > 128) return false;
  const [scheme, saltHex, hashHex] = String(stored || "").split("$");
  if (scheme !== "scrypt" || !/^[a-f0-9]{32}$/i.test(saltHex || "") || !/^[a-f0-9]{128}$/i.test(hashHex || "")) return false;
  const candidate = await scrypt(String(password || ""), Buffer.from(saltHex, "hex"), PASSWORD_BYTES, SCRYPT_OPTIONS);
  const expected = Buffer.from(hashHex, "hex");
  return timingSafeEqual(Buffer.from(candidate), expected);
}

async function query(sql, params = []) {
  const config = env();
  if (!config.accountId || !config.databaseId || !config.token) {
    throw new Error("Cloudflare account authentication is not configured. Set CF_ACCOUNT_ID, CF_D1_DATABASE_ID and CF_API_TOKEN.");
  }
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${config.accountId}/d1/database/${config.databaseId}/query`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
      body: JSON.stringify({ sql, params }),
      signal: AbortSignal.timeout(15000),
    }
  );
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload?.success === false || payload?.errors?.length) {
    const detail = (payload?.errors || []).map((item) => item.message).filter(Boolean).join("; ");
    throw new Error(`Cloudflare D1 account query failed (${response.status}): ${detail || response.statusText}`);
  }
  return payload?.result?.[0] || null;
}

let schemaPromise;
export async function ensureAccountSchema() {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      await query("CREATE TABLE IF NOT EXISTS app_users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE, username TEXT NOT NULL UNIQUE COLLATE NOCASE, display_name TEXT NOT NULL, password_hash TEXT NOT NULL, avatar_url TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)");
      await query("CREATE TABLE IF NOT EXISTS app_sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL, created_at TEXT NOT NULL)");
      await query("CREATE INDEX IF NOT EXISTS app_sessions_user_id_idx ON app_sessions(user_id)");
      await query("CREATE INDEX IF NOT EXISTS app_sessions_expires_at_idx ON app_sessions(expires_at)");
      await query("CREATE TABLE IF NOT EXISTS app_email_verified (user_id TEXT PRIMARY KEY REFERENCES app_users(id) ON DELETE CASCADE, verified_at TEXT NOT NULL)");
      await query("CREATE TABLE IF NOT EXISTS app_email_verification_tokens (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL, created_at TEXT NOT NULL, used_at TEXT)");
      await query("CREATE INDEX IF NOT EXISTS app_email_verification_user_idx ON app_email_verification_tokens(user_id)");
      await query("CREATE TABLE IF NOT EXISTS app_password_reset_tokens (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL, created_at TEXT NOT NULL, used_at TEXT)");
      await query("CREATE INDEX IF NOT EXISTS app_password_reset_user_idx ON app_password_reset_tokens(user_id)");
      await query("CREATE TABLE IF NOT EXISTS app_workspace_sessions (session_id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE, label TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(user_id,label))");
      await query("CREATE INDEX IF NOT EXISTS app_workspace_sessions_user_id_idx ON app_workspace_sessions(user_id)");
      await query("CREATE TABLE IF NOT EXISTS app_payments (reference TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE, amount_kobo INTEGER NOT NULL, currency TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, paid_at TEXT, expires_at INTEGER, applied_at TEXT)");
      await query("CREATE INDEX IF NOT EXISTS app_payments_user_id_idx ON app_payments(user_id)");
      await query("CREATE TABLE IF NOT EXISTS app_entitlements (user_id TEXT PRIMARY KEY REFERENCES app_users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL, updated_at TEXT NOT NULL)");
      await query("CREATE TABLE IF NOT EXISTS app_telegram_payments (reference TEXT PRIMARY KEY, telegram_id TEXT NOT NULL, email TEXT NOT NULL, amount_kobo INTEGER NOT NULL, currency TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, paid_at TEXT, expires_at INTEGER, applied_at TEXT)");
      await query("CREATE INDEX IF NOT EXISTS app_telegram_payments_user_idx ON app_telegram_payments(telegram_id)");
      await query("CREATE TABLE IF NOT EXISTS app_telegram_entitlements (telegram_id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, updated_at TEXT NOT NULL)");
      await query("CREATE TABLE IF NOT EXISTS app_telegram_links (telegram_id TEXT PRIMARY KEY, user_id TEXT NOT NULL UNIQUE REFERENCES app_users(id) ON DELETE CASCADE, linked_at TEXT NOT NULL)");
      await query("CREATE TABLE IF NOT EXISTS app_telegram_link_codes (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL, created_at TEXT NOT NULL, used_at TEXT)");
      await query("CREATE INDEX IF NOT EXISTS app_telegram_link_codes_user_idx ON app_telegram_link_codes(user_id)");
    })().catch((error) => { schemaPromise = null; throw error; });
  }
  return schemaPromise;
}

function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    username: row.username,
    displayName: row.display_name,
    avatarUrl: row.avatar_url || null,
    createdAt: row.created_at,
  };
}

export async function createAccount({ email, username, displayName, password }) {
  await ensureAccountSchema();
  const normalizedEmail = normalizeEmail(email);
  const normalizedUsername = normalizeUsername(username);
  const name = normalizeDisplayName(displayName || username);
  const passwordHash = await hashPassword(password);
  const id = randomBytes(16).toString("hex");
  const now = new Date().toISOString();
  try {
    await query(
      "INSERT INTO app_users (id,email,username,display_name,password_hash,created_at,updated_at) VALUES (?,?,?,?,?,?,?)",
      [id, normalizedEmail, normalizedUsername, name, passwordHash, now, now]
    );
  } catch (error) {
    const message = String(error?.message || "");
    if (/unique|constraint/i.test(message)) throw new Error("That email or username is already registered.");
    throw error;
  }
  return publicUser({ id, email: normalizedEmail, username: normalizedUsername, display_name: name, created_at: now });
}

export async function authenticateAccount({ email, password }) {
  await ensureAccountSchema();
  const normalizedEmail = normalizeEmail(email);
  const result = await query("SELECT * FROM app_users WHERE email = ? COLLATE NOCASE LIMIT 1", [normalizedEmail]);
  const user = result?.results?.[0];
  // A fixed dummy hash is intentionally not used here: unknown accounts return the same
  // public error, while the password hash itself is never exposed to callers.
  if (!user || !(await verifyPassword(password, user.password_hash))) {
    throw new Error("Email or password is incorrect.");
  }
  const verified = await query("SELECT 1 AS verified FROM app_email_verified WHERE user_id=? LIMIT 1", [user.id]);
  if (!verified?.results?.[0]?.verified) throw new Error("Verify your email address before signing in. Use the resend verification option if needed.");
  return publicUser(user);
}

export async function createAccountSession(userId) {
  await ensureAccountSchema();
  const token = randomBytes(32).toString("base64url");
  const now = new Date().toISOString();
  const expiresAt = Date.now() + SESSION_TTL_MS;
  await query("INSERT INTO app_sessions (token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)", [
    hashSessionToken(token), String(userId), expiresAt, now,
  ]);
  return { token, expiresAt };
}

export async function resolveAccountSession(token) {
  if (!token || String(token).length > 200) return null;
  await ensureAccountSchema();
  const result = await query(
    "SELECT u.id,u.email,u.username,u.display_name,u.avatar_url,u.created_at FROM app_sessions s JOIN app_users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>? LIMIT 1",
    [hashSessionToken(token), Date.now()]
  );
  return publicUser(result?.results?.[0] || null);
}

export async function revokeAccountSession(token) {
  if (!token) return false;
  await ensureAccountSchema();
  await query("DELETE FROM app_sessions WHERE token_hash=?", [hashSessionToken(token)]);
  return true;
}

export async function updateAccountProfile(userId, { username, displayName }) {
  await ensureAccountSchema();
  const normalizedUsername = normalizeUsername(username);
  const name = normalizeDisplayName(displayName);
  const now = new Date().toISOString();
  try {
    await query("UPDATE app_users SET username=?,display_name=?,updated_at=? WHERE id=?", [
      normalizedUsername, name, now, String(userId),
    ]);
  } catch (error) {
    if (/unique|constraint/i.test(String(error?.message || ""))) throw new Error("That username is already in use.");
    throw error;
  }
  const result = await query(
    "SELECT id,email,username,display_name,avatar_url,created_at FROM app_users WHERE id=? LIMIT 1",
    [String(userId)]
  );
  const user = publicUser(result?.results?.[0]);
  if (!user) throw new Error("Account not found.");
  return user;
}

export const ACCOUNT_SESSION_COOKIE = "void_account";
export const ACCOUNT_SESSION_TTL_SECONDS = SESSION_TTL_MS / 1000;


export async function getOrCreateDefaultWorkspaceSession(userId) {
  await ensureAccountSchema();
  const owner = String(userId || "");
  if (!/^[a-f0-9]{32}$/i.test(owner)) throw new Error("Invalid account.");
  let result = await query("SELECT session_id,label,created_at FROM app_workspace_sessions WHERE user_id=? ORDER BY created_at ASC LIMIT 1", [owner]);
  let row = result?.results?.[0];
  if (!row) {
    const sessionId = "w_" + owner.slice(0, 8) + "_" + randomBytes(4).toString("hex");
    const now = new Date().toISOString();
    await query("INSERT INTO app_workspace_sessions (session_id,user_id,label,created_at) VALUES (?,?,?,?)", [sessionId, owner, "My WhatsApp", now]);
    row = { session_id: sessionId, label: "My WhatsApp", created_at: now };
  }
  return { id: row.session_id, label: row.label, createdAt: row.created_at };
}

export async function createWorkspaceSession(userId, label) {
  await ensureAccountSchema();
  const owner = String(userId || "");
  if (!/^[a-f0-9]{32}$/i.test(owner)) throw new Error("Invalid account.");
  const cleanLabel = String(label || "").trim().replace(/\s+/g, " ");
  if (!cleanLabel || cleanLabel.length > 24) throw new Error("Session name must contain 1–24 characters.");
  const configuredLimit = Number(process.env.VOID_SPAM_MAX_SESSIONS || 3);
  const sessionLimit = Number.isSafeInteger(configuredLimit) ? Math.min(10, Math.max(1, configuredLimit)) : 3;
  const count = await query("SELECT COUNT(*) AS total FROM app_workspace_sessions WHERE user_id=?", [owner]);
  if (Number(count?.results?.[0]?.total || 0) >= sessionLimit) throw new Error("Your plan allows up to " + sessionLimit + " WhatsApp sessions.");
  const sessionId = "w_" + owner.slice(0, 8) + "_" + randomBytes(5).toString("hex");
  const now = new Date().toISOString();
  try {
    await query("INSERT INTO app_workspace_sessions (session_id,user_id,label,created_at) VALUES (?,?,?,?)", [sessionId, owner, cleanLabel, now]);
  } catch (error) {
    if (/unique|constraint/i.test(String(error?.message || ""))) throw new Error("You already have a session with that name.");
    throw error;
  }
  return { id: sessionId, label: cleanLabel, createdAt: now, status: "not_paired", connected: false };
}

export async function listWorkspaceSessions(userId) {
  await ensureAccountSchema();
  const result = await query("SELECT session_id,label,created_at FROM app_workspace_sessions WHERE user_id=? ORDER BY created_at ASC", [String(userId)]);
  return (result?.results || []).map((row) => ({ id: row.session_id, label: row.label, createdAt: row.created_at }));
}

export async function ownsWorkspaceSession(userId, sessionId) {
  if (!userId || !sessionId) return false;
  await ensureAccountSchema();
  const result = await query("SELECT 1 AS owned FROM app_workspace_sessions WHERE user_id=? AND session_id=? LIMIT 1", [String(userId), String(sessionId)]);
  return Boolean(result?.results?.[0]?.owned);
}


export async function updateAccountAvatar(userId, avatarUrl) {
  await ensureAccountSchema();
  const url = String(avatarUrl || "").trim();
  if (!url || url.length > 1000 || !/^https:\/\//i.test(url)) throw new Error("A valid profile image URL is required.");
  await query("UPDATE app_users SET avatar_url=?,updated_at=? WHERE id=?", [url, new Date().toISOString(), String(userId)]);
  const result = await query("SELECT id,email,username,display_name,avatar_url,created_at FROM app_users WHERE id=? LIMIT 1", [String(userId)]);
  const user = publicUser(result?.results?.[0]);
  if (!user) throw new Error("Account not found.");
  return user;
}

export async function updateAccountPassword(userId, currentPassword, newPassword) {
  await ensureAccountSchema();
  const result = await query("SELECT password_hash FROM app_users WHERE id=? LIMIT 1", [String(userId)]);
  const row = result?.results?.[0];
  if (!row || !(await verifyPassword(currentPassword, row.password_hash))) throw new Error("Current password is incorrect.");
  const passwordHash = await hashPassword(newPassword);
  await query("UPDATE app_users SET password_hash=?,updated_at=? WHERE id=?", [passwordHash, new Date().toISOString(), String(userId)]);
  await query("DELETE FROM app_sessions WHERE user_id=?", [String(userId)]);
  return true;
}

export async function getAccountBillingStatus(userId) {
  await ensureAccountSchema();
  const result = await query("SELECT expires_at FROM app_entitlements WHERE user_id=? LIMIT 1", [String(userId)]);
  const expiresAt = Number(result?.results?.[0]?.expires_at || 0);
  return { active: expiresAt > Date.now(), expiresAt: expiresAt || null };
}

export async function saveAccountPayment({ reference, userId, amountKobo, currency = "NGN" }) {
  await ensureAccountSchema();
  const ref = String(reference || "").trim();
  const amount = Number(amountKobo);
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(ref) || !Number.isSafeInteger(amount) || amount < 100) {
    throw new Error("Invalid payment reference or amount.");
  }
  const now = new Date().toISOString();
  await query(
    "INSERT INTO app_payments (reference,user_id,amount_kobo,currency,status,created_at) VALUES (?,?,?,?,?,?)",
    [ref, String(userId), amount, String(currency), "pending", now]
  );
  return true;
}

export async function getAccountPayment(reference) {
  await ensureAccountSchema();
  const result = await query("SELECT reference,user_id,amount_kobo,currency,status,expires_at,applied_at FROM app_payments WHERE reference=? LIMIT 1", [String(reference)]);
  return result?.results?.[0] || null;
}

export async function recordAccountPaymentSuccess({ reference, userId, amountKobo, paidAt, durationMs = 30 * 24 * 60 * 60 * 1000 }) {
  await ensureAccountSchema();
  let payment = await getAccountPayment(reference);
  if (!payment || payment.user_id !== String(userId)) throw new Error("Payment reference does not belong to this account.");
  if (Number(payment.amount_kobo) !== Number(amountKobo) || payment.currency !== "NGN") throw new Error("Payment amount or currency does not match the selected plan.");
  if (payment.status !== "success") {
    const now = Date.now();
    const current = await getAccountBillingStatus(userId);
    const expiresAt = Math.max(now, Number(current.expiresAt || 0)) + durationMs;
    const paid = new Date(Number(paidAt) || now).toISOString();
    await query("UPDATE app_payments SET status='success',paid_at=?,expires_at=? WHERE reference=? AND user_id=? AND status='pending' AND amount_kobo=? AND currency='NGN'", [
      paid, expiresAt, String(reference), String(userId), Number(amountKobo),
    ]);
    payment = await getAccountPayment(reference);
  }
  if (!payment || payment.status !== "success" || !Number(payment.expires_at)) throw new Error("The verified payment could not be applied to this account.");
  if (!payment.applied_at) {
    const appliedAt = new Date().toISOString();
    await query(
      "INSERT INTO app_entitlements (user_id,expires_at,updated_at) SELECT user_id,expires_at,? FROM app_payments WHERE reference=? AND user_id=? AND status='success' AND applied_at IS NULL ON CONFLICT(user_id) DO UPDATE SET expires_at=MAX(app_entitlements.expires_at,excluded.expires_at),updated_at=excluded.updated_at",
      [appliedAt, String(reference), String(userId)]
    );
    await query("UPDATE app_payments SET applied_at=? WHERE reference=? AND user_id=? AND status='success' AND applied_at IS NULL", [appliedAt, String(reference), String(userId)]);
  }
  return { ...(await getAccountBillingStatus(userId)), alreadyApplied: Boolean(payment.applied_at) };
}

export async function getTelegramBillingStatus(telegramId) {
  await ensureAccountSchema();
  const id = String(telegramId);
  const [telegramResult, linkResult] = await Promise.all([
    query("SELECT expires_at FROM app_telegram_entitlements WHERE telegram_id=? LIMIT 1", [id]),
    query("SELECT u.id FROM app_telegram_links l JOIN app_users u ON u.id=l.user_id WHERE l.telegram_id=? LIMIT 1", [id]),
  ]);
  const telegramExpiry = Number(telegramResult?.results?.[0]?.expires_at || 0);
  let accountExpiry = 0;
  if (linkResult?.results?.[0]?.id) {
    const status = await getAccountBillingStatus(linkResult.results[0].id);
    accountExpiry = Number(status.expiresAt || 0);
  }
  const expiresAt = Math.max(telegramExpiry, accountExpiry);
  return { active: expiresAt > Date.now(), expiresAt: expiresAt || null, linked: Boolean(linkResult?.results?.[0]?.id), source: accountExpiry >= telegramExpiry && accountExpiry ? "web_account" : "telegram" };
}

export async function saveTelegramPayment({ reference, telegramId, email, amountKobo, currency = "NGN" }) {
  await ensureAccountSchema();
  const id = String(telegramId || "");
  const address = normalizeEmail(email);
  const amount = Number(amountKobo);
  const ref = String(reference || "").trim();
  if (!/^\d{5,20}$/.test(id) || !/^[A-Za-z0-9_-]{8,100}$/.test(ref) || !Number.isSafeInteger(amount) || amount < 100) {
    throw new Error("Invalid Telegram payment details.");
  }
  await query(
    "INSERT INTO app_telegram_payments (reference,telegram_id,email,amount_kobo,currency,status,created_at) VALUES (?,?,?,?,?,?,?)",
    [ref, id, address, amount, String(currency), "pending", new Date().toISOString()]
  );
  return true;
}

export async function getTelegramPayment(reference) {
  await ensureAccountSchema();
  const result = await query("SELECT reference,telegram_id,email,amount_kobo,currency,status,expires_at,applied_at FROM app_telegram_payments WHERE reference=? LIMIT 1", [String(reference)]);
  return result?.results?.[0] || null;
}

export async function recordTelegramPaymentSuccess({ reference, telegramId, amountKobo, paidAt, durationMs = 30 * 24 * 60 * 60 * 1000 }) {
  await ensureAccountSchema();
  let payment = await getTelegramPayment(reference);
  if (!payment || payment.telegram_id !== String(telegramId)) throw new Error("Telegram payment reference does not match the account.");
  if (Number(payment.amount_kobo) !== Number(amountKobo) || payment.currency !== "NGN") throw new Error("Telegram payment amount or currency does not match the plan.");
  if (payment.status !== "success") {
    const now = Date.now();
    const current = await getTelegramBillingStatus(telegramId);
    const expiresAt = Math.max(now, Number(current.expiresAt || 0)) + durationMs;
    const paid = new Date(Number(paidAt) || now).toISOString();
    await query("UPDATE app_telegram_payments SET status='success',paid_at=?,expires_at=? WHERE reference=? AND telegram_id=? AND status='pending' AND amount_kobo=? AND currency='NGN'", [
      paid, expiresAt, String(reference), String(telegramId), Number(amountKobo),
    ]);
    payment = await getTelegramPayment(reference);
  }
  if (!payment || payment.status !== "success" || !Number(payment.expires_at)) throw new Error("The verified Telegram payment could not be applied.");
  if (!payment.applied_at) {
    const appliedAt = new Date().toISOString();
    await query(
      "INSERT INTO app_telegram_entitlements (telegram_id,expires_at,updated_at) SELECT telegram_id,expires_at,? FROM app_telegram_payments WHERE reference=? AND telegram_id=? AND status='success' AND applied_at IS NULL ON CONFLICT(telegram_id) DO UPDATE SET expires_at=MAX(app_telegram_entitlements.expires_at,excluded.expires_at),updated_at=excluded.updated_at",
      [appliedAt, String(reference), String(telegramId)]
    );
    await query("UPDATE app_telegram_payments SET applied_at=? WHERE reference=? AND telegram_id=? AND status='success' AND applied_at IS NULL", [appliedAt, String(reference), String(telegramId)]);
  }
  const link = await query("SELECT user_id FROM app_telegram_links WHERE telegram_id=? LIMIT 1", [String(telegramId)]);
  if (link?.results?.[0]?.user_id) {
    const current = await getTelegramBillingStatus(telegramId);
    if (current.expiresAt) {
      await query("INSERT INTO app_entitlements (user_id,expires_at,updated_at) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET expires_at=MAX(app_entitlements.expires_at,excluded.expires_at),updated_at=excluded.updated_at", [
        link.results[0].user_id, current.expiresAt, new Date().toISOString(),
      ]);
    }
  }
  return { ...(await getTelegramBillingStatus(telegramId)), alreadyApplied: Boolean(payment.applied_at) };
}

export async function createEmailVerificationToken(userId) {
  await ensureAccountSchema();
  const token = randomBytes(32).toString("base64url");
  const now = new Date().toISOString();
  await query("DELETE FROM app_email_verification_tokens WHERE user_id=?", [String(userId)]);
  await query("INSERT INTO app_email_verification_tokens (token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)", [
    hashSessionToken(token), String(userId), Date.now() + 24 * 60 * 60 * 1000, now,
  ]);
  return token;
}

export async function verifyAccountEmail(token) {
  await ensureAccountSchema();
  const raw = String(token || "");
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(raw)) throw new Error("This verification link is invalid or expired.");
  const now = new Date().toISOString();
  // Claim the token in one conditional write. Concurrent requests cannot both
  // observe it as unused and verify the same link.
  const claimed = await query(
    "UPDATE app_email_verification_tokens SET used_at=? WHERE token_hash=? AND expires_at>? AND used_at IS NULL RETURNING user_id",
    [now, hashSessionToken(raw), Date.now()]
  );
  const row = claimed?.results?.[0];
  if (!row) throw new Error("This verification link is invalid or expired. Request a new one.");
  await query("INSERT INTO app_email_verified (user_id,verified_at) VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET verified_at=excluded.verified_at", [row.user_id, now]);
  await query("UPDATE app_email_verification_tokens SET used_at=? WHERE token_hash=? AND used_at IS NULL", [now, hashSessionToken(raw)]);
  const userResult = await query("SELECT id,email,username,display_name,avatar_url,created_at FROM app_users WHERE id=? LIMIT 1", [row.user_id]);
  const user = publicUser(userResult?.results?.[0]);
  if (!user) throw new Error("Account not found.");
  return user;
}

export async function findAccountByEmail(email) {
  await ensureAccountSchema();
  const normalizedEmail = normalizeEmail(email);
  const result = await query("SELECT id,email FROM app_users WHERE email=? COLLATE NOCASE LIMIT 1", [normalizedEmail]);
  return result?.results?.[0] || null;
}

export async function createPasswordResetToken(email) {
  await ensureAccountSchema();
  const normalizedEmail = normalizeEmail(email);
  const result = await query("SELECT id FROM app_users WHERE email=? COLLATE NOCASE LIMIT 1", [normalizedEmail]);
  const user = result?.results?.[0];
  if (!user) return null;
  const token = randomBytes(32).toString("base64url");
  const now = new Date().toISOString();
  await query("DELETE FROM app_password_reset_tokens WHERE user_id=?", [user.id]);
  await query("INSERT INTO app_password_reset_tokens (token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)", [
    hashSessionToken(token), user.id, Date.now() + 30 * 60 * 1000, now,
  ]);
  return token;
}

export async function resetAccountPassword(token, newPassword) {
  await ensureAccountSchema();
  const raw = String(token || "");
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(raw)) throw new Error("This password reset link is invalid or expired.");
  const now = new Date().toISOString();
  // Atomically consume the reset token before changing credentials. Only one
  // concurrent request can claim a still-valid, unused token.
  const claimed = await query(
    "UPDATE app_password_reset_tokens SET used_at=? WHERE token_hash=? AND expires_at>? AND used_at IS NULL RETURNING user_id",
    [now, hashSessionToken(raw), Date.now()]
  );
  const row = claimed?.results?.[0];
  if (!row) throw new Error("This password reset link is invalid or expired. Request a new one.");
  const passwordHash = await hashPassword(newPassword);
  await query("UPDATE app_users SET password_hash=?,updated_at=? WHERE id=?", [passwordHash, now, row.user_id]);
  await query("DELETE FROM app_sessions WHERE user_id=?", [row.user_id]);
  return true;
}

export async function createTelegramLinkCode(userId) {
  await ensureAccountSchema();
  const owner = String(userId || "");
  if (!/^[a-f0-9]{32}$/i.test(owner)) throw new Error("Invalid account.");
  const existing = await query("SELECT telegram_id FROM app_telegram_links WHERE user_id=? LIMIT 1", [owner]);
  if (existing?.results?.[0]?.telegram_id) throw new Error("A Telegram account is already linked. Unlink it before connecting another.");
  const code = randomBytes(6).toString("hex").toUpperCase();
  const now = new Date().toISOString();
  await query("DELETE FROM app_telegram_link_codes WHERE user_id=?", [owner]);
  await query("INSERT INTO app_telegram_link_codes (token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)", [
    hashSessionToken(code), owner, Date.now() + 10 * 60 * 1000, now,
  ]);
  return { code, expiresAt: Date.now() + 10 * 60 * 1000 };
}

export async function linkTelegramAccount(code, telegramId) {
  await ensureAccountSchema();
  const id = String(telegramId || "");
  const rawCode = String(code || "").trim().toUpperCase();
  if (!/^\d{5,20}$/.test(id) || !/^[A-F0-9]{12}$/.test(rawCode)) throw new Error("Use a valid one-time link code.");
  const result = await query("SELECT user_id FROM app_telegram_link_codes WHERE token_hash=? AND expires_at>? AND used_at IS NULL LIMIT 1", [
    hashSessionToken(rawCode), Date.now(),
  ]);
  const row = result?.results?.[0];
  if (!row) throw new Error("That link code is invalid or expired. Generate a new code in the web app.");
  const existingTelegram = await query("SELECT user_id FROM app_telegram_links WHERE telegram_id=? LIMIT 1", [id]);
  if (existingTelegram?.results?.[0]?.user_id && existingTelegram.results[0].user_id !== row.user_id) {
    throw new Error("This Telegram account is already linked to another VOID SPAM account.");
  }
  const existingAccount = await query("SELECT telegram_id FROM app_telegram_links WHERE user_id=? LIMIT 1", [row.user_id]);
  if (existingAccount?.results?.[0]?.telegram_id && existingAccount.results[0].telegram_id !== id) {
    throw new Error("This VOID SPAM account already has a different Telegram account linked.");
  }
  const now = new Date().toISOString();
  // Claim the one-time code after checking both sides of the proposed link.
  // The conditional write prevents two Telegram accounts from redeeming it concurrently.
  const claimed = await query(
    "UPDATE app_telegram_link_codes SET used_at=? WHERE token_hash=? AND expires_at>? AND used_at IS NULL RETURNING user_id",
    [now, hashSessionToken(rawCode), Date.now()]
  );
  if (claimed?.results?.[0]?.user_id !== row.user_id) {
    throw new Error("That link code is invalid or expired. Generate a new code in the web app.");
  }
  await query("INSERT INTO app_telegram_links (telegram_id,user_id,linked_at) VALUES (?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET user_id=excluded.user_id,linked_at=excluded.linked_at", [id, row.user_id, now]);
  const telegramEntitlement = await query("SELECT expires_at FROM app_telegram_entitlements WHERE telegram_id=? LIMIT 1", [id]);
  const telegramExpiry = Number(telegramEntitlement?.results?.[0]?.expires_at || 0);
  if (telegramExpiry > Date.now()) {
    await query("INSERT INTO app_entitlements (user_id,expires_at,updated_at) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET expires_at=MAX(app_entitlements.expires_at,excluded.expires_at),updated_at=excluded.updated_at", [row.user_id, telegramExpiry, now]);
  }
  return { linked: true, telegramId: id, linkedAt: now, userId: row.user_id };
}

export async function getLinkedTelegramAccount(userId) {
  await ensureAccountSchema();
  const result = await query("SELECT telegram_id,linked_at FROM app_telegram_links WHERE user_id=? LIMIT 1", [String(userId)]);
  const row = result?.results?.[0];
  return row ? { linked: true, telegramId: row.telegram_id, linkedAt: row.linked_at } : { linked: false, telegramId: null, linkedAt: null };
}

export async function unlinkTelegramAccountByUser(userId) {
  await ensureAccountSchema();
  const result = await query("SELECT telegram_id FROM app_telegram_links WHERE user_id=? LIMIT 1", [String(userId)]);
  const telegramId = result?.results?.[0]?.telegram_id;
  if (!telegramId) return { unlinked: false };
  await query("DELETE FROM app_telegram_links WHERE user_id=?", [String(userId)]);
  await query("DELETE FROM app_telegram_link_codes WHERE user_id=?", [String(userId)]);
  return { unlinked: true, telegramId };
}

export async function unlinkTelegramAccountByTelegram(telegramId) {
  await ensureAccountSchema();
  const id = String(telegramId);
  const result = await query("SELECT user_id FROM app_telegram_links WHERE telegram_id=? LIMIT 1", [id]);
  const userId = result?.results?.[0]?.user_id;
  if (!userId) return { unlinked: false };
  await query("DELETE FROM app_telegram_links WHERE telegram_id=?", [id]);
  await query("DELETE FROM app_telegram_link_codes WHERE user_id=?", [userId]);
  return { unlinked: true, userId };
}
