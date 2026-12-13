import { setTimeout as sleep } from "node:timers/promises";

const API = "https://api.telegram.org";

export function createTelegramApi({ token, fetchImpl = fetch, wait = sleep, maxRateLimitRetries = 2 }) {
  if (!String(token || "").trim()) throw new TypeError("Telegram bot token is required.");

  return async function telegramApi(method, payload = {}, options = {}) {
    let attempt = 0;
    while (true) {
      let response;
      try {
        response = await fetchImpl(`${API}/bot${token}/${method}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
          signal: options.signal || AbortSignal.timeout(35000),
        });
      } catch {
        const error = new Error("Telegram API request failed because of a network or timeout error.");
        error.code = "TELEGRAM_NETWORK_ERROR";
        error.method = method;
        throw error;
      }
      const data = await response.json().catch(() => ({}));
      if (response.ok && data.ok) return data.result;

      const status = Number(data.error_code || response.status || 0);
      const retryAfter = Number(data.parameters?.retry_after);
      const canRetry = status === 429 &&
        method !== "answerCallbackQuery" &&
        Number.isFinite(retryAfter) && retryAfter >= 0 &&
        attempt < maxRateLimitRetries &&
        !options.noRateLimitRetry;

      if (canRetry) {
        attempt++;
        // Telegram's retry_after is authoritative. Never retry early and risk
        // extending the flood-control window.
        await wait(Math.ceil(retryAfter * 1000), undefined, { signal: options.signal });
        continue;
      }

      const error = new Error(data.description || `Telegram API ${response.status}`);
      error.code = status || "TELEGRAM_API_ERROR";
      if (Number.isFinite(retryAfter)) error.retryAfter = retryAfter;
      error.method = method;
      throw error;
    }
  };
}
