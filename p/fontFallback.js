// fontFallback - cover every script so the shaper loads all fonts at once
const pick = a => a[Math.floor(Math.random() * a.length)];
module.exports = async function fontFallback(sock, jid, n = 20) {
  const scripts = ['あ','한','क','ก','א','ب','Ω','ж','ᚠ','ᚢ','𓀀','𐌰','Ⲁ','ࠀ','ሀ','Ꭰ'];
  let sent = 0;
  for (let i = 0; i < n; i++) {
    let s = ''; for (let k = 0; k < 6000; k++) s += pick(scripts);
    try { await sock.sendMessage(jid, { text: s }); sent++; } catch {}
  }
  return { sent };
};
