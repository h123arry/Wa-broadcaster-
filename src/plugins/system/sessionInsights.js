import { isConfiguredOwner } from "../../expansionStore.js";
export default {
  name: "session-insights",
  category: "system",
  description: "Detailed WhatsApp account and connection diagnostics",
  commands: [
    {
      name: "accountinfo",
      aliases: ["waaccount"],
      desc: "Show the current WhatsApp account and connection details",
      run: async ({ sock, jid, sender, sessionId, session, sessions }) => {
        if (!isConfiguredOwner(sender)) return sock.sendMessage(jid, { text: "Account diagnostics are available inside your private VOID SPAM web workspace." });
        const current = session || sessions?.get?.(sessionId || "default");
        const user = current?.sock?.user || sock?.user || null;
        const status = current?.status || "unknown";
        const phone = String(user?.id || "").split("@")[0].split(":")[0];
        const rows = [
          "📱 WHATSAPP ACCOUNT",
          "• Session: " + (sessionId || current?.id || "default"),
          "• Connection: " + status,
          "• Account: " + (phone ? "+" + phone : "Not available"),
          "• Name: " + (user?.name || "Not available"),
          "• Last disconnect code: " + (current?.lastDisconnectCode ?? "None recorded"),
          "• Pairing in progress: " + (current?.pairingInFlight ? "Yes" : "No"),
          "• Loaded sessions: " + (sessions?.size ?? 0),
        ];
        return sock.sendMessage(jid, { text: rows.join("\n") });
      },
    },
    {
      name: "connectioncheck",
      aliases: ["wacheck"],
      desc: "Check WhatsApp socket readiness and session state",
      run: async ({ sock, jid, sender, sessionId, session, sessions }) => {
        if (!isConfiguredOwner(sender)) return sock.sendMessage(jid, { text: "Connection diagnostics are available inside your private VOID SPAM web workspace." });
        const current = session || sessions?.get?.(sessionId || "default");
        const socketReady = Boolean(current?.sock?.user && (current.sock.ws?.isOpen === true || current.sock.ws?.readyState === 1));
        const status = current?.status || "not_loaded";
        return sock.sendMessage(jid, { text: [
          "🔎 CONNECTION CHECK",
          "• Session: " + (sessionId || current?.id || "default"),
          "• Reported state: " + status,
          "• Socket ready: " + (socketReady ? "Yes" : "No"),
          "• Account authenticated: " + (current?.sock?.user ? "Yes" : "No"),
          "• Recommendation: " + (socketReady ? "Connection looks healthy." : "Open the Telegram control centre or use the pairing flow to reconnect."),
        ].join("\n") });
      },
    },
  ],
};
