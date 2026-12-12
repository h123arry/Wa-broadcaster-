# Security incident response and repository hygiene

## Immediate action required

This repository history has included WhatsApp authentication-session material and local contact/runtime exports. Treat any authentication material that was ever committed as exposed, even if a later commit deletes it.

1. On every WhatsApp account represented by a committed session, open WhatsApp → Linked devices and log out the linked device. Pair again only after the repository is cleaned.
2. Rotate any bot/API credentials that may have been stored in the repository or logs. Keep them only in the hosting provider's secret/environment-variable manager.
3. Remove the exposed files from Git history with a coordinated history rewrite after preserving any required business data securely outside Git. A normal delete commit or .gitignore does not erase old Git objects.
4. Force-push the cleaned history only after coordinating collaborators and updating deployment checkout state.
5. Review repository access, deployment logs, backups, and downloaded archives for copies of the exposed data.

## Never commit

- WhatsApp multi-file auth/session directories
- Telegram bot tokens, bridge keys, dashboard passwords, or .env files
- Contacts, address books, VCF exports, message archives, or personal identifiers
- Runtime campaign state, queue state, logs, caches, or generated media
- Private keys, cookies, pairing codes, or API credentials

Use .env.example with placeholders only. Store production secrets in the deployment platform's secret manager. Restrict access to operational exports and encrypt backups at rest.

## Messaging safeguards

- Use explicit recipient lists and obtain consent before promotional messages.
- Keep per-user session boundaries and private Telegram chat restrictions.
- Require preview/confirmation for externally visible actions.
- Keep rate limits conservative and honor platform rules and recipient opt-outs.
