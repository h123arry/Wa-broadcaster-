# WA Broadcaster

WhatsApp automation with a private Telegram control centre.

## Current architecture

- WhatsApp connection: Baileys multi-file sessions, stored locally under `wa_sessions/`.
- Telegram controller: private-chat pairing, session status, group listing, and invited-group join queue.
- WhatsApp command prefix: `!`.
- Plugin engine: loads command plugins from `src/plugins/` and builds the menu from the real registered commands.

The long-term target is a modular library of 400 useful features. The menu reports the actual active command count; it does not pretend unfinished features are implemented.

## Run

Requires Node.js 20 or newer.

1. Create a Telegram bot with BotFather and copy its token.
2. Copy `.env.example` to `.env` and set `TELEGRAM_BOT_TOKEN`.
3. Install dependencies with `npm install`.
4. Start with `npm start`.
5. Open your Telegram bot in a **private chat** and send `/start`.
6. Choose **Pair WhatsApp**, enter your number with country code, then enter the returned code in WhatsApp → Linked devices → Link a device → Link with phone number.

No website is required for pairing.

## Telegram control centre additions

The Telegram private-chat controller registers a native Bot API command menu (the bottom-left Menu button) with only implemented commands. \`/dashboard\` shows live session counts, the requesting user's WhatsApp connection, their group count, and active WhatsApp command count. \`/link\` saves validated WhatsApp invite URLs to a per-Telegram-user JSON vault, \`/vault\` lists saved links, and \`/canceljoin\` or \`/canceljob\` stops the user's active invite-join queue after its current attempt. Vault links are deduplicated by invite code and marked \`unverified\` until checked; saving a link does not join it.

## Environment

- `TELEGRAM_BOT_TOKEN`: required to enable Telegram control.
- `TELEGRAM_OWNER_IDS`: optional comma-separated Telegram numeric IDs reserved for future global-owner controls.
- `TG_BRIDGE_PORT`: optional local bridge port (default 3099).
- `TG_BRIDGE_KEY`: optional secret for local bridge requests. If omitted, a random per-process key is generated.
- `DASHBOARD_PASSWORD`: required password for the browser control centre at `/`. The browser receives a secure, HTTP-only session cookie after sign-in; never commit this value.

## Telegram controls

- Pair WhatsApp
- Connection status
- List groups on the paired account
- Submit up to 200 invited WhatsApp group links for a confirmed, paced join queue
- Browse the active WhatsApp command count
- Disconnect the current user's own WhatsApp session

Each Telegram user is assigned a separate WhatsApp session. The bot accepts control messages only in private Telegram chats. Pairing codes are sensitive: never forward or share them.

## Safety and deployment notes

- Never commit `.env`, `wa_sessions/`, `sessions/`, logs, or runtime configuration.
- Use only group invitation links you are authorized to join.
- Do not use the bot for unsolicited bulk messaging, scraping, or spam. Respect group rules and WhatsApp limits.
- Before deployment, review repository history for accidentally committed WhatsApp session files. Removing a file from the latest commit does not erase it from Git history; revoke the linked WhatsApp device and rotate the session first.
- Configure the Telegram token as a deployment secret, not in source code.


## Telegram WhatsApp control centre

The private Telegram bot can control the currently selected WhatsApp section:

- `/sessions`, `/section <name>`, `/pair`, `/status`, `/groups`
- `/statuspost`: publish text or a photo/video as the normal WhatsApp Status. Attach media in Telegram after starting the command.
- `/groupstatus`: select a group you belong to, then publish a text/photo/video Group Status V2. It does not fall back to a normal group chat message.
- `/message`: send one confirmed private message to a manually entered phone number.
- `/inbox on` and `/inbox off`: opt in/out of forwarding incoming one-to-one WhatsApp messages to Telegram. Group messages are not forwarded. Replies use the same WhatsApp section that received the message.
- `/campaign` or `/gcast`: send to an explicit, confirmed list of recipients (maximum 200).
- `/delay <min-seconds> <max-seconds>`: set a campaign delay (4–120 seconds).
- `/schedule <minutes>`: schedule an explicitly addressed campaign (1 minute to 30 days).
- `/cscheduled`, `/ccancel <schedule-id>`, `/cretry`, `/cstatus`, `/cpause`, `/cresume`, `/cstop`: scheduled jobs and campaign controls.

Campaigns never select every group or scrape contacts automatically. Only send promotional content to recipients who have opted in. Scheduled campaigns are persisted in `data/scheduled-campaigns.json`; persistent storage on the hosting service is required for schedules to survive a service replacement or ephemeral filesystem reset.
