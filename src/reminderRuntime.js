let sessionsRef = null;
export function registerWhatsAppSessions(sessions) { sessionsRef = sessions; }
export function getWhatsAppSessions() { return sessionsRef; }
