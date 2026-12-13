import asyncio
import json
import os
import re
import aiohttp
from aiogram import Bot, Dispatcher, F
from aiogram.filters import Command
from aiogram.types import Message, ReplyKeyboardMarkup, KeyboardButton

BOT_TOKEN = os.getenv("TG_BOT_TOKEN", "").strip()
BRIDGE_URL = os.getenv("TG_BRIDGE_URL", "http://127.0.0.1:3099")
BRIDGE_KEY = os.getenv("TG_BRIDGE_KEY", "").strip()
UPLOAD_DIR = os.path.expanduser("~/wa-broadcaster/tg_uploads")
STATE_FILE = os.path.expanduser("~/wa-broadcaster/tg_uploads/user_state.json")

os.makedirs(UPLOAD_DIR, exist_ok=True)

if not BOT_TOKEN:
    raise RuntimeError("TG_BOT_TOKEN must be configured in the environment; hard-coded bot tokens are not allowed.")

bot = Bot(token=BOT_TOKEN)
dp = Dispatcher()

user_sessions: dict[str, str] = {}
last_upload: dict[str, dict] = {}

if os.path.exists(STATE_FILE):
    try:
        saved = json.load(open(STATE_FILE, "r", encoding="utf-8"))
        user_sessions = saved.get("sessions", {})
        last_upload = saved.get("uploads", {})
    except Exception:
        pass

def save_state():
    with open(STATE_FILE, "w", encoding="utf-8") as f:
        json.dump({"sessions": user_sessions, "uploads": last_upload}, f, indent=2)

def get_session_id(user_id: int) -> str:
    sid = user_sessions.get(str(user_id))
    if not sid:
        sid = f"tg_{user_id}"
        user_sessions[str(user_id)] = sid
        save_state()
    return sid

def extract_contacts_and_links(text: str):
    links = sorted(set(re.findall(r"https?://chat\.whatsapp\.com/[A-Za-z0-9]+", text)))
    phones = []
    for m in re.findall(r"(?:TEL[^:\n]*:|wa\.me/|\+?)([1-9][0-9]{7,14})", text):
        if m not in phones:
            phones.append(m)
    return links, phones

menu_kb = ReplyKeyboardMarkup(
    keyboard=[
        [KeyboardButton(text="Pair WA"), KeyboardButton(text="WA Status")],
        [KeyboardButton(text="WA Groups"), KeyboardButton(text="Join Manager")],
        [KeyboardButton(text="Broadcast Reply"), KeyboardButton(text="Run Bot Cmd")],
        [KeyboardButton(text="Sessions"), KeyboardButton(text="Last File")],
        [KeyboardButton(text="Reload Plugins"), KeyboardButton(text="Reset Session")],
    ],
    resize_keyboard=True,
)

async def post_bridge(path: str, payload: dict | None = None) -> dict:
    if not BRIDGE_KEY:
        raise RuntimeError("TG_BRIDGE_KEY must be configured in the environment.")
    headers = {"x-bridge-key": BRIDGE_KEY, "Content-Type": "application/json"}
    async with aiohttp.ClientSession() as session:
        async with session.post(f"{BRIDGE_URL}{path}", json=payload or {}, headers=headers, timeout=60) as resp:
            return await resp.json()

@dp.message(Command("start", "menu"))
async def cmd_start(message: Message):
    sid = get_session_id(message.from_user.id)
    await message.answer(
        f"Active WA Session: {sid}\n\n"
        "• Tap 'Pair WA' and reply with your phone number (e.g. 2347076081998) to get a pairing code.\n"
        "• Upload .vcf, .txt, .html, or .py files to scan links and contacts.\n"
        "• Reply to 'Join Manager' with links or reply 'from_file' to join links from your last file.\n"
        "• Reply to 'Broadcast Reply' with: <jid_or_all_groups> | <message>\n"
        "• Reply to 'Run Bot Cmd' with: <target_jid> | <!command args>",
        reply_markup=menu_kb,
    )

@dp.message(Command("pair"))
async def cmd_pair_direct(message: Message):
    sid = get_session_id(message.from_user.id)
    parts = (message.text or "").split(maxsplit=1)
    if len(parts) < 2:
        await message.answer("Usage: /pair 2347076081998")
        return
    await message.answer(f"Requesting pairing code for {parts[1].strip()} (session: {sid})...")
    res = await post_bridge("/pair", {"sessionId": sid, "phone": parts[1].strip()})
    if res.get("ok"):
        await message.answer(
            f"Pairing Code for +{res.get('phone')}:\n\n{res.get('code')}\n\n"
            "Enter this code in WhatsApp -> Linked Devices -> Link with phone number."
        )
    else:
        await message.answer(f"Pairing error: {res.get('error')}")

@dp.message(F.text == "Pair WA")
async def on_pair_prompt(message: Message):
    sid = get_session_id(message.from_user.id)
    await message.answer(
        f"Pair WA ({sid}): Reply to this message with your full WhatsApp number (country code + digits, no +), e.g. 2347076081998."
    )

@dp.message(F.text == "WA Status")
async def on_status(message: Message):
    sid = get_session_id(message.from_user.id)
    data = await post_bridge("/status", {"sessionId": sid})
    await message.answer(
        f"Session: {sid}\n"
        f"State: {data.get('status')}\n"
        f"Connected: {data.get('connected')}\n"
        f"Groups: {data.get('groupCount', 0)}\n"
        f"Commands: {data.get('commands', 0)}\n"
        f"Last Disconnect: {data.get('lastDisconnectCode')}"
    )

@dp.message(F.text == "WA Groups")
async def on_groups(message: Message):
    sid = get_session_id(message.from_user.id)
    data = await post_bridge("/groups", {"sessionId": sid})
    groups = data.get("groups", [])[:30]
    if not groups:
        await message.answer("No groups found or session not connected.")
        return
    await message.answer("\n".join(f"{g['subject']} ({g['size']}) -> {g['id']}" for g in groups))

@dp.message(F.text == "Join Manager")
async def on_join_prompt(message: Message):
    await message.answer(
        "Join Manager: Reply to this message with WhatsApp invite links (https://chat.whatsapp.com/...) or reply 'from_file' to use links from your uploaded file."
    )

@dp.message(F.text == "Broadcast Reply")
async def on_broadcast_prompt(message: Message):
    await message.answer(
        "Broadcast Reply: Reply to this message with:\n"
        "<group_jid> | <message>\n"
        "Or use ALL_GROUPS | <message> to broadcast across all participating groups."
    )

@dp.message(F.text == "Run Bot Cmd")
async def on_runcmd_prompt(message: Message):
    await message.answer(
        "Run Bot Cmd: Reply to this message with:\n"
        "<chat_jid> | <!command args>"
    )

@dp.message(F.text == "Sessions")
async def on_sessions(message: Message):
    sid = get_session_id(message.from_user.id)
    data = await post_bridge("/sessions", {})
    rows = data.get("sessions", [])
    lines = [f"Current session: {sid}"]
    for s in rows:
        lines.append(f"- {s['id']}: connected={s['connected']} status={s['status']} pair={s.get('lastPairCode') or '-'}")
    await message.answer("\n".join(lines))

@dp.message(F.text == "Last File")
async def on_last_file(message: Message):
    info = last_upload.get(str(message.from_user.id))
    if not info:
        await message.answer("No file uploaded yet.")
        return
    await message.answer(
        f"File: {info['filename']} ({info['size']} bytes)\n"
        f"Invite links: {len(info['links'])}\n"
        f"Phone/VCF entries: {len(info['phones'])}"
    )

@dp.message(F.text == "Reload Plugins")
async def on_reload(message: Message):
    data = await post_bridge("/reload", {})
    await message.answer(f"Reloaded: {data.get('summary')}")

@dp.message(F.text == "Reset Session")
async def on_reset_session(message: Message):
    sid = get_session_id(message.from_user.id)
    res = await post_bridge("/logout", {"sessionId": sid})
    await message.answer(f"Session reset ({sid}): {res}")

@dp.message(F.document)
async def on_document(message: Message):
    doc = message.document
    name = os.path.basename(doc.file_name or "upload.bin")
    dest = os.path.join(UPLOAD_DIR, f"{message.from_user.id}_{name}")
    tg_file = await bot.get_file(doc.file_id)
    await bot.download_file(tg_file.file_path, destination=dest)
    raw = open(dest, "r", encoding="utf-8", errors="ignore").read()
    links, phones = extract_contacts_and_links(raw)
    last_upload[str(message.from_user.id)] = {
        "path": dest,
        "filename": name,
        "size": os.path.getsize(dest),
        "links": links,
        "phones": phones,
    }
    save_state()
    await message.answer(
        f"Saved {name} ({os.path.getsize(dest)} bytes)\n"
        f"Invite links found: {len(links)}\n"
        f"Contacts/numbers found: {len(phones)}\n"
        "Reply 'from_file' to 'Join Manager' to join detected invite links."
    )

@dp.message(F.reply_to_message)
async def on_reply(message: Message):
    sid = get_session_id(message.from_user.id)
    parent = message.reply_to_message.text or ""
    body = (message.text or "").strip()
    if not body:
        return

    if parent.startswith("Pair WA"):
        await message.answer(f"Generating pairing code for {body} on session {sid}...")
        res = await post_bridge("/pair", {"sessionId": sid, "phone": body})
        if res.get("ok"):
            await message.answer(
                f"Pairing Code for +{res.get('phone')}:\n\n{res.get('code')}\n\n"
                "Open WhatsApp -> Linked Devices -> Link with phone number and enter this code."
            )
        else:
            await message.answer(f"Pairing error: {res.get('error')}")
        return

    if parent.startswith("Join Manager"):
        if body.lower() == "from_file":
            info = last_upload.get(str(message.from_user.id)) or {}
            links = info.get("links", [])
        else:
            links, _ = extract_contacts_and_links(body)
        if not links:
            await message.answer("No WhatsApp invite links found.")
            return
        res = await post_bridge("/join-links", {"sessionId": sid, "links": links})
        joined = sum(1 for r in res.get("results", []) if r.get("status") == "joined")
        await message.answer(f"Processed {len(links)} links, joined {joined}.")
        return

    if parent.startswith("Broadcast Reply") and "|" in body:
        target_part, msg_part = body.split("|", 1)
        target_part = target_part.strip()
        msg_part = msg_part.strip()
        if target_part.upper() == "ALL_GROUPS":
            gdata = await post_bridge("/groups", {"sessionId": sid})
            jids = [g["id"] for g in gdata.get("groups", [])]
            res = await post_bridge("/broadcast", {"sessionId": sid, "targets": jids, "text": msg_part, "delayMs": 2500})
            await message.answer(f"Broadcast finished: sent {res.get('sent', 0)}/{res.get('total', 0)} groups.")
        else:
            res = await post_bridge("/send", {"sessionId": sid, "jid": target_part, "text": msg_part, "delayMs": 1500})
            await message.answer("Sent." if res.get("ok") else f"Error: {res.get('error')}")
        return

    if parent.startswith("Run Bot Cmd") and "|" in body:
        jid_part, cmd_part = body.split("|", 1)
        res = await post_bridge("/run-cmd", {"sessionId": sid, "jid": jid_part.strip(), "command": cmd_part.strip()})
        await message.answer(f"Command dispatched: handled={res.get('handled')}")

async def main():
    await dp.start_polling(bot)

if __name__ == "__main__":
    asyncio.run(main())

# === PROMO, CAMPAIGN, VCF & GROUP GROWTH EXTENSION ===
from aiogram.types import FSInputFile

promo_templates: dict[str, dict[str, str]] = {}

@dp.message(Command("promo", "help"))
async def cmd_promo_help(message: Message):
    await message.answer(
        "Promotion & Growth Commands:\n\n"
        "1) /template save <name> | <spintax text>\n"
        "   /template list  |  /template use <name>\n"
        "2) /filtergroups <keyword> [minSize]\n"
        "3) /campaign <ALL_GROUPS | FILTER:word | VCF_FILE> | <message>\n"
        "4) /cstatus  |  /cpause  |  /cresume  |  /cstop\n"
        "5) /gadmin <group_jid> | <invitelink|subject|desc|mute|unmute> | [value]\n"
        "6) /exportvcf <group_jid>  (downloads group members as .vcf)\n"
        "7) /welcome <ALL | group_jid> | <on|off> | <welcome promo text>"
    )

@dp.message(Command("template"))
async def cmd_template(message: Message):
    uid = str(message.from_user.id)
    user_tpls = promo_templates.setdefault(uid, {})
    body = (message.text or "").split(maxsplit=1)
    arg = body[1].strip() if len(body) > 1 else "list"

    if arg.startswith("save ") and "|" in arg:
        left, text = arg[5:].split("|", 1)
        name = left.strip().lower()
        user_tpls[name] = text.strip()
        await message.answer(f"Saved template '{name}'. Use /template use {name}")
        return

    if arg.startswith("use "):
        name = arg[4:].strip().lower()
        tpl = user_tpls.get(name)
        if not tpl:
            await message.answer(f"Template '{name}' not found.")
            return
        await message.answer(f"Template '{name}':\n\n{tpl}")
        return

    if not user_tpls:
        await message.answer("No saved templates. Use: /template save promo1 | {Hi|Hello} join our channel!")
        return
    await message.answer("Saved templates:\n" + "\n".join(f"- {k}: {v[:60]}" for k, v in user_tpls.items()))

@dp.message(Command("filtergroups"))
async def cmd_filter_groups(message: Message):
    sid = get_session_id(message.from_user.id)
    parts = (message.text or "").split()[1:]
    keyword = parts[0] if parts else ""
    min_size = int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else 0
    res = await post_bridge("/groups/filter", {"sessionId": sid, "keyword": keyword, "minSize": min_size})
    if not res.get("ok"):
        await message.answer(f"Error: {res.get('error')}")
        return
    groups = res.get("groups", [])[:35]
    if not groups:
        await message.answer("No matching groups found.")
        return
    lines = [f"Matched {res.get('count', 0)} groups:"]
    lines.extend(f"- {g['subject']} ({g['size']}) -> {g['id']}" for g in groups)
    await message.answer("\n".join(lines))

@dp.message(Command("campaign"))
async def cmd_campaign(message: Message):
    sid = get_session_id(message.from_user.id)
    raw = (message.text or "").split(maxsplit=1)
    if len(raw) < 2 or "|" not in raw[1]:
        await message.answer(
            "Usage:\n"
            "/campaign ALL_GROUPS | {Hey|Hello} check out our latest update!\n"
            "/campaign FILTER:crypto | Join our community!\n"
            "/campaign VCF_FILE | Hello from our team!"
        )
        return

    target_spec, msg_text = raw[1].split("|", 1)
    target_spec = target_spec.strip()
    msg_text = msg_text.strip()
    targets = []

    if target_spec.upper() == "ALL_GROUPS":
        gdata = await post_bridge("/groups", {"sessionId": sid})
        targets = [g["id"] for g in gdata.get("groups", [])]
    elif target_spec.upper().startswith("FILTER:"):
        kw = target_spec.split(":", 1)[1].strip()
        gdata = await post_bridge("/groups/filter", {"sessionId": sid, "keyword": kw})
        targets = [g["id"] for g in gdata.get("groups", [])]
    elif target_spec.upper() == "VCF_FILE":
        info = last_upload.get(str(message.from_user.id)) or {}
        phones = info.get("phones", [])
        targets = [f"{p}@s.whatsapp.net" for p in phones]
    else:
        targets = [t.strip() for t in target_spec.split(",") if t.strip()]

    if not targets:
        await message.answer("No valid targets resolved for this campaign.")
        return

    res = await post_bridge("/campaign/start", {
        "sessionId": sid,
        "targets": targets,
        "text": msg_text,
        "minDelayMs": 3000,
        "maxDelayMs": 6000,
    })
    if res.get("ok"):
        await message.answer(f"Campaign started for {res.get('total')} targets. Check progress with /cstatus.")
    else:
        await message.answer(f"Campaign error: {res.get('error')}")

@dp.message(Command("cstatus", "cpause", "cresume", "cstop"))
async def cmd_campaign_ctrl(message: Message):
    sid = get_session_id(message.from_user.id)
    cmd = (message.text or "").split()[0].lstrip("/").lower()
    route_map = {
        "cstatus": "/campaign/status",
        "cpause": "/campaign/pause",
        "cresume": "/campaign/resume",
        "cstop": "/campaign/stop",
    }
    res = await post_bridge(route_map[cmd], {"sessionId": sid})
    if not res.get("ok"):
        await message.answer(f"Error: {res.get('error')}")
        return
    if cmd == "cstatus":
        await message.answer(
            f"Campaign ({sid})\n"
            f"Status: {res.get('status')}\n"
            f"Sent: {res.get('sent')}/{res.get('total')}\n"
            f"Failed: {res.get('failed')}\n"
            f"Remaining: {res.get('remaining')}"
        )
    else:
        await message.answer(f"Campaign state: {res.get('status')}")

@dp.message(Command("gadmin"))
async def cmd_group_admin(message: Message):
    sid = get_session_id(message.from_user.id)
    raw = (message.text or "").split(maxsplit=1)
    if len(raw) < 2 or "|" not in raw[1]:
        await message.answer("Usage: /gadmin <group_jid> | <invitelink|subject|desc|mute|unmute> | [value]")
        return
    parts = [p.strip() for p in raw[1].split("|")]
    group_jid = parts[0]
    action = parts[1].lower()
    value = parts[2] if len(parts) > 2 else ""
    res = await post_bridge("/group/admin", {"sessionId": sid, "groupJid": group_jid, "action": action, "value": value})
    await message.answer(f"Group Admin Result: {res}")

@dp.message(Command("exportvcf"))
async def cmd_export_vcf(message: Message):
    sid = get_session_id(message.from_user.id)
    parts = (message.text or "").split(maxsplit=1)
    if len(parts) < 2:
        await message.answer("Usage: /exportvcf <group_jid>")
        return
    res = await post_bridge("/group/admin", {"sessionId": sid, "groupJid": parts[1].strip(), "action": "export_vcf"})
    if not res.get("ok"):
        await message.answer(f"Export error: {res.get('error')}")
        return
    await message.answer_document(
        FSInputFile(res["filePath"]),
        caption=f"Exported {res.get('count', 0)} contacts.",
    )

@dp.message(Command("welcome"))
async def cmd_welcome_set(message: Message):
    sid = get_session_id(message.from_user.id)
    raw = (message.text or "").split(maxsplit=1)
    if len(raw) < 2 or "|" not in raw[1]:
        await message.answer("Usage: /welcome ALL | on | Welcome {user} to our community!")
        return
    parts = [p.strip() for p in raw[1].split("|", 2)]
    group_jid = parts[0]
    enabled = parts[1].lower() in ("on", "true", "1", "yes")
    text = parts[2] if len(parts) > 2 else ""
    res = await post_bridge("/welcome/set", {"sessionId": sid, "groupJid": group_jid, "enabled": enabled, "text": text})
    await message.answer(f"Auto-welcome updated: {res}")

# === CARDED MENUS, LIVE PROGRESS, GCAST ALL & GSTATUS ALL ===
from aiogram.types import InlineKeyboardMarkup, InlineKeyboardButton, CallbackQuery

active_jobs: dict[str, str] = {}

def card_main_menu(sid: str) -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(inline_keyboard=[
        [
            InlineKeyboardButton(text="🔗 Join & Files", callback_data="menu:join"),
            InlineKeyboardButton(text="📣 Gcast & Gstatus", callback_data="menu:blast"),
        ],
        [
            InlineKeyboardButton(text="👥 Groups & Admin", callback_data="menu:groups"),
            InlineKeyboardButton(text="📱 Pair & Sessions", callback_data="menu:sessions"),
        ],
        [
            InlineKeyboardButton(text="📊 Live Job Status", callback_data="job:refresh"),
            InlineKeyboardButton(text="🛑 Stop Job", callback_data="job:stop"),
        ],
    ])

def card_join_menu() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(inline_keyboard=[
        [InlineKeyboardButton(text="🚀 Join All Links in Last File", callback_data="join:lastfile")],
        [InlineKeyboardButton(text="📄 Last File Summary", callback_data="file:info")],
        [InlineKeyboardButton(text="⬅️ Back to Main Card", callback_data="menu:main")],
    ])

def card_blast_menu() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(inline_keyboard=[
        [InlineKeyboardButton(text="💬 Prompt Gcast All (Reply)", callback_data="prompt:gcast")],
        [InlineKeyboardButton(text="🟢 Prompt Gstatus All (Reply)", callback_data="prompt:gstatus")],
        [InlineKeyboardButton(text="⬅️ Back to Main Card", callback_data="menu:main")],
    ])

def card_groups_menu() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(inline_keyboard=[
        [InlineKeyboardButton(text="📋 List WA Groups", callback_data="wa:groups")],
        [InlineKeyboardButton(text="📣 Prompt Group Admin (Reply)", callback_data="prompt:gadmin")],
        [InlineKeyboardButton(text="⬅️ Back to Main Card", callback_data="menu:main")],
    ])

def card_sessions_menu() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(inline_keyboard=[
        [InlineKeyboardButton(text="📡 Session Status", callback_data="wa:status")],
        [InlineKeyboardButton(text="🔑 Prompt Pair WA (Reply)", callback_data="prompt:pair")],
        [InlineKeyboardButton(text="⬅️ Back to Main Card", callback_data="menu:main")],
    ])

def format_job_card(job: dict) -> str:
    total = max(1, int(job.get("total", 0)))
    done = int(job.get("processed", 0))
    pct = min(100, int((done / total) * 100)) if job.get("total", 0) > 0 else 0
    bar_len = 10
    filled = int((pct / 100) * bar_len)
    bar = "█" * filled + "░" * (bar_len - filled)

    header = "📥 JOIN MANAGER PROGRESS" if job.get("type") == "join" else f"📣 {str(job.get('type', 'BLAST')).upper()} PROGRESS"
    lines = [
        f"╭━━━ {header} ━━━╮",
        f"│ Session : {job.get('sessionId')}",
        f"│ State   : {str(job.get('status', '')).upper()}",
        f"│ Bar     : [{bar}] {pct}% ({done}/{job.get('total', 0)})",
        f"│ Current : {job.get('currentItem') or '-'}",
        f"│ Last OK : {job.get('lastGroupName') or '-'}",
    ]
    if job.get("type") == "join":
        lines.append(f"│ Joined  : {job.get('joined', 0)} | Failed: {job.get('failed', 0)}")
    else:
        lines.append(f"│ Sent    : {job.get('sent', 0)} | Failed: {job.get('failed', 0)}")
    lines.append("╰━━━━━━━━━━━━━━━━━━━━━━━╯")
    return "\n".join(lines)

async def watch_live_job(status_msg: Message, job_id: str, sid: str):
    active_jobs[sid] = job_id
    last_text = ""
    while True:
        res = await post_bridge("/job/status", {"jobId": job_id})
        if not res.get("ok") or not res.get("job"):
            break
        job = res["job"]
        text = format_job_card(job)
        if text != last_text:
            last_text = text
            try:
                await status_msg.edit_text(text, reply_markup=card_main_menu(sid))
            except Exception:
                pass
        if job.get("status") in ("completed", "stopped", "error"):
            break
        await asyncio.sleep(2.2)

@dp.message(Command("cards", "panel"))
async def cmd_cards(message: Message):
    sid = get_session_id(message.from_user.id)
    card_text = (
        "╭━━━ ⚡ WA CONTROLLER DECK ━━━╮\n"
        f"│ Active Session: {sid}\n"
        "│ Modes: Join All | Gcast All | Gstatus All\n"
        "│ Live Edit: Auto-updating progress cards\n"
        "╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯"
    )
    await message.answer(card_text, reply_markup=card_main_menu(sid))

@dp.message(Command("gcastall"))
async def cmd_gcast_all(message: Message):
    sid = get_session_id(message.from_user.id)
    raw = (message.text or "").split(maxsplit=1)
    if len(raw) < 2:
        await message.answer("Usage: /gcastall <text with {spintax}>  OR  /gcastall <image_url> | <caption>")
        return
    payload = {"sessionId": sid, "mode": "gcast", "delayMs": 2500}
    if "|" in raw[1]:
        img, cap = raw[1].split("|", 1)
        payload["imageUrl"] = img.strip()
        payload["caption"] = cap.strip()
    else:
        payload["text"] = raw[1].strip()
    res = await post_bridge("/blast/start", payload)
    if not res.get("ok"):
        await message.answer(f"Gcast error: {res.get('error')}")
        return
    prog_msg = await message.answer(f"Starting Gcast All across {res.get('total', 0)} groups...")
    asyncio.create_task(watch_live_job(prog_msg, res["jobId"], sid))

@dp.message(Command("gstatusall"))
async def cmd_gstatus_all(message: Message):
    sid = get_session_id(message.from_user.id)
    raw = (message.text or "").split(maxsplit=1)
    if len(raw) < 2:
        await message.answer("Usage: /gstatusall <text with {spintax}>  OR  /gstatusall <image_url> | <caption>")
        return
    payload = {"sessionId": sid, "mode": "gstatus", "delayMs": 2500}
    if "|" in raw[1]:
        img, cap = raw[1].split("|", 1)
        payload["imageUrl"] = img.strip()
        payload["caption"] = cap.strip()
    else:
        payload["text"] = raw[1].strip()
    res = await post_bridge("/blast/start", payload)
    if not res.get("ok"):
        await message.answer(f"Gstatus error: {res.get('error')}")
        return
    prog_msg = await message.answer(f"Starting Gstatus All across {res.get('total', 0)} groups...")
    asyncio.create_task(watch_live_job(prog_msg, res["jobId"], sid))

@dp.message(Command("joinall"))
async def cmd_join_all(message: Message):
    sid = get_session_id(message.from_user.id)
    info = last_upload.get(str(message.from_user.id)) or {}
    links = info.get("links", [])
    if not links:
        await message.answer("Upload a file containing chat.whatsapp.com invite links first.")
        return
    res = await post_bridge("/join/start", {"sessionId": sid, "links": links, "delayMs": 2500})
    if not res.get("ok"):
        await message.answer(f"Join start error: {res.get('error')}")
        return
    prog_msg = await message.answer(f"Starting Join Manager for {res.get('total', 0)} links...")
    asyncio.create_task(watch_live_job(prog_msg, res["jobId"], sid))

@dp.callback_query()
async def on_card_callback(callback: CallbackQuery):
    sid = get_session_id(callback.from_user.id)
    data = callback.data or ""
    await callback.answer()

    if data == "menu:main":
        await callback.message.edit_text(
            f"╭━━━ ⚡ WA CONTROLLER DECK ━━━╮\n│ Active Session: {sid}\n╰━━━━━━━━━━━━━━━━━━━━━━━━━━━━╯",
            reply_markup=card_main_menu(sid),
        )
    elif data == "menu:join":
        await callback.message.edit_text("🔗 Join & File Menu — drop any file or run /joinall", reply_markup=card_join_menu())
    elif data == "menu:blast":
        await callback.message.edit_text("📣 Gcast All & Gstatus All Menu", reply_markup=card_blast_menu())
    elif data == "menu:groups":
        await callback.message.edit_text("👥 Groups & Admin Menu", reply_markup=card_groups_menu())
    elif data == "menu:sessions":
        await callback.message.edit_text("📱 Pair & Sessions Menu", reply_markup=card_sessions_menu())
    elif data == "prompt:gcast":
        await callback.message.answer("Gcast All Prompt: Reply to this message with your text, or `<image_url> | <caption>`.")
    elif data == "prompt:gstatus":
        await callback.message.answer("Gstatus All Prompt: Reply to this message with your status text, or `<image_url> | <caption>`.")
    elif data == "prompt:gadmin":
        await callback.message.answer("Group Admin Prompt: Reply with `<group_jid> | <invitelink|subject|desc|mute|unmute> | [value]`.")
    elif data == "prompt:pair":
        await callback.message.answer(f"Pair WA ({sid}): Reply to this message with your phone number (country code + digits, no +).")
    elif data == "wa:status":
        st = await post_bridge("/status", {"sessionId": sid})
        await callback.message.answer(f"Session: {sid} | Connected: {st.get('connected')} | Groups: {st.get('groupCount', 0)}")
    elif data == "wa:groups":
        gd = await post_bridge("/groups", {"sessionId": sid})
        gs = gd.get("groups", [])[:25]
        await callback.message.answer("\n".join(f"- {g['subject']} -> {g['id']}" for g in gs) if gs else "No groups found.")
    elif data == "file:info":
        info = last_upload.get(str(callback.from_user.id))
        await callback.message.answer(
            f"File: {info['filename']} | Links: {len(info['links'])} | Numbers: {len(info['phones'])}"
            if info else "No file uploaded yet."
        )
    elif data == "join:lastfile":
        info = last_upload.get(str(callback.from_user.id)) or {}
        links = info.get("links", [])
        if not links:
            await callback.message.answer("No links found in your last uploaded file.")
            return
        res = await post_bridge("/join/start", {"sessionId": sid, "links": links, "delayMs": 2500})
        prog_msg = await callback.message.answer(f"Joining {res.get('total', 0)} links...")
        asyncio.create_task(watch_live_job(prog_msg, res["jobId"], sid))
    elif data == "job:refresh":
        jid = active_jobs.get(sid)
        if not jid:
            await callback.message.answer("No active job for this session.")
            return
        res = await post_bridge("/job/status", {"jobId": jid})
        if res.get("ok") and res.get("job"):
            await callback.message.answer(format_job_card(res["job"]))
    elif data == "job:stop":
        jid = active_jobs.get(sid)
        if not jid:
            await callback.message.answer("No active job to stop.")
            return
        res = await post_bridge("/job/stop", {"jobId": jid})
        await callback.message.answer(f"Job stop requested: {res}")

@dp.message(F.reply_to_message)
async def on_card_reply_extensions(message: Message):
    sid = get_session_id(message.from_user.id)
    parent = message.reply_to_message.text or ""
    body = (message.text or "").strip()
    if not body:
        return

    if parent.startswith("Gcast All Prompt:"):
        payload = {"sessionId": sid, "mode": "gcast", "delayMs": 2500}
        if "|" in body:
            img, cap = body.split("|", 1)
            payload["imageUrl"] = img.strip()
            payload["caption"] = cap.strip()
        else:
            payload["text"] = body
        res = await post_bridge("/blast/start", payload)
        if res.get("ok"):
            prog_msg = await message.answer(f"Starting Gcast All across {res.get('total', 0)} groups...")
            asyncio.create_task(watch_live_job(prog_msg, res["jobId"], sid))
        else:
            await message.answer(f"Error: {res.get('error')}")
    elif parent.startswith("Gstatus All Prompt:"):
        payload = {"sessionId": sid, "mode": "gstatus", "delayMs": 2500}
        if "|" in body:
            img, cap = body.split("|", 1)
            payload["imageUrl"] = img.strip()
            payload["caption"] = cap.strip()
        else:
            payload["text"] = body
        res = await post_bridge("/blast/start", payload)
        if res.get("ok"):
            prog_msg = await message.answer(f"Starting Gstatus All across {res.get('total', 0)} groups...")
            asyncio.create_task(watch_live_job(prog_msg, res["jobId"], sid))
    elif parent.startswith("Group Admin Prompt:") and "|" in body:
        parts = [p.strip() for p in body.split("|")]
        res = await post_bridge("/group/admin", {
            "sessionId": sid,
            "groupJid": parts[0],
            "action": parts[1].lower() if len(parts) > 1 else "",
            "value": parts[2] if len(parts) > 2 else "",
        })
        await message.answer(f"Admin result: {res}")
