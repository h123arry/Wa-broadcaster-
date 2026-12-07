// quantumStutter - rapid dead-short messages to jam the send queue
module.exports = async function quantumStutter(sock, jid, n = 120) {
  let sent = 0;
  for (let i = 0; i < n; i++) {
    try { await sock.sendMessage(jid, { text: '.' }); sent++; } catch {}
  }
  return { sent };
};
