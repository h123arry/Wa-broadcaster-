function normalizeJid(value) {
  return String(value || "").replace(/:\d+@/, "@");
}

function isGroupAdmin(participant) {
  return participant?.admin === true || participant?.admin === "admin" || participant?.admin === "superadmin";
}

async function requireGroupAdmin({ sock, jid, sender }) {
  const meta = await sock.groupMetadata(jid);
  const participants = meta.participants || [];
  const callerId = normalizeJid(sender);
  const botId = normalizeJid(sock.user?.id);
  const caller = participants.find((participant) =>
    normalizeJid(participant.id) === callerId ||
    (participant.phoneNumber && normalizeJid(participant.phoneNumber) === callerId)
  );
  const bot = participants.find((participant) =>
    normalizeJid(participant.id) === botId ||
    (participant.phoneNumber && normalizeJid(participant.phoneNumber) === botId)
  );
  if (!isGroupAdmin(caller)) {
    await sock.sendMessage(jid, { text: "⛔ Only group admins can use this command." });
    return null;
  }
  if (!isGroupAdmin(bot)) {
    await sock.sendMessage(jid, { text: "⚠️ Make the bot a group admin before using group-management commands." });
    return null;
  }
  return meta;
}

export default {
  name: "group-suite",
  category: "groups",
  description: "Live WhatsApp group inspection, admins, links & member tools",
  commands: [
    {
      name: "ginfo",
      aliases: ["groupinfo", "gcinfo"],
      desc: "Show live group ID, subject, owner, admins & member count",
      run: async ({ sock, jid, isGroup }, args) => {
        let target = jid;
        if (!isGroup) {
          target = String(args || "").trim();
          if (!/^\d{5,40}-\d{5,40}@g\.us$/.test(target)) return sock.sendMessage(jid, { text: "Use !ginfo <group JID> in a private chat, or run it inside the group." });
          const joined = await sock.groupFetchAllParticipating();
          if (!joined?.[target]) return sock.sendMessage(jid, { text: "That group is not part of this WhatsApp account." });
        }
        const meta = await sock.groupMetadata(target);
        const admins = (meta.participants || []).filter((p) => p.admin);
        await sock.sendMessage(jid, {
          text: [
            `👥 *GROUP INFO*`,
            `• Name: *${meta.subject}*`,
            `• Members: *${meta.participants?.length || 0}*`,
            `• Admins: *${admins.length}*`,
            `• Restricted (Admins-only msgs): *${meta.restrict ? "Yes" : "No"}*`,
            `• Announce mode: *${meta.announce ? "Yes" : "No"}*`,
            `• JID: \`${target}\``,
          ].join("\n"),
        });
      },
    },
    {
      name: "admins",
      aliases: ["adminlist", "staff", "tagadmins"],
      desc: "List and mention all current group admins",
      run: async ({ sock, jid, isGroup }, args) => {
        let target = jid;
        if (!isGroup) {
          target = String(args || "").trim();
          if (!/^\d{5,40}-\d{5,40}@g\.us$/.test(target)) return sock.sendMessage(jid, { text: "Use !admins <group JID> in a private chat, or run it inside the group." });
          const joined = await sock.groupFetchAllParticipating();
          if (!joined?.[target]) return sock.sendMessage(jid, { text: "That group is not part of this WhatsApp account." });
        }
        const meta = await sock.groupMetadata(target);
        const admins = (meta.participants || []).filter((p) => p.admin).map((p) => p.id);
        const list = admins.map((u, i) => `${i + 1}. @${u.split("@")[0]}`).join("\n") || "None";
        await sock.sendMessage(jid, { text: `🛡️ *GROUP ADMINS (${admins.length})*\n${list}`, mentions: admins });
      },
    },
    {
      name: "groupsearch",
      aliases: ["findgroup", "searchgroups"],
      desc: "Search groups joined by this account by name",
      run: async ({ sock, jid }, args) => {
        const query = String(args || "").trim().toLowerCase();
        if (query.length < 2) return sock.sendMessage(jid, { text: "Usage: !groupsearch <at least 2 letters>" });
        const groups = Object.values(await sock.groupFetchAllParticipating().catch(() => ({})));
        const matches = groups.filter((group) => String(group.subject || "").toLowerCase().includes(query)).slice(0, 25);
        const lines = matches.map((group, index) => `${index + 1}. ${group.subject || "Unnamed group"} · ${group.participants?.length || 0} members\n${group.id}`);
        return sock.sendMessage(jid, { text: `🔎 GROUP SEARCH · ${matches.length} result(s)\n\n` + (lines.join("\n\n") || "No matching groups found.") });
      },
    },
    {
      name: "tagall",
      aliases: ["mentionall"],
      desc: "Mention every member in the current group with optional note",
      run: async ({ sock, jid, isGroup, sender }, args) => {
        if (!isGroup) return sock.sendMessage(jid, { text: "⚠️ Use this inside a WhatsApp group." });
        const meta = await requireGroupAdmin({ sock, jid, sender });
        if (!meta) return;
        const members = (meta.participants || []).map((p) => p.id);
        const note = String(args || "").trim().slice(0, 500) || "Attention everyone";
        const body = `📣 *${note}*\n\n` + members.map((m) => `@${m.split("@")[0]}`).join(" ");
        await sock.sendMessage(jid, { text: body, mentions: members });
      },
    },
    {
      name: "hidetag",
      desc: "Send a clean announcement notifying all members silently",
      run: async ({ sock, jid, isGroup, sender }, args) => {
        if (!isGroup) return sock.sendMessage(jid, { text: "⚠️ Use this inside a WhatsApp group." });
        const meta = await requireGroupAdmin({ sock, jid, sender });
        if (!meta) return;
        const members = (meta.participants || []).map((p) => p.id);
        const note = String(args || "").trim().slice(0, 500) || "📢 Group update";
        await sock.sendMessage(jid, { text: note, mentions: members });
      },
    },
    {
      name: "invitelink",
      aliases: ["gclink", "grouplink"],
      desc: "Fetch the group invite URL (requires bot admin rights)",
      run: async ({ sock, jid, isGroup, sender }) => {
        if (!isGroup) return sock.sendMessage(jid, { text: "⚠️ Use this inside a WhatsApp group." });
        if (!await requireGroupAdmin({ sock, jid, sender })) return;
        const code = await sock.groupInviteCode(jid);
        await sock.sendMessage(jid, { text: `🔗 *Group Invite Link:*\nhttps://chat.whatsapp.com/${code}` });
      },
    },
    {
      name: "revokelink",
      aliases: ["revoke"],
      desc: "Revoke and generate a fresh group invite URL",
      run: async ({ sock, jid, isGroup, sender }) => {
        if (!isGroup) return sock.sendMessage(jid, { text: "⚠️ Use this inside a WhatsApp group." });
        if (!await requireGroupAdmin({ sock, jid, sender })) return;
        const code = await sock.groupRevokeInvite(jid);
        await sock.sendMessage(jid, { text: `♻️ *New Group Invite Link:*\nhttps://chat.whatsapp.com/${code}` });
      },
    },
    {
      name: "mute",
      aliases: ["lockgc", "lockgroup"],
      desc: "Restrict group chat to admins only",
      run: async ({ sock, jid, isGroup, sender }) => {
        if (!isGroup) return sock.sendMessage(jid, { text: "⚠️ Use this inside a WhatsApp group." });
        if (!await requireGroupAdmin({ sock, jid, sender })) return;
        await sock.groupSettingUpdate(jid, "announcement");
        await sock.sendMessage(jid, { text: "🔒 Group locked to *admins only*." });
      },
    },
    {
      name: "unmute",
      aliases: ["unlockgc", "unlockgroup"],
      desc: "Allow all members to send messages in the group",
      run: async ({ sock, jid, isGroup, sender }) => {
        if (!isGroup) return sock.sendMessage(jid, { text: "⚠️ Use this inside a WhatsApp group." });
        if (!await requireGroupAdmin({ sock, jid, sender })) return;
        await sock.groupSettingUpdate(jid, "not_announcement");
        await sock.sendMessage(jid, { text: "🔓 Group unlocked for *all members*." });
      },
    },
    {
      name: "setsubject",
      aliases: ["setname"],
      desc: "Change the group subject/title",
      run: async ({ sock, jid, isGroup, sender }, args) => {
        if (!isGroup) return sock.sendMessage(jid, { text: "⚠️ Use this inside a WhatsApp group." });
        if (!await requireGroupAdmin({ sock, jid, sender })) return;
        if (!args.trim()) return sock.sendMessage(jid, { text: "⚠️ Usage: `!setsubject New Group Name`" });
        await sock.groupUpdateSubject(jid, args.trim());
        await sock.sendMessage(jid, { text: `✅ Group title updated to *${args.trim()}*.` });
      },
    },
    {
      name: "setdesc",
      desc: "Update the group description",
      run: async ({ sock, jid, isGroup, sender }, args) => {
        if (!isGroup) return sock.sendMessage(jid, { text: "⚠️ Use this inside a WhatsApp group." });
        if (!await requireGroupAdmin({ sock, jid, sender })) return;
        if (!args.trim()) return sock.sendMessage(jid, { text: "⚠️ Usage: `!setdesc New description`" });
        await sock.groupUpdateDescription(jid, args.trim());
        await sock.sendMessage(jid, { text: "✅ Group description updated." });
      },
    },
    {
      name: "promote",
      desc: "Promote quoted/mentioned user to group admin",
      run: async ({ sock, jid, isGroup, sender, quotedSender, mentions }) => {
        if (!isGroup) return sock.sendMessage(jid, { text: "⚠️ Use this inside a WhatsApp group." });
        if (!await requireGroupAdmin({ sock, jid, sender })) return;
        const targets = mentions.length ? mentions : quotedSender ? [quotedSender] : [];
        if (!targets.length) return sock.sendMessage(jid, { text: "⚠️ Reply to or @mention a user to promote." });
        await sock.groupParticipantsUpdate(jid, targets, "promote");
        await sock.sendMessage(jid, { text: "⬆️ Promoted to admin.", mentions: targets });
      },
    },
    {
      name: "demote",
      desc: "Demote quoted/mentioned admin to regular member",
      run: async ({ sock, jid, isGroup, sender, quotedSender, mentions }) => {
        if (!isGroup) return sock.sendMessage(jid, { text: "⚠️ Use this inside a WhatsApp group." });
        if (!await requireGroupAdmin({ sock, jid, sender })) return;
        const targets = mentions.length ? mentions : quotedSender ? [quotedSender] : [];
        if (!targets.length) return sock.sendMessage(jid, { text: "⚠️ Reply to or @mention an admin to demote." });
        await sock.groupParticipantsUpdate(jid, targets, "demote");
        await sock.sendMessage(jid, { text: "⬇️ Demoted from admin.", mentions: targets });
      },
    },
    {
      name: "kick",
      desc: "Remove quoted/mentioned member from the group",
      run: async ({ sock, jid, isGroup, sender, quotedSender, mentions }) => {
        if (!isGroup) return sock.sendMessage(jid, { text: "⚠️ Use this inside a WhatsApp group." });
        if (!await requireGroupAdmin({ sock, jid, sender })) return;
        const targets = mentions.length ? mentions : quotedSender ? [quotedSender] : [];
        if (!targets.length) return sock.sendMessage(jid, { text: "⚠️ Reply to or @mention a user to remove." });
        await sock.groupParticipantsUpdate(jid, targets, "remove");
        await sock.sendMessage(jid, { text: "🚪 Removed from group.", mentions: targets });
      },
    },
    {
      name: "membercount",
      aliases: ["totalmembers"],
      desc: "Show total members and admin/regular breakdown",
      run: async ({ sock, jid, isGroup }) => {
        if (!isGroup) return sock.sendMessage(jid, { text: "⚠️ Use this inside a WhatsApp group." });
        const meta = await sock.groupMetadata(jid);
        const total = meta.participants?.length || 0;
        const admins = (meta.participants || []).filter((p) => p.admin).length;
        await sock.sendMessage(jid, {
          text: `📊 *${meta.subject}*\n• Total Members: *${total}*\n• Admins: *${admins}*\n• Regular Members: *${Math.max(0, total - admins)}*`,
        });
      },
    },
  ],
};

export { normalizeJid, isGroupAdmin, requireGroupAdmin };
