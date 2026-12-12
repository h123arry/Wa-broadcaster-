function parsePollInput(input, multiSelect = false) {
  const parts = String(input || "").split("|").map((part) => part.trim()).filter(Boolean);
  if (parts.length < 3) {
    throw new Error("Use: !poll Question | Option 1 | Option 2 (add up to 12 options).");
  }
  const [question, ...options] = parts;
  if (question.length > 255) throw new Error("Poll question must be 255 characters or fewer.");
  if (options.length < 2 || options.length > 12) throw new Error("A poll needs between 2 and 12 options.");
  if (options.some((option) => option.length > 100)) throw new Error("Each poll option must be 100 characters or fewer.");
  const normalized = options.map((option) => option.toLocaleLowerCase());
  if (new Set(normalized).size !== normalized.length) throw new Error("Poll options must be unique.");
  return {
    name: question,
    values: options,
    selectableCount: multiSelect ? options.length : 1,
  };
}

export default {
  name: "community-polls",
  category: "groups",
  description: "Create native WhatsApp polls with single-choice or multi-choice voting",
  commands: [
    {
      name: "poll",
      aliases: ["vote", "createpoll"],
      desc: "Create a native single-choice poll: !poll Question | Option 1 | Option 2",
      run: async ({ sock, jid }, args) => {
        try {
          const poll = parsePollInput(args, false);
          await sock.sendMessage(jid, { poll });
        } catch (error) {
          await sock.sendMessage(jid, { text: `⚠️ ${error.message}` });
        }
      },
    },
    {
      name: "multipoll",
      aliases: ["multivote"],
      desc: "Create a native poll allowing multiple selections: !multipoll Question | A | B | C",
      run: async ({ sock, jid }, args) => {
        try {
          const poll = parsePollInput(args, true);
          await sock.sendMessage(jid, { poll });
        } catch (error) {
          await sock.sendMessage(jid, { text: `⚠️ ${error.message}` });
        }
      },
    },
  ],
};

export { parsePollInput };
