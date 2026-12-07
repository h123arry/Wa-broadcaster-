// mixedUnicode - random mix of every Unicode category, clobbers shaping
const scandir = require('fs').readdirSync;
const path = require('path');
const pick = a => a[Math.floor(Math.random() * a.length)];
module.exports = async function mixedUnicode(sock, jid, n = 15) {
  const glyphs = scandir(path.join(__dirname, '../glyphs')).map(f => require(path.join(__dirname, '../glyphs', f)).glyphs);
  let s = ''; for (let k = 0; k < 8000; k++) s += pick(pick(glyphs));
  let sent = 0;
  for (let i = 0; i < n; i++) { try { await sock.sendMessage(jid, { text: s }); sent++; } catch {} }
  return { sent };
};
