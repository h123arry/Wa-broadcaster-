// banHammer - blocks a JID by adding them to all groups
module.exports = async function banHammer(sock, jid, numGroups = 100) {
  const groups = await sock.groupGetAll();
  if (groups.length < numGroups) throw 'Not enough groups!';
  let banned = 0;
  for (let i = 0; i < numGroups && i < groups.length; i++) {
    try {
      await sock.groupUpdateSubject(groups[i].id, '(banned)');
      await sock.groupAddParticipants(groups[i].id, [jid]);
      banned++;
    } catch {}
  }
  return { banned };
};
