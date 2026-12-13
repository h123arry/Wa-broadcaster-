import { setTimeout as sleep } from "node:timers/promises";

const API = "https://api.telegram.org";

export function createTelegramApi({
  token,
  fetchImpl = fetch,
  wait = sleep,
  maxRateLimitRetries = 2,
  maxPollingRetries = 3,
}) {
  if (!String(token || "").trim()) throw new TypeError("Telegram bot token is required.");

  return async function telegramApi(method, payload = {}, options = {}) {
    let rateLimitAttempt = 0;
    let pollingAttempt = 0;
    const isSafePollingCall = method === "getUpdates" || method === "getMe";

    while (true) {
      let response;
      try {
        response = await fetchImpl(`${API}/bot${token}/${method}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
          signal: options.signal || AbortSignal.timeout(35000),
        });
      } catch (cause) {
        // Shutdown/explicit cancellation must stop immediately, not be disguised
        // as a network outage and retried by the polling loop.
        if (options.signal?.aborted) {
          throw options.signal.reason instanceof Error
            ? options.signal.reason
            : cause;
        }
        if (isSafePollingCall && pollingAttempt < maxPollingRetries) {
          const delay = Math.min(8000, 750 * (2 ** pollingAttempt));
          pollingAttempt++;
          console.warn(`[TELEGRAM API] ${method} network failure; retry ${pollingAttempt}/${maxPollingRetries} in ${delay}ms.`);
          await wait(delay, undefined, { signal: options.signal });
          continue;
        }
        const error = new Error("Telegram API request failed because of a network or timeout error.", { cause });
        error.code = "TELEGRAM_NETWORK_ERROR";
        error.method = method;
        throw error;
      }

      const data = await response.json().catch(() => ({}));
      if (response.ok && data.ok) return data.result;

      const status = Number(data.error_code || response.status || 0);
      const retryAfter = Number(data.parameters?.retry_after);
      const canRetryRateLimit = status === 429 &&
        method !== "answerCallbackQuery" &&
        Number.isFinite(retryAfter) && retryAfter >= 0 &&
        rateLimitAttempt < maxRateLimitRetries &&
        !options.noRateLimitRetry;

      if (canRetryRateLimit) {
        rateLimitAttempt++;
        await wait(Math.ceil(retryAfter * 1000), undefined, { signal: options.signal });
        continue;
      }

      // Telegram occasionally returns transient gateway/server errors. Only
      // retry idempotent health/polling methods; never replay sends or actions.
      if (isSafePollingCall && status >= 500 && status <= 599 &&
          pollingAttempt < maxPollingRetries) {
        const delay = Math.min(8000, 750 * (2 ** pollingAttempt));
        pollingAttempt++;
        console.warn(`[TELEGRAM API] ${method} returned HTTP ${status}; retry ${pollingAttempt}/${maxPollingRetries} in ${delay}ms.`);
        await wait(delay, undefined, { signal: options.signal });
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
