# WA Broadcaster

WhatsApp automation with a private Telegram control centre.

## Current architecture

- WhatsApp connection: Baileys multi-file sessions, stored locally under `wa_sessions/`.
- Telegram controller: private-chat pairing, session status, group listing, and invited-group join queue.
- WhatsApp command prefix: `!`.
- Plugin engine: loads command plugins from `src/plugins/` and builds the menu from the real registered commands.

The long-term target is a modular library of 400 useful features. The menu reports the actual active command count; it does not pretend unfinished features are implemented.

## VOID SPAM web workspace

The private dashboard at `/` is an installable Progressive Web App (PWA). It keeps the existing `DASHBOARD_PASSWORD` login and provides:

- A global active WhatsApp session switcher and session creation / disconnect controls.
- Direct WhatsApp pairing from the browser.
- On-demand image, video, audio, sticker and PDF previews in the inbox, downloaded from the linked WhatsApp session only when requested.
- Live contact/group presence indicators for online, typing and recording states while a conversation is open; presence is transient and cleared on disconnect.
- Per-account contact favorites, private notes and labels stored in D1.
- Admin-only group subject/description updates and participant add, remove, promote and demote controls with server-side admin verification.
- Inbox-first app mode after login, compact mobile bottom navigation, safe-area spacing, Enter-to-send with Shift+Enter for new lines, scroll-position preservation, and playback-safe live refresh. The chat-mode navigation prioritizes Chats, Contacts, Groups, Status and More; administrative controls remain available under More.
- Per-chat unread message counts derived from incoming messages that have not been marked read.
- Recent inbox history and per-session chat organization (pin, archive, unread) backed by the existing Cloudflare D1 state store when configured.
- Native WhatsApp message forwarding for live messages still available in the linked session's bounded memory window; older restored previews remain readable but cannot be forwarded without the original WhatsApp payload.
- Group inventory, search, group metadata, participant roles, and an explicit invitation-link join flow.
- A live inbox for messages observed while the selected WhatsApp session is running, with conversation search, quoted replies, quick reactions, direct private conversations, and group replies. Send supported photos, MP4 video, audio and PDF attachments. Group mentions can be inserted from the verified participant list; the server checks membership before sending.
- A WhatsApp Status composer for text, photo and MP4 video updates to an explicitly selected audience of up to 100 contacts. Baileys delivery must be verified on the linked phone; the web app does not claim that a successful send call guarantees status distribution.
- Everyday chat controls: edit your own recent text messages, delete your own messages for everyone within the supported window, view WhatsApp sent/delivered/read/played acknowledgements when supplied by the linked session, and optionally mark a conversation read when you open it. Group conversations also summarize participant delivery/read receipts when WhatsApp supplies them; the web app does not expose individual receipt identities.
- Browser-recorded audio messages (OGG/Opus recordings are sent as WhatsApp push-to-talk voice notes; browsers that only record WebM send a regular audio attachment), group polls, a searchable contacts view, and direct one-tap conversations from group participants. The composer also sends typing and recording presence to the active chat. Contact availability depends on what the linked WhatsApp session shares; this is not a separate phone address-book sync.
- A searchable command library sourced from the real installed plugin engine. Running a command sends its reply to the selected WhatsApp account's own chat.
- A Telegram bot status panel that checks the configured bot and fetches its live Bot API command menu.
- An owner-only Telegram command console that executes the existing bot controller's commands, renders replies and inline confirmation buttons, and accepts image/video attachments up to 15 MB.
- An offline-cached app shell and browser install support. API operations still require a live connection.

The inbox keeps a bounded set of recent message previews (up to 300 per WhatsApp session). When the Cloudflare D1 durable-state variables are configured, these previews are restored after Render restarts and updated as new messages arrive. Persisted history contains text/previews and basic message metadata only; raw WhatsApp message payloads and media are not stored. Without D1 configuration, the inbox falls back to process memory and recent history is cleared when the Render process restarts. Full historical WhatsApp device sync is intentionally not enabled.

The Telegram panel integrates the existing Telegram **bot controller**. It does not sign in as a personal Telegram user or mirror a personal Telegram account's private chats and groups. Telegram Bot API access is limited to the bot's available updates, commands, and chats in which the bot is present and authorized.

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

### Cloudflare D1 durable recovery (Render)

D1 is used to persist campaign schedules, campaign checkpoints, Telegram join queues, and per-user session selections across Render restarts. The application creates the `bot_state` table automatically on its first D1 read or write; no manual SQL migration is required.

Set these three variables on the Render service:

- `CF_ACCOUNT_ID`: your Cloudflare account ID. In the Cloudflare dashboard, open the account and copy the Account ID from the account overview.
- `CF_D1_DATABASE_ID`: the database UUID. Open **Workers & Pages → D1 SQL Databases**, select the database created for VOID SPAM, and copy its Database ID.
- `CF_API_TOKEN`: a Cloudflare API token with **Account → D1 → Edit (D1:Edit)** permission, scoped to the account that owns the database. Do not use the Global API Key. Keep the token private and never commit it.

Useful links:
- Cloudflare API Tokens: https://dash.cloudflare.com/profile/api-tokens
- Cloudflare dashboard: https://dash.cloudflare.com/
- Render service environment variables: https://dashboard.render.com/web/srv-dcbc1b97lnhs73e9lk50/env

After saving all three variables, Render will deploy the service. Check the deploy logs for the D1 initialization and restore messages. A campaign or join job should only be described as durably recoverable after a restart test confirms its state is restored. The application will report exactly which D1 variable is missing when configuration is incomplete.


## Telegram controls

- Pair WhatsApp
- Connection status
- List groups on the paired account
- Submit up to 200 invited WhatsApp group links for a confirmed, paced join queue
- Browse the active WhatsApp command count and open the seven-area expansion tools shortcut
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

Campaigns never select every group or scrape contacts automatically. Only send promotional content to recipients who have opted in. Scheduled campaigns are persisted in Cloudflare D1 when configured; otherwise the service falls back to a local JSON file, which may not survive a Render restart or replacement.


## Expansion modules

The bot now includes integrated expansion modules and the first Phase 2 capabilities:

- **Advanced Control Centre:** `!health`, `!sessions`, `!features`, and owner-only `!feature <plugin-id> on|off`.
- **Campaign Intelligence:** `!campaignpreview`, `!campaignscore`, `!campaignvalidate`, `!campaignreport`, `!campaignguide`, and owner-only `!campaigndraft`. AI drafts are not sent automatically and must be reviewed for factual accuracy and consent before use.
- **AI Automation:** `!ask <question>` with optional OpenAI-compatible provider settings; `!aiclear` clears the sender's saved context. AI auto-replies require both owner enablement (`!autopilot on`) and each contact's explicit `!aioptin`; contacts can withdraw with `!aioptout`. Without provider settings, the rest of the bot remains fully usable.
- **Group Intelligence:** `!groupguard` plus non-destructive suspicious-link and rapid-message-burst alerts. No automatic member removal is enabled.
- **Automation Studio:** `!workflow list`, `!workflow add <keyword> | <reply>`, `!workflow pause <id>`, `!workflow resume <id>`, and `!workflow delete <id>`. Workflows are session-scoped, run only in private chats, and apply a 15-minute per-contact cooldown.
- **Media Studio:** `!mediahealth` checks FFmpeg availability and `!mediahelp` lists the existing media tools.
- **Security & Intelligence:** `!security`, `!ownercheck`, and owner-only `!audit`. Feature toggles, workflow changes, AI campaign drafts and CRM changes are written to the audit history.
- **Business CRM:** owner-only `!lead add Name | contact | source`, `!lead stage <id> <new|qualified|proposal|won|lost>`, `!lead note <id> | note`, `!leads`, and `!crmreport` for stage conversion and lead-source summaries. Lead records are isolated by WhatsApp owner and session.

## Campaign Studio

The private Telegram controller includes a consent-aware promotion workspace:

- `/audienceadd` imports one contact per line using `phone | name | tag1,tag2 | yes | consent source`. Only import recipients who explicitly opted in to the relevant promotion category.
- `/audience` shows audience totals and per-tag eligibility; `/audience <tag>` prepares a segment for review. Use `/audiencesearch <term>` to find a record and `/audienceremove <phone>` to remove it.
- `/audienceschedule <minutes> <daily|weekly|monthly> <tag>` schedules a recurring text campaign for an eligible segment. Every run rechecks opt-outs and the seven-day per-contact frequency cap.
- `/templateadd` saves reusable copy; `/templates`, `/templateuse <name>`, and `/templatedelete <name>` manage it. Use `{name}` for contact personalization and `{one|two}` for simple spintax.
- `/analytics` summarizes campaign history and audience health.
- `/cqueue` lists waiting jobs; `/cstartqueue` manually starts the next job after a delivery warning. Confirmed campaigns automatically start the next queued text job after a clean completion. The queue holds up to 20 waiting jobs per WhatsApp session.
- `/gcast` supports a confirmed immediate text, image, or video campaign using an explicit recipient list. Telegram media uploads are limited to 15 MB.
- `/schedule <minutes>` schedules a one-time explicit-recipient text campaign. Recurring sends require a consent-managed segment through `/audienceschedule <minutes> <daily|weekly|monthly> <tag>`. Media campaigns are immediate-only because uploaded media is held in process memory rather than durable object storage.
- `/optout <phone-or-jid>` suppresses a recipient immediately; `/optin <phone-or-jid> | <renewed consent source>` removes that suppression only after a renewed-consent source is recorded.

Audience, template, workflow, AI context, per-contact AI consent, CRM lead and audit records use the Cloudflare D1 durable-state adapter when `CF_ACCOUNT_ID`, `CF_D1_DATABASE_ID`, and `CF_API_TOKEN` are configured. Without those values, the studio reports volatile in-memory storage; it does not claim restart-safe persistence. Audience resolution excludes opted-out contacts and contacts messaged within the configured cooldown. The campaign worker rechecks opt-outs immediately before delivery.

### Optional environment settings

- `BOT_OWNER_JIDS`: comma-separated WhatsApp JIDs allowed to manage feature toggles, workflows, and audit history.
- `AI_API_URL`, `AI_API_KEY`, `AI_MODEL`: optional OpenAI-compatible chat-completions endpoint and credentials.
- `BOT_DATA_DIR`: private runtime directory for workflow state, AI context and audit history (default `./data`).

Runtime expansion data is written with restrictive file permissions and atomic replacement. Do not commit `data/`, `wa_sessions/`, `auth_session/`, API keys, pairing codes, or Telegram tokens. An ignore rule does not remove credentials or personal data already present in Git history; those require separate credential rotation and history cleanup.


## Account authentication foundation (not enabled yet)

The account-authentication groundwork is being added separately from the current shared dashboard login. `src/accountAuth.js` provides Cloudflare D1-backed account records, unique email/username constraints, scrypt password hashing, hashed opaque session tokens, persistent sessions, and profile-name updates.

This module is not wired into the live dashboard yet. The existing `DASHBOARD_PASSWORD` login remains active until the full multi-user migration is complete. Do not enable public registration or replace the current login by setting environment variables alone.

Before account registration is exposed, the application must enforce ownership checks for every WhatsApp session and every Telegram/browser operation, move browser WhatsApp credentials into per-user namespaces, isolate inbox history and campaign data by account, and add account recovery/email verification and profile-image storage. Profile image uploads require a private, validated Cloudflare R2 flow; arbitrary avatar URLs are not accepted by this foundation. Existing owner sessions must be migrated deliberately without deleting or overwriting their WhatsApp credentials.


## Multi-account web workspace (release work in progress)

The web workspace now has a separate account-authentication path backed by Cloudflare D1:

- Email/password registration and sign-in.
- Scrypt password hashes; plaintext passwords are never stored.
- Persistent opaque session tokens stored as SHA-256 digests in D1.
- Editable username and display name, plus password change.
- Per-account WhatsApp workspace records. A browser account can only list and operate WhatsApp sessions registered to that account; Telegram-owned sessions and the owner Telegram command console are not exposed to normal web accounts.
- Profile picture uploads validate JPG/PNG/WebP signatures and store objects in a dedicated Cloudflare R2 bucket.

The legacy owner dashboard-password login remains available for service administration. New account authentication requires the existing D1 variables above. Profile picture uploads additionally require a dedicated R2 bucket and these environment variables: `R2_ACCOUNT_ID`, `R2_BUCKET_NAME`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, and `R2_PUBLIC_BASE_URL`. Create an R2 API token scoped only to the dedicated VOID SPAM avatar bucket. Do not reuse the NEXORA media bucket or commit any credentials.

**Release limitation:** payment/subscription enforcement, email verification and account recovery still need to be completed before this can be distributed as a paid public service. Do not advertise paid account access as enabled until those flows and the account-isolation tests have passed. The account workspace migration is not a reason to delete or rename the existing owner's WhatsApp session directory.


## Paid account access

The web account flow includes a Paystack checkout and verification path. A successful verified payment grants 30 days of access. The server verifies transaction status, amount, currency and account email before updating the D1 entitlement; the signed Paystack webhook is also supported. The web API returns HTTP 402 for workspace operations when an account has no active entitlement.

Before enabling distribution, configure:

- `PAYSTACK_SECRET_KEY`: Paystack secret key stored only in Render environment variables.
- `VOID_SPAM_MONTHLY_PRICE_KOBO`: monthly price in kobo (for example, NGN 1,500 is `150000`).
- `PUBLIC_APP_URL`: the public HTTPS app URL used as the Paystack callback.
- A Paystack webhook pointing to `https://YOUR-APP-DOMAIN/billing/webhook`, with the same secret key configured in Render.

The first billing release is a 30-day prepaid access period, not an auto-renewing subscription. The owner must choose the actual price before opening checkout to customers. Do not publish a price or accept real payments until the live Paystack account, webhook, refund/support process and test-mode flow have been verified. Telegram users are still on the existing separate bot access path; account/payment linking and paid-entitlement enforcement for Telegram must be completed before charging for Telegram access.


### Telegram paid access

The Telegram controller supports member self-service checkout using `/subscribe` and `/plan`. Members provide an email, receive a Paystack checkout link, and gain 30 days of Telegram access only after the signed webhook verifies the matching transaction. The configured `TELEGRAM_OWNER_IDS` remain exempt from member billing and retain owner-only controls. Other Telegram users must have an active D1 entitlement to use WhatsApp pairing, campaigns, group and messaging commands.

The web app and Telegram bot can share one paid membership when the user links them. In the web app, open Account → Telegram and generate a one-time code; in Telegram, send `/link CODE`. A successful payment through either linked channel unlocks both for the same 30-day period. Unlinked Telegram users can still purchase Telegram-only access. The same Paystack key and monthly price configuration are used for both.


### Email verification and account recovery

Web accounts must verify their email before sign-in. Verification links expire after 24 hours. Password-reset links expire after 30 minutes and revoke existing sessions when used. Transactional email is sent through Resend. Configure `RESEND_API_KEY`, a verified sender in `EMAIL_FROM`, and `PUBLIC_APP_URL` in the Render service environment before enabling registration. The API returns a generic response for password-reset requests so it does not reveal whether an email is registered.

Web accounts can create up to three WhatsApp workspaces by default. Set `VOID_SPAM_MAX_SESSIONS` to a value from 1 to 10 to change the service limit; the default workspace counts toward the limit.
