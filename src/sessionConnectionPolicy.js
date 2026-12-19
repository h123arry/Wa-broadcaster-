export function isCurrentWhatsAppSocket(entry, socket, generation) {
  return Boolean(entry && socket && entry.sock === socket && entry.socketGeneration === generation);
}

export function reconnectDelayMs(attempt) {
  const count = Math.max(0, Math.min(5, Number(attempt) || 0));
  return Math.min(30000, 1500 * (2 ** count));
}
