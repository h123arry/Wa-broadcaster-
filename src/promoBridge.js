import fs from "node:fs/promises";
import path from "node:path";

const campaigns = new Map();
const welcomeConfigs = new Map();

function applySpintax(text) {
  let out = String(text || "");
  const regex = /\{([^{}]+)\}/g;
  while (regex.test(out)) {
    out = out.replace(regex, (_, choices) => {
      const parts = choices.split("|");
      return parts[Math.floor(Math.random() * parts.length)] || "";
    });
  }
  return out;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function attachPromoWelcome(sock, sessionId) {
  if (!sock || sock.__promoWelcomeAttached) return;
  sock.__promoWelcomeAttached = true;

  sock.ev.on("group-participants.update", async (update) => {
    try {
      if (update.action !== "add") return;
      const cfg = welcomeConfigs.get(`${sessionId}:${update.id}`) || welcomeConfigs.get(`${sessionId}:ALL`);
      if (!cfg || !cfg.enabled || !cfg.text) return;

      for (const participant of update.participants || []) {
        const mentionTag = `@${String(participant).split("@")[0]}`;
        const body = applySpintax(cfg.text).replace(/\{user\}/gi, mentionTag);
        await sock.sendMessage(update.id, {
          text: body,
          mentions: [participant],
        });
        await sleep(1200);
      }
    } catch (err) {
      console.error(`[${sessionId}] Welcome error:`, err?.message || err);
    }
  });
}

export async function handlePromoRoute(reqUrl, payload, { sessionId, createOrGetSession }) {
  if (reqUrl === "/groups/filter") {
    const entry = await createOrGetSession(sessionId, { autoPromptCli: false });
    if (!entry.sock?.user) throw new Error(`Session '${sessionId}' not connected`);
    const raw = await entry.sock.groupFetchAllParticipating();
    const keyword = String(payload.keyword || "").toLowerCase().trim();
    const minSize = Number(payload.minSize || 0);
    const maxSize = Number(payload.maxSize || 999999);

    const groups = Object.values(raw || {})
      .map((g) => ({
        id: g.id,
        subject: g.subject || "",
        size: g.participants?.length || 0,
      }))
      .filter((g) => {
        if (keyword && !g.subject.toLowerCase().includes(keyword)) return false;
        if (g.size < minSize || g.size > maxSize) return false;
        return true;
      });

    return { ok: true, sessionId, count: groups.length, groups };
  }

  if (reqUrl === "/campaign/start") {
    const entry = await createOrGetSession(sessionId, { autoPromptCli: false });
    if (!entry.sock?.user) throw new Error(`Session '${sessionId}' not connected`);
    attachPromoWelcome(entry.sock, sessionId);

    const current = campaigns.get(sessionId);
    if (current && ["running", "paused"].includes(current.status)) {
      throw new Error("A campaign is already active for this session. Stop or finish it before starting another.");
    }
    const rawTargets = Array.isArray(payload.targets) ? payload.targets : [];
    const targets = [...new Set(rawTargets.map((t) => String(t).trim()).filter(Boolean))];
    const template = String(payload.text || "").trim();
    const minDelay = Math.max(3000, Number(payload.minDelayMs || 4000));
    const maxDelay = Math.max(minDelay, Number(payload.maxDelayMs || 8000));
    if (!targets.length || !template) throw new Error("Missing targets or text");
    if (targets.length > 200) throw new Error("A campaign is limited to 200 explicitly supplied targets.");
    if (targets.some((target) => !/^[0-9-]{5,40}@(s\\.whatsapp\\.net|g\\.us)$/.test(target))) {
      throw new Error("Campaign recipients must be explicit WhatsApp phone or group JIDs.");
    }
    if (template.length > 4000) throw new Error("Campaign text must be 4,000 characters or fewer.");

    const state = {
      sessionId,
      status: "running",
      total: targets.length,
      sent: 0,
      failed: 0,
      index: 0,
      targets,
      template,
      minDelay,
      maxDelay,
      errors: [],
      startedAt: new Date().toISOString(),
      completedAt: null,
    };
    campaigns.set(sessionId, state);

    (async () => {
      while (state.index < state.targets.length) {
        if (state.status === "stopped") break;
        if (state.status === "paused") {
          await sleep(1000);
          continue;
        }
        const jid = state.targets[state.index];
        state.index++;
        try {
          const msgText = applySpintax(state.template);
          await entry.sock.sendMessage(jid, { text: msgText });
          state.sent++;
        } catch (err) {
          state.failed++;
          state.errors.push({ jid, error: err?.message || String(err) });
        }
        if (state.index < state.targets.length && state.status === "running") {
          const wait = Math.floor(Math.random() * (state.maxDelay - state.minDelay + 1)) + state.minDelay;
          await sleep(wait);
        }
      }
      if (state.status === "running") state.status = "completed";
      if (["completed", "stopped"].includes(state.status)) state.completedAt = new Date().toISOString();
    })();

    return { ok: true, sessionId, status: "running", total: targets.length };
  }

  if (reqUrl === "/campaign/status") {
    const st = campaigns.get(sessionId);
    if (!st) return { ok: true, sessionId, status: "idle", sent: 0, total: 0, failed: 0 };
    return {
      ok: true,
      sessionId,
      status: st.status,
      sent: st.sent,
      failed: st.failed,
      total: st.total,
      remaining: Math.max(0, st.total - st.index),
      processed: st.sent + st.failed,
      progressPercent: st.total ? Math.round(((st.sent + st.failed) / st.total) * 100) : 0,
      successRate: st.sent + st.failed ? Math.round((st.sent / (st.sent + st.failed)) * 100) : 0,
      startedAt: st.startedAt,
      completedAt: st.completedAt,
      recentErrors: st.errors.slice(-5),
    };
  }

  if (reqUrl === "/campaign/pause") {
    const st = campaigns.get(sessionId);
    if (!st) throw new Error("No active campaign");
    st.status = "paused";
    return { ok: true, sessionId, status: st.status };
  }

  if (reqUrl === "/campaign/resume") {
    const st = campaigns.get(sessionId);
    if (!st) throw new Error("No active campaign");
    st.status = "running";
    return { ok: true, sessionId, status: st.status };
  }

  if (reqUrl === "/campaign/stop") {
    const st = campaigns.get(sessionId);
    if (!st) throw new Error("No active campaign");
    st.status = "stopped";
    return { ok: true, sessionId, status: st.status };
  }

  if (reqUrl === "/welcome/set") {
    const entry = await createOrGetSession(sessionId, { autoPromptCli: false });
    if (entry.sock) attachPromoWelcome(entry.sock, sessionId);
    const groupJid = String(payload.groupJid || "ALL").trim();
    const enabled = Boolean(payload.enabled);
    const text = String(payload.text || "");
    welcomeConfigs.set(`${sessionId}:${groupJid}`, { enabled, text });
    return { ok: true, sessionId, groupJid, enabled };
  }

  if (reqUrl === "/group/admin") {
    const entry = await createOrGetSession(sessionId, { autoPromptCli: false });
    if (!entry.sock?.user) throw new Error(`Session '${sessionId}' not connected`);
    const { groupJid, action, value } = payload;
    if (!groupJid || !action) throw new Error("Missing groupJid or action");

    if (action === "invitelink") {
      const code = await entry.sock.groupInviteCode(groupJid);
      return { ok: true, link: `https://chat.whatsapp.com/${code}` };
    }
    if (action === "subject") {
      await entry.sock.groupUpdateSubject(groupJid, String(value || ""));
      return { ok: true, updated: "subject" };
    }
    if (action === "desc") {
      await entry.sock.groupUpdateDescription(groupJid, String(value || ""));
      return { ok: true, updated: "description" };
    }
    if (action === "mute") {
      await entry.sock.groupSettingUpdate(groupJid, "announcement");
      return { ok: true, setting: "announcement" };
    }
    if (action === "unmute") {
      await entry.sock.groupSettingUpdate(groupJid, "not_announcement");
      return { ok: true, setting: "not_announcement" };
    }
    if (action === "export_vcf") {
      const meta = await entry.sock.groupMetadata(groupJid);
      const lines = [];
      for (const p of meta.participants || []) {
        const num = String(p.id || "").split("@")[0].replace(/\D/g, "");
        if (!num) continue;
        lines.push("BEGIN:VCARD", "VERSION:3.0", `FN:Member ${num}`, `TEL;TYPE=CELL:+${num}`, "END:VCARD");
      }
      const outDir = path.resolve("./tg_uploads");
      await fs.mkdir(outDir, { recursive: true });
      const filePath = path.join(outDir, `${sessionId}_${groupJid.split("@")[0]}.vcf`);
      await fs.writeFile(filePath, lines.join("\n"), "utf8");
      return { ok: true, filePath, count: (meta.participants || []).length };
    }
    throw new Error(`Unknown group action: ${action}`);
  }

  return null;
}

// === LIVE-EDITING JOIN QUEUE, GCAST ALL & GSTATUS ALL ===
const liveJobs = new Map();

async function deliverGroupStatus(sock, groupJid, { text, imageUrl, caption }) {
  if (imageUrl) {
    try {
      return await sock.sendMessage(groupJid, {
        groupStatusMessage: { image: { url: imageUrl }, caption: caption || text || "" },
      });
    } catch {
      return await sock.sendMessage(groupJid, {
        image: { url: imageUrl },
        caption: caption || text || "",
      });
    }
  }
  try {
    return await sock.sendMessage(groupJid, {
      groupStatusMessage: { text: text || "" },
    });
  } catch {
    return await sock.sendMessage(groupJid, { text: text || "" });
  }
}

export async function handleBlastAndJoinRoute(reqUrl, payload, { sessionId, createOrGetSession }) {
  if (reqUrl === "/join/start") {
    const entry = await createOrGetSession(sessionId, { autoPromptCli: false });
    if (!entry.sock?.user) throw new Error(`Session '${sessionId}' not connected`);

    const links = Array.isArray(payload.links) ? payload.links : [];
    const codes = [];
    const seen = new Set();
    for (const raw of links) {
      const m = String(raw).match(/chat\.whatsapp\.com\/([A-Za-z0-9]{15,})/);
      if (m && !seen.has(m[1])) {
        seen.add(m[1]);
        codes.push(m[1]);
      }
    }

    const jobId = `join_${sessionId}_${Date.now()}`;
    const delayMs = Math.max(1500, Number(payload.delayMs || 2500));
    const job = {
      jobId,
      type: "join",
      sessionId,
      status: "running",
      total: codes.length,
      processed: 0,
      joined: 0,
      failed: 0,
      currentItem: "",
      lastGroupName: "",
      errors: [],
    };
    liveJobs.set(jobId, job);

    (async () => {
      for (const code of codes) {
        if (job.status === "stopped") break;
        job.currentItem = `chat.whatsapp.com/${code}`;
        try {
          const gid = await entry.sock.groupAcceptInvite(code);
          job.joined++;
          let gName = gid;
          try {
            const meta = await entry.sock.groupMetadata(gid);
            if (meta?.subject) gName = meta.subject;
          } catch {}
          job.lastGroupName = gName;
        } catch (err) {
          job.failed++;
          job.errors.push({ code, error: err?.message || String(err) });
        }
        job.processed++;
        if (job.processed < job.total && job.status === "running") {
          await sleep(delayMs);
        }
      }
      if (job.status === "running") job.status = "completed";
    })();

    return { ok: true, jobId, total: codes.length };
  }

  if (reqUrl === "/blast/start") {
    const entry = await createOrGetSession(sessionId, { autoPromptCli: false });
    if (!entry.sock?.user) throw new Error(`Session '${sessionId}' not connected`);

    const mode = String(payload.mode || "gcast").toLowerCase(); // "gcast" or "gstatus"
    const text = String(payload.text || "");
    const imageUrl = String(payload.imageUrl || "").trim();
    const caption = String(payload.caption || "");
    const delayMs = Math.max(1500, Number(payload.delayMs || 2500));

    let targets = Array.isArray(payload.targets) ? payload.targets.filter(Boolean) : [];
    const groupNames = new Map();
    const allGroups = await entry.sock.groupFetchAllParticipating().catch(() => ({}));
    for (const g of Object.values(allGroups || {})) {
      groupNames.set(g.id, g.subject || g.id);
    }
    if (!targets.length) {
      targets = Object.keys(allGroups || {});
    }

    const jobId = `${mode}_${sessionId}_${Date.now()}`;
    const job = {
      jobId,
      type: mode,
      sessionId,
      status: "running",
      total: targets.length,
      processed: 0,
      joined: 0,
      sent: 0,
      failed: 0,
      currentItem: "",
      lastGroupName: "",
      errors: [],
    };
    liveJobs.set(jobId, job);

    (async () => {
      for (const jid of targets) {
        if (job.status === "stopped") break;
        const gName = groupNames.get(jid) || jid;
        job.currentItem = gName;
        job.lastGroupName = gName;
        try {
          const spunText = applySpintax(text);
          const spunCaption = applySpintax(caption || text);
          if (mode === "gstatus") {
            await deliverGroupStatus(entry.sock, jid, { text: spunText, imageUrl, caption: spunCaption });
          } else if (imageUrl) {
            await entry.sock.sendMessage(jid, {
              image: { url: imageUrl },
              caption: spunCaption,
            });
          } else {
            await entry.sock.sendMessage(jid, { text: spunText });
          }
          job.sent++;
        } catch (err) {
          job.failed++;
          job.errors.push({ jid, group: gName, error: err?.message || String(err) });
        }
        job.processed++;
        if (job.processed < job.total && job.status === "running") {
          await sleep(delayMs);
        }
      }
      if (job.status === "running") job.status = "completed";
    })();

    return { ok: true, jobId, mode, total: targets.length };
  }

  if (reqUrl === "/job/status") {
    const jobId = String(payload.jobId || "");
    const job = liveJobs.get(jobId);
    if (!job) return { ok: false, error: "Job not found" };
    return { ok: true, job };
  }

  if (reqUrl === "/job/stop") {
    const jobId = String(payload.jobId || "");
    const job = liveJobs.get(jobId);
    if (!job) return { ok: false, error: "Job not found" };
    job.status = "stopped";
    return { ok: true, jobId, status: "stopped" };
  }

  return null;
}

// === 32-ACTION WHATSAPP BRIDGE EXPANSION ===
export async function handleExtendedBridgeRoute(reqUrl, payload, ctx) {
  const { sessionId, createOrGetSession } = ctx;
  const entry = await createOrGetSession(sessionId, { autoPromptCli: false });
  const sock = entry?.sock;

  const requireConnected = () => {
    if (!sock?.user) {
      throw new Error(`Session '${sessionId}' is not connected yet`);
    }
  };

  switch (reqUrl) {
    // 1-6: Session & Connection Controls
    case "/session/ping":
      return { ok: true, sessionId, connected: Boolean(sock?.user), user: sock?.user?.id || null };

    case "/session/reconnect":
      if (sock?.end) {
        try { sock.end(new Error("Reconnect requested")); } catch {}
      }
      await createOrGetSession(sessionId, { autoPromptCli: false, forceNew: true });
      return { ok: true, sessionId, status: "reconnecting" };

    case "/session/logout":
      if (sock?.logout) await sock.logout();
      return { ok: true, sessionId, status: "logged_out" };

    case "/session/profile_name":
      requireConnected();
      await sock.updateProfileName(String(payload.name || ""));
      return { ok: true, sessionId, name: payload.name || "" };

    case "/session/profile_status":
      requireConnected();
      await sock.updateProfileStatus(String(payload.status || ""));
      return { ok: true, sessionId, status: payload.status || "" };

    case "/session/presence":
      requireConnected();
      await sock.sendPresenceUpdate(String(payload.presence || "available"), payload.jid);
      return { ok: true, sessionId, presence: payload.presence || "available" };

    // 7-13: Group Discovery, Invites & Metadata
    case "/groups/all": {
      requireConnected();
      const map = await sock.groupFetchAllParticipating();
      const groups = Object.values(map || {}).map((g) => ({
        id: g.id,
        subject: g.subject || "",
        size: g.participants?.length || 0,
        announce: Boolean(g.announce),
        restrict: Boolean(g.restrict),
      }));
      return { ok: true, total: groups.length, groups };
    }

    case "/groups/stats": {
      requireConnected();
      const map = await sock.groupFetchAllParticipating();
      const list = Object.values(map || {});
      const members = list.reduce((acc, g) => acc + (g.participants?.length || 0), 0);
      return {
        ok: true,
        groupCount: list.length,
        totalMembers: members,
        largestGroup: list.sort((a, b) => (b.participants?.length || 0) - (a.participants?.length || 0))[0]?.subject || null,
      };
    }

    case "/group/info": {
      requireConnected();
      const meta = await sock.groupMetadata(String(payload.groupJid || ""));
      return {
        ok: true,
        id: meta.id,
        subject: meta.subject,
        desc: meta.desc || "",
        size: meta.participants?.length || 0,
        admins: (meta.participants || []).filter((p) => p.admin).map((p) => p.id),
      };
    }

    case "/group/invite_info": {
      requireConnected();
      const code = String(payload.code || "").replace(/^https?:\/\/chat\.whatsapp\.com\//, "").trim();
      const info = await sock.groupGetInviteInfo(code);
      return { ok: true, id: info.id, subject: info.subject, size: info.size };
    }

    case "/group/revoke_code": {
      requireConnected();
      const code = await sock.groupRevokeInvite(String(payload.groupJid || ""));
      return { ok: true, link: `https://chat.whatsapp.com/${code}` };
    }

    case "/group/leave":
      requireConnected();
      await sock.groupLeave(String(payload.groupJid || ""));
      return { ok: true, left: payload.groupJid };

    case "/group/create": {
      requireConnected();
      const participants = Array.isArray(payload.participants) ? payload.participants : [];
      const created = await sock.groupCreate(String(payload.subject || "New Group"), participants);
      return { ok: true, id: created.id, subject: created.subject };
    }

    // 14-19: Participant & Admin Actions
    case "/group/participants": {
      requireConnected();
      const jid = String(payload.groupJid || "");
      const action = String(payload.action || "promote"); // add, remove, promote, demote
      const users = Array.isArray(payload.users) ? payload.users : [];
      const res = await sock.groupParticipantsUpdate(jid, users, action);
      return { ok: true, action, result: res };
    }

    case "/group/ephemeral":
      requireConnected();
      await sock.groupToggleEphemeral(String(payload.groupJid || ""), Number(payload.seconds || 0));
      return { ok: true, ephemeralSeconds: Number(payload.seconds || 0) };

    case "/group/member_add_mode":
      requireConnected();
      await sock.groupMemberAddMode(String(payload.groupJid || ""), String(payload.mode || "all_member_add"));
      return { ok: true, mode: payload.mode || "all_member_add" };

    case "/group/join_approval":
      requireConnected();
      await sock.groupJoinApprovalMode(String(payload.groupJid || ""), String(payload.mode || "off"));
      return { ok: true, mode: payload.mode || "off" };

    case "/group/admins_list": {
      requireConnected();
      const meta = await sock.groupMetadata(String(payload.groupJid || ""));
      const admins = (meta.participants || []).filter((p) => p.admin).map((p) => ({ id: p.id, role: p.admin }));
      return { ok: true, count: admins.length, admins };
    }

    case "/group/export_links": {
      requireConnected();
      const map = await sock.groupFetchAllParticipating();
      const links = [];
      for (const g of Object.values(map || {})) {
        try {
          const code = await sock.groupInviteCode(g.id);
          links.push({ id: g.id, subject: g.subject, link: `https://chat.whatsapp.com/${code}` });
        } catch {}
      }
      return { ok: true, count: links.length, links };
    }

    // 20-26: Messaging, Media & Chat Controls
    case "/msg/send": {
      requireConnected();
      const jid = String(payload.jid || "");
      const text = applySpintax(String(payload.text || ""));
      const sent = await sock.sendMessage(jid, { text });
      return { ok: true, id: sent?.key?.id || null };
    }

    case "/msg/send_image": {
      requireConnected();
      const jid = String(payload.jid || "");
      const url = String(payload.url || "");
      const caption = applySpintax(String(payload.caption || ""));
      const sent = await sock.sendMessage(jid, { image: { url }, caption });
      return { ok: true, id: sent?.key?.id || null };
    }

    case "/msg/send_video": {
      requireConnected();
      const jid = String(payload.jid || "");
      const url = String(payload.url || "");
      const caption = applySpintax(String(payload.caption || ""));
      const sent = await sock.sendMessage(jid, { video: { url }, caption });
      return { ok: true, id: sent?.key?.id || null };
    }

    case "/msg/send_doc": {
      requireConnected();
      const jid = String(payload.jid || "");
      const url = String(payload.url || "");
      const fileName = String(payload.fileName || "file.bin");
      const mimetype = String(payload.mimetype || "application/octet-stream");
      const sent = await sock.sendMessage(jid, { document: { url }, fileName, mimetype });
      return { ok: true, id: sent?.key?.id || null };
    }

    case "/chat/modify":
      requireConnected();
      await sock.chatModify(payload.mod || {}, String(payload.jid || ""));
      return { ok: true, jid: payload.jid };

    case "/chat/read_messages":
      requireConnected();
      await sock.readMessages(Array.isArray(payload.keys) ? payload.keys : []);
      return { ok: true };

    case "/user/check_exists": {
      requireConnected();
      const phones = Array.isArray(payload.phones) ? payload.phones : [];
      const res = await sock.onWhatsApp(...phones);
      return { ok: true, results: res };
    }

    // 27-32: Blast, Campaign & Job Controls
    case "/blast/gcast_all":
      return handleBlastAndJoinRoute("/blast/start", { ...payload, mode: "gcast" }, ctx);

    case "/blast/gstatus_all":
      return handleBlastAndJoinRoute("/blast/start", { ...payload, mode: "gstatus" }, ctx);

    case "/join/batch":
      return handleBlastAndJoinRoute("/join/start", payload, ctx);

    case "/campaign/quick_status":
      return handlePromoRoute("/campaign/status", payload, ctx);

    case "/campaign/quick_pause":
      return handlePromoRoute("/campaign/pause", payload, ctx);

    case "/campaign/quick_resume":
      return handlePromoRoute("/campaign/resume", payload, ctx);

    default:
      return null;
  }
}

// === DIRECT SOCKET PAIRING HANDLER (BYPASSES STALE WAIT TIMEOUT) ===
export async function handleDirectPairRoute(reqUrl, payload, ctx) {
  if (reqUrl !== "/pair/direct") return null;
  const { sessionId, createOrGetSession } = ctx;
  const rawPhone = String(payload.phone || "").replace(/\D/g, "");
  if (!rawPhone || rawPhone.length < 8) {
    return { ok: false, error: "Invalid phone number. Include country code and digits only." };
  }

  const entry = await createOrGetSession(sessionId, { autoPromptCli: false });
  let sock = entry?.sock;

  // Give the socket a brief window to initialize its auth/ws object
  for (let i = 0; i < 12; i++) {
    if (sock && typeof sock.requestPairingCode === "function") break;
    await sleep(500);
    const refreshed = await createOrGetSession(sessionId, { autoPromptCli: false });
    if (refreshed?.sock) sock = refreshed.sock;
  }

  if (!sock || typeof sock.requestPairingCode !== "function") {
    return { ok: false, error: "Socket instance unavailable for pairing." };
  }

  const customCodeRaw = String(payload.customCode || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  const customCode = customCodeRaw.length === 8 ? customCodeRaw : null;

  let code;
  if (customCode) {
    try {
      code = await sock.requestPairingCode(rawPhone, customCode);
    } catch {
      code = await sock.requestPairingCode(rawPhone);
    }
  } else {
    code = await sock.requestPairingCode(rawPhone);
  }

  return { ok: true, sessionId, phone: rawPhone, code };
}
