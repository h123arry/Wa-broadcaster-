const ACCOUNT_ID = () => String(process.env.CF_ACCOUNT_ID || "").trim();
const DATABASE_ID = () => String(process.env.CF_D1_DATABASE_ID || "").trim();
const API_TOKEN = () => String(process.env.CF_API_TOKEN || "").trim();

let schemaPromise = null;

export function isDurableStateConfigured() {
  return Boolean(ACCOUNT_ID() && DATABASE_ID() && API_TOKEN());
}

async function sendQuery(sql, params = []) {
  if (!isDurableStateConfigured()) {
    const missing = [
      !ACCOUNT_ID() ? "CF_ACCOUNT_ID" : "",
      !DATABASE_ID() ? "CF_D1_DATABASE_ID" : "",
      !API_TOKEN() ? "CF_API_TOKEN" : "",
    ].filter(Boolean);
    throw new Error("Durable state is not configured. Missing: " + missing.join(", ") + ".");
  }
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID()}/d1/database/${DATABASE_ID()}/query`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${API_TOKEN()}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ sql, params: params.map((value) => String(value)) }),
      signal: AbortSignal.timeout(15000),
    }
  );
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload?.success === false || payload?.errors?.length) {
    const detail = (payload?.errors || []).map((item) => item.message).filter(Boolean).join("; ");
    throw new Error(`Cloudflare D1 request failed (${response.status}): ${detail || response.statusText}`);
  }
  return payload?.result?.[0] || null;
}

async function ensureSchema() {
  if (!schemaPromise) {
    schemaPromise = sendQuery(
      "CREATE TABLE IF NOT EXISTS bot_state (" +
      "state_key TEXT PRIMARY KEY, " +
      "state_json TEXT NOT NULL, " +
      "updated_at TEXT NOT NULL)"
    ).catch((error) => {
      schemaPromise = null;
      throw new Error("Could not initialize the Cloudflare D1 bot_state table: " + String(error?.message || error));
    });
  }
  return schemaPromise;
}

async function query(sql, params = []) {
  await ensureSchema();
  return sendQuery(sql, params);
}

export async function readDurableState(key, fallback = null) {
  const result = await query(
    "SELECT state_json FROM bot_state WHERE state_key = ? LIMIT 1",
    [key]
  );
  const row = result?.results?.[0];
  if (!row?.state_json) return fallback;
  try { return JSON.parse(row.state_json); }
  catch { throw new Error("Stored durable state is invalid JSON for key: " + key); }
}

export async function writeDurableState(key, value) {
  const json = JSON.stringify(value);
  if (typeof json !== "string") throw new TypeError("Durable state must be JSON serializable.");
  await query(
    "INSERT INTO bot_state (state_key, state_json, updated_at) VALUES (?, ?, ?) " +
    "ON CONFLICT(state_key) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at",
    [key, json, new Date().toISOString()]
  );
  return true;
}

export async function deleteDurableState(key) {
  await query("DELETE FROM bot_state WHERE state_key = ?", [key]);
  return true;
}
