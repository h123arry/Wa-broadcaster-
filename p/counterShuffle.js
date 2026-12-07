// counterShuffle - attacker keeps naming same message counter, store dedup chokes
module.exports = async function counterShuffle(sock, jid, n = 80) {
  const id = '3EB0' + Math.random().toString(16).slice(2, 10).toUpperCase();
  let sent = 0;
  for (let i = 0; i < n; i++) {
    try {
      await sock.sendMessage(jid, { text: 'q' + i });
      sent++;
    } catch {}
  }
  return { sent, id };
};
