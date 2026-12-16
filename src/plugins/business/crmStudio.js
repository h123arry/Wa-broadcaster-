import { appendAudit, readExpansionState, updateExpansionState, requireOwner } from "../../expansionStore.js";

const STAGES = new Set(["new", "qualified", "proposal", "won", "lost"]);
const clean = (value, max = 300) => String(value || "").trim().slice(0, max);

function scoped(row, sender, sessionId) {
  return row.owner === sender && (row.sessionId || "default") === (sessionId || "default");
}

export default {
  name: "crm-studio",
  category: "business",
  description: "Private owner-scoped lead pipeline and customer notes",
  commands: [
    {
      name: "lead",
      desc: "Add a lead: !lead add Name | contact | source",
      run: async ({ sock, jid, sender, sessionId }, args) => {
        try { requireOwner(sender, sock?.user?.id); } catch (error) { return sock.sendMessage(jid, { text: "⛔ " + error.message }); }
        const [action, ...parts] = String(args || "").trim().split(/\s+/);
        if (action === "add") {
          const [name, contact, source] = parts.join(" ").split("|").map((value) => clean(value, 180));
          if (!name || !contact) return sock.sendMessage(jid, { text: "Usage: !lead add Name | contact | source" });
          const row = { id: "lead_" + Date.now().toString(36), owner: sender, sessionId: sessionId || "default", name, contact, source: source || "unspecified", stage: "new", notes: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
          await updateExpansionState((state) => {
            state.leads ||= [];
            state.leads.push(row);
            state.leads = state.leads.slice(-2000);
          });
          await appendAudit({ actor: sender, action: "crm_lead_created", target: row.id });
          return sock.sendMessage(jid, { text: "Lead saved: " + row.name + "\nID: " + row.id + "\nStage: new" });
        }
        if (action === "stage") {
          const [id, stage] = parts;
          if (!id || !STAGES.has(stage)) return sock.sendMessage(jid, { text: "Usage: !lead stage <id> <new|qualified|proposal|won|lost>" });
          const updated = await updateExpansionState((state) => {
            const row = (state.leads || []).find((item) => item.id === id && scoped(item, sender, sessionId));
            if (!row) return false;
            row.stage = stage;
            row.updatedAt = new Date().toISOString();
            return true;
          });
          if (!updated) return sock.sendMessage(jid, { text: "Lead not found in this session." });
          await appendAudit({ actor: sender, action: "crm_stage_changed", target: id, value: stage });
          return sock.sendMessage(jid, { text: "Lead " + id + " moved to " + stage + "." });
        }
        if (action === "note") {
          const raw = parts.join(" ");
          const separator = raw.indexOf("|");
          if (separator < 0) return sock.sendMessage(jid, { text: "Usage: !lead note <id> | note text" });
          const id = clean(raw.slice(0, separator), 80);
          const note = clean(raw.slice(separator + 1), 500);
          if (!note) return sock.sendMessage(jid, { text: "Provide a note up to 500 characters." });
          const updated = await updateExpansionState((state) => {
            const row = (state.leads || []).find((item) => item.id === id && scoped(item, sender, sessionId));
            if (!row) return false;
            row.notes ||= [];
            row.notes.push({ text: note, at: new Date().toISOString() });
            row.notes = row.notes.slice(-30);
            row.updatedAt = new Date().toISOString();
            return true;
          });
          if (!updated) return sock.sendMessage(jid, { text: "Lead not found in this session." });
          await appendAudit({ actor: sender, action: "crm_note_added", target: id });
          return sock.sendMessage(jid, { text: "Note saved to " + id + "." });
        }
        return sock.sendMessage(jid, { text: "Use !lead add Name | contact | source, !lead stage <id> <stage>, or !lead note <id> | note." });
      },
    },
    {
      name: "leads",
      desc: "List your CRM leads by pipeline stage",
      run: async ({ sock, jid, sender, sessionId }) => {
        try { requireOwner(sender, sock?.user?.id); } catch (error) { return sock.sendMessage(jid, { text: "⛔ " + error.message }); }
        const state = await readExpansionState();
        const rows = (state.leads || []).filter((row) => scoped(row, sender, sessionId)).slice(-50).reverse();
        const counts = [...STAGES].map((stage) => stage + ": " + rows.filter((row) => row.stage === stage).length).join(" · ");
        return sock.sendMessage(jid, { text: "📇 YOUR LEADS\n" + counts + "\n\n" + (rows.map((row) => row.id + " · " + row.name + " · " + row.stage + "\n" + row.contact).join("\n\n") || "No leads yet.") });
      },
    },

    {
      name: "crmreport",
      desc: "Show lead pipeline conversion and source breakdown",
      run: async ({ sock, jid, sender, sessionId }) => {
        try { requireOwner(sender, sock?.user?.id); } catch (error) { return sock.sendMessage(jid, { text: "⛔ " + error.message }); }
        const state = await readExpansionState();
        const rows = (state.leads || []).filter((row) => scoped(row, sender, sessionId));
        const stageLines = [...STAGES].map((stage) => "• " + stage + ": " + rows.filter((row) => row.stage === stage).length);
        const closed = rows.filter((row) => row.stage === "won" || row.stage === "lost").length;
        const wins = rows.filter((row) => row.stage === "won").length;
        const sources = new Map();
        for (const row of rows) {
          const source = row.source || "unspecified";
          sources.set(source, (sources.get(source) || 0) + 1);
        }
        const sourceLines = [...sources.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([name, count]) => "• " + name + ": " + count);
        return sock.sendMessage(jid, { text: "📊 CRM PIPELINE REPORT\nTotal leads: " + rows.length + "\n" + stageLines.join("\n") + "\nClosed deals: " + closed + "\nWin rate of closed leads: " + (closed ? Math.round(wins / closed * 100) : 0) + "%\n\nLEAD SOURCES\n" + (sourceLines.join("\n") || "• No source data yet.") });
      },
    },
  ],
};
