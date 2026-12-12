const formatBytes = (value) => {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes < 0) return "unknown";
  if (bytes < 1024) return bytes + " B";
  const units = ["KB", "MB", "GB"];
  let size = bytes / 1024;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return size.toFixed(1) + " " + units[index];
};

const formatDuration = (seconds) => {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  return [hours + "h", minutes + "m", secs + "s"].join(" ");
};

export function buildRuntimeHealthReport({ sessions, engine, uptimeSeconds, memoryUsage } = {}) {
  const entries = sessions && typeof sessions.values === "function" ? [...sessions.values()] : [];
  const connected = entries.filter((entry) => entry?.status === "connected" && Boolean(entry?.sock?.user));
  const socketReady = connected.filter((entry) => entry.sock?.ws?.isOpen === true || entry.sock?.ws?.readyState === 1);
  const commands = typeof engine?.uniqueCommands === "function" ? engine.uniqueCommands() : [];
  const detectors = typeof engine?.activeDetectors === "function" ? engine.activeDetectors() : [];
  const pluginsLoaded = Array.isArray(engine?.modules) && engine.modules.length > 0;
  const checks = [
    { label: "WhatsApp session registry available", ok: Boolean(sessions && typeof sessions.values === "function") },
    { label: "At least one WhatsApp session connected", ok: connected.length > 0 },
    { label: "At least one WhatsApp socket ready", ok: socketReady.length > 0 },
    { label: "Plugin engine has loaded modules", ok: pluginsLoaded },
    { label: "Active command registry available", ok: commands.length > 0 },
  ];
  const warnings = checks.filter((item) => !item.ok).length;
  return {
    overall: warnings === 0 ? "healthy" : warnings <= 2 ? "degraded" : "attention",
    sessions: { total: entries.length, connected: connected.length, socketReady: socketReady.length },
    plugins: { loaded: pluginsLoaded, modules: Array.isArray(engine?.modules) ? engine.modules.length : 0, commands: commands.length, detectors: detectors.length },
    process: {
      uptime: formatDuration(uptimeSeconds),
      rss: formatBytes(memoryUsage?.rss),
      heapUsed: formatBytes(memoryUsage?.heapUsed),
    },
    checks,
    generatedAt: new Date().toISOString(),
  };
}

export { formatBytes, formatDuration };
