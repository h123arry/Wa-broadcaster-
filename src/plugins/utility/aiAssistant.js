import { readExpansionState, writeExpansionState } from "../../expansionStore.js";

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

export default {
  name: "ai-assistant",
  category: "utility",
  description: "Optional AI-powered contextual replies and message assistance",
  commands: [
    {
      name: "ask",
      aliases: ["ai", "assistant"],
      desc: "Ask the connected AI provider a question (requires optional AI_API_URL and AI_API_KEY)",
      run: async ({ sock, jid, sender, text }, args) => {
        const prompt = String(args || "").trim();
        if (!prompt) return sock.sendMessage(jid, { text: "Usage: !ask your question" });
        try {
          const state = await readExpansionState();
          state.aiHistory ||= {};
          const history = (state.aiHistory[sender] || []).slice(-8);
          const answer = await askModel(prompt, history);
          if (!answer) return sock.sendMessage(jid, { text: "🧠 AI assistant is ready, but no provider is configured. Add AI_API_URL, AI_API_KEY and optionally AI_MODEL. All other bot features work without these settings." });
          state.aiHistory[sender] = [...history, { role: "user", content: prompt }, { role: "assistant", content: answer }].slice(-10);
          await writeExpansionState(state);
          await sock.sendMessage(jid, { text: answer });
        } catch (error) {
          await sock.sendMessage(jid, { text: `AI request failed safely: ${String(error.message || error).slice(0, 180)}` });
        }
      },
    },
    {
      name: "aiclear",
      desc: "Clear your saved AI conversation context",
      run: async ({ sock, jid, sender }) => {
        const state = await readExpansionState();
        if (state.aiHistory) delete state.aiHistory[sender];
        await writeExpansionState(state);
        await sock.sendMessage(jid, { text: "🧹 Your saved AI conversation context has been cleared." });
      },
    },
  ],
};
