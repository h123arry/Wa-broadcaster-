function send(sock, jid, text) { return sock.sendMessage(jid, { text }); }
export default {
  name: "everyday-text-tools",
  category: "utility",
  description: "Quick everyday text formatting and analysis helpers",
  commands: [
    {
      name: "textstats",
      aliases: ["wordcount", "charcount"],
      desc: "Count words, characters, lines and reading time",
      run: async ({ sock, jid }, args) => {
        const value = String(args || "");
        if (!value.trim()) return send(sock, jid, "Usage: !textstats paste your text");
        const words = value.trim().split(/\s+/).length;
        const chars = [...value].length;
        const lines = value.split(/\r?\n/).length;
        const reading = Math.max(1, Math.ceil(words / 200));
        return send(sock, jid, ["📊 TEXT STATS", "• Words: " + words, "• Characters: " + chars, "• Lines: " + lines, "• Estimated reading time: " + reading + " min"].join("\n"));
      },
    },
    {
      name: "textcase",
      aliases: ["case"],
      desc: "Convert text: !textcase upper|lower|title|sentence | text",
      run: async ({ sock, jid }, args) => {
        const raw = String(args || "");
        const split = raw.indexOf("|");
        if (split < 0) return send(sock, jid, "Usage: !textcase upper|lower|title|sentence | your text");
        const mode = raw.slice(0, split).trim().toLowerCase();
        const value = raw.slice(split + 1).trim();
        if (!value || value.length > 3500) return send(sock, jid, "Provide text up to 3,500 characters.");
        let result;
        if (mode === "upper") result = value.toUpperCase();
        else if (mode === "lower") result = value.toLowerCase();
        else if (mode === "title") result = value.toLowerCase().replace(/\b\p{L}/gu, (letter) => letter.toUpperCase());
        else if (mode === "sentence") result = value.toLowerCase().replace(/(^|[.!?]\s+)(\p{L})/gu, (_, gap, letter) => gap + letter.toUpperCase());
        else return send(sock, jid, "Choose upper, lower, title or sentence.");
        return send(sock, jid, result);
      },
    },
    {
      name: "textclean",
      aliases: ["cleantext"],
      desc: "Clean repeated spaces and excessive blank lines",
      run: async ({ sock, jid }, args) => {
        const value = String(args || "").trim();
        if (!value) return send(sock, jid, "Usage: !textclean paste your text");
        const result = value.replace(/[\t ]+/g, " ").replace(/\n[ \t]+/g, "\n").replace(/\n{3,}/g, "\n\n");
        return send(sock, jid, result.slice(0, 3500));
      },
    },
  ],
};
