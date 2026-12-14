import { spinText } from "../../../broadcastManager.js";
import { getCampaignSnapshot } from "../../promoBridge.js";
import { appendAudit, isConfiguredOwner } from "../../expansionStore.js";

function parseTargets(raw) {
  return [...new Set(String(raw || "").split(/[\s,;]+/).map(v => v.trim()).filter(Boolean))];
}


async function generateCampaignDraft(prompt, style = "clear and helpful") {
  const endpoint = String(process.env.AI_API_URL || "").trim();
  const key = String(process.env.AI_API_KEY || "").trim();
  const model = String(process.env.AI_MODEL || "gpt-4o-mini").trim();
  if (!endpoint || !key) throw new Error("AI provider is not configured. Set AI_API_URL and AI_API_KEY.");
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model,
      temperature: 0.65,
      messages: [
        { role: "system", content: "You are a responsible business campaign copywriter. Write concise, truthful, useful promotional messages for people who explicitly opted in to this category of updates. Never invent discounts, prices, deadlines, guarantees, testimonials, product features, or scarcity. Do not use manipulative pressure. Include a clear opt-out reminder placeholder only when appropriate. Return only the message draft." },
        { role: "user", content: `Business brief: ${prompt}\nWriting style: ${style}\nMaximum 900 characters.` },
      ],
    }),
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`AI provider returned HTTP ${response.status}`);
  const payload = await response.json();
  const draft = String(payload.choices?.[0]?.message?.content || payload.output_text || "").trim();
  if (!draft) throw new Error("AI provider returned an empty draft.");
  return draft.slice(0, 1200);
}

function scoreCampaignCopy(raw) {
  const text = String(raw || "").trim();
  const words = text.split(/\s+/).filter(Boolean);
  const links = (text.match(/https?:\/\/\S+/gi) || []).length;
  const upper = (text.match(/[A-Z]/g) || []).length;
  const letters = (text.match(/[A-Za-z]/g) || []).length;
  const exclamations = (text.match(/!/g) || []).length;
  const checks = [];
  let score = 100;
  const add = (ok, points, good, advice) => {
    checks.push({ ok, good, advice });
    if (!ok) score -= points;
  };
  add(text.length >= 30 && text.length <= 1200, 15, "Practical message length", "Keep the message concise and useful (about 30–1,200 characters).");
  add(words.length >= 6, 10, "Enough context", "Add context so recipients understand the message.");
  add(/\b(you|your|because|subscribed|requested|update)\b/i.test(text), 10, "Recipient context", "Explain why this update is relevant to the recipient.");
  add(/\b(reply|visit|click|view|learn|order|book|read|check|use|contact|register)\b/i.test(text), 10, "Clear next step", "Add one clear, honest call to action.");
  add(letters === 0 || upper / letters < 0.35, 15, "Readable casing", "Reduce all-caps wording.");
  add(exclamations <= 2, 10, "Restrained punctuation", "Remove repeated exclamation marks.");
  add(links <= 2, 10, "Focused links", "Use only necessary links and explain their destinations.");
  add(!/\b(guaranteed profit|100% guaranteed|act now or else|you have won)\b/i.test(text), 20, "No obvious pressure claim", "Remove pressure tactics and claims that cannot be substantiated.");
  return { score: Math.max(0, score), checks, links, words: words.length };
}

export default {
  name: "campaign-intelligence",
  category: "campaigns",
  description: "Campaign previews, recipient validation and responsible-send guardrails",
  commands: [

    {
      name: "campaigndraft",
      aliases: ["aicampaign", "draftcampaign"],
      desc: "Generate a truthful opt-in campaign draft with AI",
      run: async ({ sock, jid, sender }, args) => {
        const brief = String(args || "").trim();
        if (!brief || brief.length < 12) return sock.sendMessage(jid, { text: "Describe the product or update, opted-in audience, and verified offer details. Usage: !campaigndraft New weekend menu for customers who opted into restaurant updates." });
        if (brief.length > 1200) return sock.sendMessage(jid, { text: "Keep the campaign brief under 1,200 characters." });
        if (!isConfiguredOwner(sender)) return sock.sendMessage(jid, { text: "⛔ Only the configured bot owner can generate campaign drafts." });
        try {
          const draft = await generateCampaignDraft(brief);
          const review = scoreCampaignCopy(draft);
          await appendAudit({ actor: sender, action: "campaign_draft_generated", target: "ai_campaign_draft", score: review.score });
          await sock.sendMessage(jid, { text: "✍️ *AI CAMPAIGN DRAFT*\\n\\n" + draft + "\\n\\n*Quality heuristic:* " + review.score + "/100\\n\\nReview every factual claim and send only to recipients who opted in. This draft is not sent automatically." });
        } catch (error) {
          await sock.sendMessage(jid, { text: "Campaign draft unavailable: " + String(error.message || error).slice(0, 180) });
        }
      },
    },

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
      name: "campaignscore",
      aliases: ["blastscore"],
      desc: "Review campaign copy for clarity, relevance and quality before sending",
      run: async ({ sock, jid }, args) => {
        if (!String(args || "").trim()) return sock.sendMessage(jid, { text: "Usage: !campaignscore Your campaign message goes here" });
        const review = scoreCampaignCopy(args);
        const status = review.score >= 85 ? "STRONG DRAFT" : review.score >= 65 ? "NEEDS POLISH" : "REWRITE RECOMMENDED";
        const lines = review.checks.map((item) => (item.ok ? "✓ " + item.good : "• " + item.advice));
        await sock.sendMessage(jid, { text: [
          "⚡ *CAMPAIGN QUALITY REVIEW*",
          "",
          status + " · " + review.score + "/100",
          "Words: " + review.words + " · Links: " + review.links,
          "",
          ...lines,
          "",
          "This is a copywriting heuristic, not WhatsApp approval or a delivery guarantee. It cannot verify recipient consent. Only message people who agreed to receive this category of communication, and honor opt-outs."
        ].join("\n") });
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
      name: "campaignreport",
      aliases: ["cstats"],
      desc: "Show live campaign delivery, failure and success-rate analytics",
      run: async ({ sock, jid, sessionId }) => {
        const report = getCampaignSnapshot(sessionId || "default");
        await sock.sendMessage(jid, { text: [
          "📈 *CAMPAIGN PERFORMANCE*",
          `• Status: *${report.status}*`,
          `• Sent: *${report.sent}/${report.total}*`,
          `• Failed: *${report.failed}*`,
          `• Remaining: *${report.remaining}*`,
          `• Progress: *${report.progressPercent}%*`,
          `• Success rate: *${report.successRate}%*`,
          `• Started: ${report.startedAt || "not started"}`,
          ...Object.entries(report.errorSummary || {}).map(([k,v]) => `• ${k}: ${v}`),
          ...(report.recentErrors?.length ? ["", "RECENT DELIVERY FAILURES", ...report.recentErrors.map((item) => `• ${item.jid || "Unknown recipient"} · ${item.reason || item.error || "Delivery failed"}`)] : []),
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
