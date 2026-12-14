import { appendAudit, readExpansionState, updateExpansionState, requireOwner } from "../../expansionStore.js";

function clean(value, max = 300) { return String(value || "").trim().slice(0, max); }

export default {
  name: "automation-studio",
  category: "system",
  description: "Persistent keyword-triggered reply workflows with owner controls",
  commands: [
    {
      name: "workflow",
      aliases: ["automation"],
      desc: "Create/list/delete/pause/resume private-chat workflows: !workflow add keyword | reply text",
      run: async ({ sock, jid, sender, sessionId }, args) => {
        const [action, ...rest] = String(args || "").trim().split(/\s+/);
        const ctxSessionId = sessionId || "default";
        if (action === "list" || !action) {
          const state = await readExpansionState();
          const rows = (state.workflows || []).filter(w => w.owner === sender);
          return sock.sendMessage(jid, { text: rows.length
            ? "⚙️ *YOUR WORKFLOWS*
" + rows.map((w,i) => `${i+1}. ${w.id} · “${w.keyword}” → ${w.reply}`).join("
")
            : "No workflows yet. Create one with !workflow add keyword | reply text" });
        }
        try { requireOwner(sender); } catch (error) { return sock.sendMessage(jid, { text: `⛔ ${error.message}` }); }
        if (action === "add") {
          const raw = rest.join(" ");
          const [keyword, ...replyParts] = raw.split("|");
          const trigger = clean(keyword, 80).toLowerCase();
          const reply = clean(replyParts.join("|"), 500);
          if (!trigger || !reply) return sock.sendMessage(jid, { text: "Usage: !workflow add keyword | reply text" });
          const row = { id: `wf_${Date.now().toString(36)}`, owner: sender, sessionId: ctxSessionId, keyword: trigger, reply, enabled: true, createdAt: new Date().toISOString(), runs: 0 };
          const added = await updateExpansionState((state) => {
            state.workflows ||= [];
            if (state.workflows.some(w => w.owner === sender && w.sessionId === ctxSessionId && w.keyword === trigger)) return false;
            state.workflows.push(row);
            return true;
          });
          if (!added) return sock.sendMessage(jid, { text: "A workflow for that keyword already exists." });
          await appendAudit({ actor: sender, action: "workflow_created", target: row.id });
          return sock.sendMessage(jid, { text: `✅ Workflow ${row.id} created. It replies when a message contains “${trigger}”.` });
        }
        if (action === "pause" || action === "resume") {
          const id = clean(rest[0], 80);
          const changed = await updateExpansionState((state) => {
            const row = (state.workflows || []).find((w) => w.id === id && w.owner === sender && (w.sessionId || "default") === ctxSessionId);
            if (!row) return false;
            row.enabled = action === "resume";
            row.updatedAt = new Date().toISOString();
            return true;
          });
          if (!changed) return sock.sendMessage(jid, { text: "Workflow not found in this session." });
          await appendAudit({ actor: sender, action: "workflow_" + action, target: id });
          return sock.sendMessage(jid, { text: `Workflow ${id} ${action}d.` });
        }
        if (action === "delete") {
          const id = clean(rest[0], 80);
          const removed = await updateExpansionState((state) => {
            state.workflows ||= [];
            const before = state.workflows.length;
            state.workflows = state.workflows.filter(w => !(w.id === id && w.owner === sender));
            return before !== state.workflows.length;
          });
          if (!removed) return sock.sendMessage(jid, { text: "Workflow not found." });
          await appendAudit({ actor: sender, action: "workflow_deleted", target: id });
          return sock.sendMessage(jid, { text: `🗑 Workflow ${id} deleted.` });
        }
        return sock.sendMessage(jid, { text: "Use !workflow list, !workflow add keyword | reply, !workflow pause <id>, !workflow resume <id>, or !workflow delete <id>." });
      },
    },
  ],
  detectors: [
    {
      id: "workflow-keyword-trigger",
      label: "Saved automation workflows",
      test: async ({ fromMe, isGroup, text, sessionId }) => {
        if (fromMe || isGroup || !text) return false;
        const state = await readExpansionState();
        return (state.workflows || []).filter(w => w.enabled && (w.sessionId || "default") === (sessionId || "default") && text.toLowerCase().includes(w.keyword)).slice(0, 1);
      },
      run: async (ctx, matches) => {
        const match = matches[0];
        if (!match || !ctx.sender || ctx.isGroup) return;
        const reply = await updateExpansionState((state) => {
          const row = (state.workflows || []).find(w => w.id === match.id && w.enabled &&
            (w.sessionId || "default") === (ctx.sessionId || "default"));
          if (!row) return null;
          const now = Date.now();
          row.lastRuns = row.lastRuns && typeof row.lastRuns === "object" ? row.lastRuns : {};
          const previous = Number(row.lastRuns[ctx.sender] || 0);
          if (now - previous < 15 * 60 * 1000) return null;
          row.lastRuns[ctx.sender] = now;
          const keys = Object.keys(row.lastRuns);
          if (keys.length > 200) {
            keys.sort((a, b) => Number(row.lastRuns[a]) - Number(row.lastRuns[b]));
            for (const key of keys.slice(0, keys.length - 200)) delete row.lastRuns[key];
          }
          row.runs = (row.runs || 0) + 1;
          row.lastRunAt = new Date(now).toISOString();
          return { text: row.reply, owner: row.owner, id: row.id };
        });
        if (!reply) return;
        await ctx.sock.sendMessage(ctx.jid, { text: reply.text }, { quoted: ctx.msg });
        await appendAudit({ actor: reply.owner, action: "workflow_triggered", target: reply.id });
      },
    },
  ],
};
