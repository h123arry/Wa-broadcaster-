import { appendAudit, readExpansionState, updateExpansionState, isConfiguredOwner } from "../../expansionStore.js";

const lastAiRequest = new Map();
const lastAutoReply = new Map();
const MAX_TEXT = 3500;

async function askModel(prompt, history = []) {
  const endpoint = String(process.env.AI_API_URL || "").trim();
  const key = String(process.env.AI_API_KEY || "").trim();
  const model = String(process.env.AI_MODEL || "gpt-4o-mini").trim();
  if (!endpoint || !key) return null;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, messages: [...history, { role: "user", content: prompt }], temperature: 0.5 }),
    signal: AbortSignal.timeout(25000),
  });
  if (!response.ok) throw new Error(`AI provider returned HTTP ${response.status}`);
  const data = await response.json();
  return String(data.choices?.[0]?.message?.content || data.output_text || "").trim().slice(0, MAX_TEXT);
}

function appendHistory(history, prompt, answer, limit = 10) {
  return [...history, { role: "user", content: prompt }, { role: "assistant", content: answer }].slice(-limit);
}

export default {
  name: "ai-assistant",
  category: "utility",
  description: "Optional AI-powered contextual replies and message assistance",
  commands: [

    {
      name: "aioptin",
      desc: "Explicitly allow AI auto-replies in this private chat: !aioptin",
      run: async ({ sock, jid, sender, sessionId }) => {
        if (!sender || jid.endsWith("@g.us")) return sock.sendMessage(jid, { text: "AI auto-reply consent can only be set in a private chat." });
        const key = (sessionId || "default") + ":" + sender;
        await updateExpansionState((state) => {
          state.aiAutoReplyConsent ||= {};
          state.aiAutoReplyConsent[key] = { consent: true, at: new Date().toISOString() };
        });
        await appendAudit({ actor: sender, action: "ai_autoreply_opt_in", target: sessionId || "default" });
        return sock.sendMessage(jid, { text: "You opted in to AI-assisted replies in this chat. Incoming messages may be processed by the bot's configured AI provider. Do not send passwords, payment details or other sensitive information. Send !aioptout at any time to withdraw consent." });
      },
    },
    {
      name: "aioptout",
      desc: "Withdraw consent for AI auto-replies in this private chat: !aioptout",
      run: async ({ sock, jid, sender, sessionId }) => {
        const key = (sessionId || "default") + ":" + sender;
        await updateExpansionState((state) => {
          if (state.aiAutoReplyConsent) delete state.aiAutoReplyConsent[key];
        });
        await appendAudit({ actor: sender, action: "ai_autoreply_opt_out", target: sessionId || "default" });
        return sock.sendMessage(jid, { text: "AI auto-replies are disabled for this chat. You can still message normally." });
      },
    },

    {
      name: "ask",
      aliases: ["ai", "assistant"],
      desc: "Ask the connected AI provider a question (requires optional AI_API_URL and AI_API_KEY)",
      run: async ({ sock, jid, sender, sessionId }, args) => {
        const prompt = String(args || "").trim();
        if (!prompt) return sock.sendMessage(jid, { text: "Usage: !ask your question" });
        if (prompt.length > 2000) return sock.sendMessage(jid, { text: "Keep AI prompts under 2,000 characters." });
        const now = Date.now();
        if (now - (lastAiRequest.get(sender) || 0) < 5000) return sock.sendMessage(jid, { text: "Please wait five seconds between AI requests." });
        lastAiRequest.set(sender, now);
        try {
          const state = await readExpansionState();
          const historyKey = `${sessionId || "default"}:${sender}`;
          const history = (state.aiHistory?.[historyKey] || []).slice(-8);
          const answer = await askModel(prompt, history);
          if (!answer) return sock.sendMessage(jid, { text: "🧠 AI assistant is ready, but no provider is configured. Add AI_API_URL, AI_API_KEY and optionally AI_MODEL. All other bot features work without these settings." });
          await updateExpansionState((current) => {
            current.aiHistory ||= {};
            current.aiHistory[historyKey] = appendHistory(current.aiHistory[historyKey] || [], prompt, answer, 10);
          });
          await sock.sendMessage(jid, { text: answer });
        } catch (error) {
          await sock.sendMessage(jid, { text: `AI request failed safely: ${String(error.message || error).slice(0, 180)}` });
        }
      },
    },
    {
      name: "autopilot",
      desc: "Opt in/out of private-chat AI auto-replies: !autopilot on|off",
      run: async ({ sock, jid, sender, sessionId }, args) => {
        const action = String(args || "").trim().toLowerCase();
        if (!isConfiguredOwner(sender)) return sock.sendMessage(jid, { text: "⛔ Only the configured bot owner can enable private-chat AI autopilot." });
        if (!["on", "off"].includes(action)) return sock.sendMessage(jid, { text: "Usage: !autopilot on|off. This only affects private chats." });
        if (action === "on" && (!process.env.AI_API_URL || !process.env.AI_API_KEY)) return sock.sendMessage(jid, { text: "Configure AI_API_URL and AI_API_KEY before enabling autopilot." });
        await updateExpansionState((state) => {
          state.aiAutoReply ||= {};
          state.aiAutoReply[sessionId || "default"] = action === "on";
        });
        await sock.sendMessage(jid, { text: action === "on" ? "🧠 Private-chat AI auto-replies are enabled for contacts who individually opted in with !aioptin. Use !autopilot off to stop all auto-replies." : "🛑 AI auto-replies are OFF for this WhatsApp session." });
      },
    },
    {
      name: "aiclear",
      desc: "Clear your saved AI conversation context",
      run: async ({ sock, jid, sender, sessionId }) => {
        await updateExpansionState((state) => {
          if (state.aiHistory) {
            delete state.aiHistory[`${sessionId || "default"}:${sender}`];
            delete state.aiHistory[`auto:${sessionId || "default"}:${sender}`];
          }
        });
        await sock.sendMessage(jid, { text: "🧹 Your saved AI conversation context has been cleared." });
      },
    },
  ],
  detectors: [
    {
      id: "private-ai-autopilot",
      label: "Opt-in private AI auto-replies",
      test: async ({ fromMe, isGroup, text, sender, sessionId }) => {
        if (fromMe || isGroup || !text || !process.env.AI_API_URL || !process.env.AI_API_KEY) return false;
        if (!sender) return false;
        const state = await readExpansionState();
        const consentKey = (sessionId || "default") + ":" + sender;
        return Boolean(state.aiAutoReply?.[sessionId || "default"] && state.aiAutoReplyConsent?.[consentKey]?.consent === true);
      },
      run: async (ctx) => {
        const consentKey = `${ctx.sessionId || "default"}:${ctx.sender}`;
        const consentState = await readExpansionState();
        if (!consentState.aiAutoReplyConsent?.[consentKey]?.consent) return;
        const key = `auto:${ctx.sessionId || "default"}:${ctx.sender}`;
        const now = Date.now();
        if (now - (lastAutoReply.get(key) || 0) < 15000) return;
        lastAutoReply.set(key, now);
        const state = await readExpansionState();
        const history = (state.aiHistory?.[key] || []).slice(-6);
        try {
          const answer = await askModel(ctx.text, history);
          if (!answer) return;
          await updateExpansionState((current) => {
            current.aiHistory ||= {};
            current.aiHistory[key] = appendHistory(current.aiHistory[key] || [], ctx.text, answer, 8);
          });
          await ctx.sock.sendMessage(ctx.jid, { text: answer }, { quoted: ctx.msg });
        } catch (error) {
          console.error("[AI AUTOPILOT]", error?.message || error);
        }
      },
    },
  ],
};
