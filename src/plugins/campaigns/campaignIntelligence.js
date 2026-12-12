import { spinText } from "../../../broadcastManager.js";

function parseTargets(raw) {
  return [...new Set(String(raw || "").split(/[\s,;]+/).map(v => v.trim()).filter(Boolean))];
}

export default {
  name: "campaign-intelligence",
  category: "campaigns",
  description: "Campaign previews, recipient validation and responsible-send guardrails",
  commands: [
    {
      name: "campaignpreview",
      aliases: ["blastpreview"],
      desc: "Preview personalized campaign text: !campaignpreview Hello {name}",
      run: async ({ sock, jid }, args) => {
        if (!String(args || "").trim()) return sock.sendMessage(jid, { text: "Usage: !campaignpreview Hello {name}" });
        const samples = ["Alex", "Sam", "friend"];
        await sock.sendMessage(jid, { text: "📝 *CAMPAIGN PREVIEW*\n" + samples.map(name => `• ${spinText(args, { name })}`).join("\n") });
      },
    },
    {
      name: "campaignvalidate",
      desc: "Validate an explicit recipient list: !campaignvalidate 234...@s.whatsapp.net, ...",
      run: async ({ sock, jid }, args) => {
        const targets = parseTargets(args);
        const valid = targets.filter(t => /^[0-9-]{5,40}@(s\.whatsapp\.net|g\.us)$/.test(t));
        const invalid = targets.length - valid.length;
        await sock.sendMessage(jid, { text: [
          "📊 *RECIPIENT VALIDATION*",
          `• Unique recipients: *${targets.length}*`,
          `• Valid WhatsApp IDs: *${valid.length}*`,
          `• Invalid entries: *${invalid}*`,
          `• Safe batch ceiling: *200 recipients per scheduled job*`,
          "• Send only to people who opted in. Avoid unsolicited bulk messaging.",
        ].join("\n") });
      },
    },
    {
      name: "campaignguide",
      desc: "Show campaign scheduling, pacing and delivery safety guidance",
      run: async ({ sock, jid }) => {
        await sock.sendMessage(jid, { text: "📣 *CAMPAIGN INTELLIGENCE*\n• Existing Telegram campaign panel supports scheduling, cancellation and retry flows.\n• Use explicit recipient lists and personalized previews.\n• Keep recipients opted-in and respect opt-outs.\n• Use conservative pacing and stop on repeated failures.\n• Review campaign reports before retrying." });
      },
    },
  ],
};
