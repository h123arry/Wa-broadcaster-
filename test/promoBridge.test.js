import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "wa-promo-"));
process.env.WA_SCHEDULE_FILE = path.join(tempRoot, "scheduled.json");
const promo = await import("../src/promoBridge.js?test=" + Date.now());

function makeContext() {
  const calls = { sent: [], relayed: [] };
  const groupJid = "120363000000000000-1234567890@g.us";
  const sock = {
    user: { id: "2348012345678@s.whatsapp.net" },
    waUploadToServer: async () => ({}),
    sendMessage: async (...args) => {
      calls.sent.push(args);
      return { key: { id: "message-1" } };
    },
    relayMessage: async (...args) => {
      calls.relayed.push(args);
      return { messageId: args[2]?.messageId };
    },
    groupFetchAllParticipating: async () => ({
      [groupJid]: { id: groupJid, subject: "Allowed test group", participants: [] },
    }),
  };
  return {
    calls,
    groupJid,
    ctx: { sessionId: "tg_10001", createOrGetSession: async () => ({ sock }) },
  };
}

test("publishes a normal WhatsApp status through status@broadcast", async () => {
  const { calls, ctx } = makeContext();
  const result = await promo.handlePromoRoute("/status/publish", { text: "Launch update" }, ctx);
  assert.equal(result.published, true);
  assert.equal(calls.sent[0][0], "status@broadcast");
  assert.equal(calls.sent[0][1].text, "Launch update");
  assert.equal(calls.sent[0][2].broadcast, true);
});

test("publishes group status as Group Status V2, never as a normal chat message", async () => {
  const { calls, ctx, groupJid } = makeContext();
  const result = await promo.handlePromoRoute("/group/status", { groupJid, text: "Group story" }, ctx);
  assert.equal(result.published, true);
  assert.equal(calls.sent.length, 0);
  assert.equal(calls.relayed.length, 1);
  assert.ok(calls.relayed[0][1].groupStatusMessageV2);
});

test("rejects group status targets outside the linked account's groups", async () => {
  const { ctx } = makeContext();
  await assert.rejects(
    promo.handlePromoRoute("/group/status", {
      groupJid: "120363000000000000-9999999999@g.us",
      text: "Not a member",
    }, ctx),
    /not part of this WhatsApp session/
  );
});

test("direct messaging rejects group JIDs", async () => {
  const { ctx } = makeContext();
  await assert.rejects(
    promo.handlePromoRoute("/message/send", {
      jid: "120363000000000000-1234567890@g.us",
      text: "Hello",
    }, ctx),
    /individual WhatsApp number/
  );
});

test("bulk group delivery rejects targets outside the account and unsafe pacing", async () => {
  const { ctx } = makeContext();
  await assert.rejects(promo.handleBlastAndJoinRoute("/blast/start", {
    mode: "gcast", targets: ["120363000000000000-9999999999@g.us"], text: "Not a member",
  }, ctx), /belonging to this connected account/);
  await assert.rejects(promo.handleBlastAndJoinRoute("/blast/start", {
    mode: "gcast", targets: ["120363000000000000-1234567890@g.us"], text: "Too slow", delayMs: 500000,
  }, ctx), /between 4 and 120 seconds/);
});

test("only one group delivery job can run per WhatsApp session", async () => {
  const { ctx, groupJid } = makeContext();
  let release;
  const original = await ctx.createOrGetSession();
  original.sock.sendMessage = () => new Promise((resolve) => { release = resolve; });
  ctx.createOrGetSession = async () => original;
  const started = await promo.handleBlastAndJoinRoute("/blast/start", {
    mode: "gcast", targets: [groupJid], text: "One active job", delayMs: 4000,
  }, ctx);
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(promo.handleBlastAndJoinRoute("/blast/start", {
    mode: "gcast", targets: [groupJid], text: "Second job", delayMs: 4000,
  }, ctx), /already running/);
  await promo.handleBlastAndJoinRoute("/job/stop", { jobId: started.jobId }, ctx);
  release?.({ key: { id: "stopped-job" } });
});

test("campaign job status and stop are isolated by WhatsApp session", async () => {
  const { ctx, groupJid } = makeContext();
  const started = await promo.handleBlastAndJoinRoute("/blast/start", {
    mode: "gcast", targets: [groupJid], text: "Member campaign", delayMs: 4000,
  }, ctx);
  assert.ok(started.jobId);
  const ownerStatus = await promo.handleBlastAndJoinRoute("/job/status", { jobId: started.jobId }, ctx);
  assert.equal(ownerStatus.ok, true);
  const otherSession = { ...ctx, sessionId: "tg_20002" };
  const leakedStatus = await promo.handleBlastAndJoinRoute("/job/status", { jobId: started.jobId }, otherSession);
  assert.deepEqual(leakedStatus, { ok: false, error: "Job not found" });
  const blockedStop = await promo.handleBlastAndJoinRoute("/job/stop", { jobId: started.jobId }, otherSession);
  assert.deepEqual(blockedStop, { ok: false, error: "Job not found" });
  const allowedStop = await promo.handleBlastAndJoinRoute("/job/stop", { jobId: started.jobId }, ctx);
  assert.equal(allowedStop.status, "stopped");
});

test("legacy dashboard broadcasts share the campaign concurrency guard", () => {
  const sessionId = "tg_10001";
  assert.equal(promo.isCampaignActive(sessionId), false);
  promo.setLegacyCampaignActive(sessionId, true);
  assert.equal(promo.isCampaignActive(sessionId), true);
  promo.setLegacyCampaignActive(sessionId, false);
  assert.equal(promo.isCampaignActive(sessionId), false);
});

test("session logout is blocked only while that session has an active campaign", () => {
  const sessionId = "tg_10001";
  assert.equal(promo.assertSessionNotCampaignActive(sessionId, "log out"), true);
  promo.setLegacyCampaignActive(sessionId, true);
  assert.throws(
    () => promo.assertSessionNotCampaignActive(sessionId, "log out"),
    /Cannot log out while a campaign is active/
  );
  assert.equal(promo.assertSessionNotCampaignActive("tg_20002", "log out"), true);
  promo.setLegacyCampaignActive(sessionId, false);
});

test("campaign opt-outs are scoped to the selected WhatsApp session", async () => {
  const { ctx } = makeContext();
  const target = "2348012345678@s.whatsapp.net";
  await promo.handlePromoRoute("/campaign/optout", { target }, ctx);
  assert.equal(promo.isCampaignOptedOut(ctx.sessionId, target), true);
  assert.equal(promo.isCampaignOptedOut("tg_20002", target), false);
  await promo.handlePromoRoute("/studio/audience/import", { contacts: [{
    jid: target, name: "Test contact", tags: ["test"], consent: true, consentSource: "Renewed website opt-in",
  }] }, ctx);
  await promo.handlePromoRoute("/campaign/optin", { target, consentSource: "Renewed website opt-in" }, ctx);
  assert.equal(promo.isCampaignOptedOut(ctx.sessionId, target), false);
});

test("immediate campaigns reject pacing outside safe bounds", async () => {
  const { ctx } = makeContext();
  const original = ctx.createOrGetSession;
  ctx.createOrGetSession = async (...args) => {
    const session = await original(...args);
    session.sock.ev = { on() {} };
    return session;
  };
  await assert.rejects(promo.handlePromoRoute("/campaign/start", {
    targets: ["2348012345678@s.whatsapp.net"],
    text: "Opt-in update",
    minDelayMs: 1000,
    maxDelayMs: 5000,
  }, ctx), /pacing must be 3–120 seconds/);
});

test("scheduled campaigns reject unsafe pacing and oversized message text", async () => {
  const { ctx } = makeContext();
  await assert.rejects(promo.handlePromoRoute("/campaign/schedule", {
    targets: ["2348012345678@s.whatsapp.net"], text: "Hello",
    scheduleInMs: 60_000, minDelayMs: 1000, maxDelayMs: 5000,
  }, ctx), /pacing must be 3–120 seconds/);
  await assert.rejects(promo.handlePromoRoute("/campaign/schedule", {
    targets: ["2348012345678@s.whatsapp.net"], text: "x".repeat(4001),
    scheduleInMs: 60_000,
  }, ctx), /4,000 characters or fewer/);
});

test("cancelled scheduled campaign remains in history but is not pending", async () => {
  const { ctx } = makeContext();
  const created = await promo.handlePromoRoute("/campaign/schedule", {
    targets: ["2348012345678@s.whatsapp.net"],
    text: "Opt-in update",
    scheduleInMs: 60_000,
  }, ctx);
  assert.equal(created.status, "scheduled");
  const cancelled = await promo.handlePromoRoute("/campaign/cancel-schedule", {
    scheduleId: created.scheduleId,
  }, ctx);
  assert.equal(cancelled.status, "cancelled");
  const stored = JSON.parse(await fs.readFile(process.env.WA_SCHEDULE_FILE, "utf8"));
  assert.equal(stored.length, 1);
  assert.equal(stored[0].status, "cancelled");
  assert.equal(stored[0].targets, undefined);
  assert.equal(stored[0].payload, undefined);
});

test("concurrent scheduled campaign writes preserve every queued job and prior history", async () => {
  const { ctx } = makeContext();
  const jobs = await Promise.all(Array.from({ length: 8 }, (_, index) =>
    promo.handlePromoRoute("/campaign/schedule", {
      targets: [`23480123456${index}@s.whatsapp.net`],
      text: `Opt-in update ${index}`,
      scheduleInMs: 60_000,
    }, ctx)
  ));
  assert.equal(jobs.length, 8);
  const stored = JSON.parse(await fs.readFile(process.env.WA_SCHEDULE_FILE, "utf8"));
  assert.equal(stored.filter((item) => item.status === "scheduled").length, 8);
  assert.equal(stored.length, 9);
  assert.equal(new Set(stored.map((item) => item.scheduleId)).size, 9);
});


test("campaign stops when a post-delivery durable checkpoint fails", async () => {
  const previous = {
    account: process.env.CF_ACCOUNT_ID,
    database: process.env.CF_D1_DATABASE_ID,
    token: process.env.CF_API_TOKEN,
    fetch: globalThis.fetch,
  };
  process.env.CF_ACCOUNT_ID = "account";
  process.env.CF_D1_DATABASE_ID = "database";
  process.env.CF_API_TOKEN = "test-token";
  let queryCount = 0;
  globalThis.fetch = async () => {
    queryCount++;
    if (queryCount >= 4) {
      return { ok: false, status: 503, statusText: "Unavailable", json: async () => ({ success: false, errors: [{ message: "simulated D1 outage" }] }) };
    }
    return { ok: true, status: 200, json: async () => ({ success: true, result: [{ results: [], meta: { changes: 1 } }] }) };
  };
  const sessionId = "tg_90001";
  const { ctx } = makeContext();
  ctx.sessionId = sessionId;
  ctx.createOrGetSession = async () => {
    const session = await makeContext().ctx.createOrGetSession();
    session.sock.ev = { on() {} };
    return session;
  };
  try {
    await promo.handlePromoRoute("/campaign/start", {
      targets: ["2348012345678@s.whatsapp.net"],
      text: "Checkpoint test",
      minDelayMs: 3000,
      maxDelayMs: 3000,
    }, ctx);
    for (let attempt = 0; attempt < 50; attempt++) {
      const snapshot = await promo.handlePromoRoute("/campaign/status", {}, ctx);
      if (snapshot.status === "checkpoint_failed") {
        assert.equal(snapshot.uncertainRecipient, "2348012345678@s.whatsapp.net");
        assert.match(snapshot.lastError || promo.getCampaignSnapshot(sessionId).lastError || "", /checkpoint could not be saved/);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail("Campaign did not stop after the simulated D1 checkpoint failure.");
  } finally {
    globalThis.fetch = previous.fetch;
    for (const [key, value] of [["CF_ACCOUNT_ID", previous.account], ["CF_D1_DATABASE_ID", previous.database], ["CF_API_TOKEN", previous.token]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test.after(async () => {
  await fs.rm(tempRoot, { recursive: true, force: true });
});
