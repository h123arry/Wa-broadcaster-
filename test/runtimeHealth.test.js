import test from "node:test";
import assert from "node:assert/strict";
import { buildRuntimeHealthReport, formatBytes, formatDuration } from "../src/runtimeHealth.js";

test("runtime health reports healthy connected sessions and loaded plugins", () => {
  const report = buildRuntimeHealthReport({
    sessions: new Map([["main", { status: "connected", sock: { user: { id: "1" }, ws: { isOpen: true } } }]]),
    engine: { modules: [{ pluginId: "core" }], uniqueCommands: () => [{ name: "help" }], activeDetectors: () => [] },
    uptimeSeconds: 3661,
    memoryUsage: { rss: 1024 * 1024, heapUsed: 512 * 1024 },
  });
  assert.equal(report.overall, "healthy");
  assert.equal(report.sessions.socketReady, 1);
  assert.equal(report.plugins.commands, 1);
  assert.equal(report.process.uptime, "1h 1m 1s");
});

test("runtime health degrades cleanly when no WhatsApp session is connected", () => {
  const report = buildRuntimeHealthReport({
    sessions: new Map(),
    engine: { modules: [], uniqueCommands: () => [], activeDetectors: () => [] },
    uptimeSeconds: 0,
    memoryUsage: {},
  });
  assert.equal(report.overall, "attention");
  assert.equal(report.sessions.connected, 0);
  assert.ok(report.checks.some((item) => !item.ok));
});

test("formatters handle common and invalid values", () => {
  assert.equal(formatBytes(1024), "1.0 KB");
  assert.equal(formatBytes(NaN), "unknown");
  assert.equal(formatDuration(59), "0h 0m 59s");
});
