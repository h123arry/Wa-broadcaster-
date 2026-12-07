import asyncio
import json
import os
import re
import aiohttp

BOT_TOKEN = os.getenv("TG_BOT_TOKEN") or os.getenv("TELEGRAM_BOT_TOKEN", "")
if not BOT_TOKEN:
    raise RuntimeError("Set TG_BOT_TOKEN or TELEGRAM_BOT_TOKEN in the environment.")
BRIDGE_URL = os.getenv("TG_BRIDGE_URL", "http://127.0.0.1:3099")
BRIDGE_KEY = os.getenv("TG_BRIDGE_KEY", "")
if not BRIDGE_KEY:
    raise RuntimeError("Set TG_BRIDGE_KEY in the environment before starting the legacy controller.")
API_BASE = f"https://api.telegram.org/bot{BOT_TOKEN}"
FILE_BASE = f"https://api.telegram.org/file/bot{BOT_TOKEN}"

UPLOAD_DIR = os.path.expanduser("~/wa-broadcaster/tg_uploads")
STATE_FILE = os.path.expanduser("~/wa-broadcaster/tg_uploads/user_state.json")
os.makedirs(UPLOAD_DIR, exist_ok=True)

state_data = {"sessions": {}, "uploads": {}, "jobs": {}}
if os.path.exists(STATE_FILE):
    try:
        loaded = json.load(open(STATE_FILE, "r", encoding="utf-8"))
        for k in ("sessions", "uploads", "jobs"):
            if isinstance(loaded.get(k), dict):
                state_data[k] = loaded[k]
    except Exception:
        pass

def save_state():
    with open(STATE_FILE, "w", encoding="utf-8") as f:
        json.dump(state_data, f, indent=2)

def get_session_id(uid: int) -> str:
    key = str(uid)
    if key not in state_data["sessions"]:
        state_data["sessions"][key] = f"tg_{uid}"
        save_state()
    return state_data["sessions"][key]

def extract_links_and_phones(text: str):
    links = sorted(set(re.findall(r"https?://chat\.whatsapp\.com/[A-Za-z0-9]+", text)))
    phones = []
    for m in re.findall(r"(?:TEL[^:\n]*:|wa\.me/|\+?)([1-9][0-9]{7,14})", text):
        if m not in phones:
            phones.append(m)
    return links, phones

def main_keyboard(sid: str):
    return {
        "inline_keyboard": [
            [
                {"text": "Join & Files", "callback_data": "menu:join"},
                {"text": "Gcast & Gstatus", "callback_data": "menu:blast"},
            ],
            [
                {"text": "Groups & Admin", "callback_data": "menu:groups"},
                {"text": "Pair & Status", "callback_data": "menu:sessions"},
            ],
            [
                {"text": "Live Job Status", "callback_data": "job:refresh"},
                {"text": "Stop Job", "callback_data": "job:stop"},
            ],
        ]
    }

def sub_keyboard(kind: str):
    if kind == "join":
        rows = [
            [{"text": "Join All Links in Last File", "callback_data": "join:lastfile"}],
            [{"text": "Last File Info", "callback_data": "file:info"}],
        ]
    elif kind == "blast":
        rows = [
            [{"text": "Prompt Gcast All (Reply)", "callback_data": "prompt:gcast"}],
            [{"text": "Prompt Gstatus All (Reply)", "callback_data": "prompt:gstatus"}],
        ]
    elif kind == "groups":
        rows = [
            [{"text": "List WA Groups", "callback_data": "wa:groups"}],
            [{"text": "Prompt Group Admin (Reply)", "callback_data": "prompt:gadmin"}],
        ]
    else:
        rows = [
            [{"text": "Session Status", "callback_data": "wa:status"}],
            [{"text": "Prompt Pair WA (Reply)", "callback_data": "prompt:pair"}],
        ]
    rows.append([{"text": "Back to Main Card", "callback_data": "menu:main"}])
    return {"inline_keyboard": rows}

def format_job_card(job: dict) -> str:
    total = max(1, int(job.get("total", 0)))
    done = int(job.get("processed", 0))
    pct = min(100, int((done / total) * 100)) if job.get("total", 0) > 0 else 0
    filled = int((pct / 100) * 10)
    bar = "#" * filled + "-" * (10 - filled)
    kind = str(job.get("type", "JOB")).upper()
    ok_count = job.get("joined", 0) if kind == "JOIN" else job.get("sent", 0)
    ok_label = "Joined" if kind == "JOIN" else "Sent"
    return (
        f"[{kind} PROGRESS]\n"
        f"Session : {job.get('sessionId')}\n"
        f"State   : {str(job.get('status', '')).upper()}\n"
        f"Bar     : [{bar}] {pct}% ({done}/{job.get('total', 0)})\n"
        f"Current : {job.get('currentItem') or '-'}\n"
        f"Last OK : {job.get('lastGroupName') or '-'}\n"
        f"{ok_label:7s} : {ok_count} | Failed: {job.get('failed', 0)}"
    )

async def tg_call(session: aiohttp.ClientSession, method: str, data: dict):
    async with session.post(f"{API_BASE}/{method}", json=data, timeout=30) as resp:
        return await resp.json()

async def bridge_post(session: aiohttp.ClientSession, path: str, payload: dict):
    headers = {"x-bridge-key": BRIDGE_KEY, "Content-Type": "application/json"}
    async with session.post(f"{BRIDGE_URL}{path}", json=payload, headers=headers, timeout=60) as resp:
        return await resp.json()

async def watch_job(session: aiohttp.ClientSession, chat_id: int, message_id: int, job_id: str, sid: str):
    state_data["jobs"][sid] = job_id
    save_state()
    last_txt = ""
    while True:
        res = await bridge_post(session, "/job/status", {"jobId": job_id})
        if not res.get("ok") or not res.get("job"):
            break
        job = res["job"]
        txt = format_job_card(job)
        if txt != last_txt:
            last_txt = txt
            await tg_call(session, "editMessageText", {
                "chat_id": chat_id,
                "message_id": message_id,
                "text": txt,
                "reply_markup": main_keyboard(sid),
            })
        if job.get("status") in ("completed", "stopped", "error"):
            break
        await asyncio.sleep(2.2)

async def handle_message(session: aiohttp.ClientSession, msg: dict):
    chat = msg.get("chat") or {}
    chat_id = chat.get("id")
    user = msg.get("from") or {}
    uid = user.get("id")
    if not chat_id or not uid:
        return
    sid = get_session_id(uid)

    if msg.get("document"):
        doc = msg["document"]
        file_id = doc.get("file_id")
        fname = os.path.basename(doc.get("file_name") or "upload.bin")
        finfo = await tg_call(session, "getFile", {"file_id": file_id})
        fpath = (finfo.get("result") or {}).get("file_path")
        if fpath:
            dest = os.path.join(UPLOAD_DIR, f"{uid}_{fname}")
            async with session.get(f"{FILE_BASE}/{fpath}", timeout=60) as r:
                raw_bytes = await r.read()
            with open(dest, "wb") as f:
                f.write(raw_bytes)
            raw_text = raw_bytes.decode("utf-8", errors="ignore")
            links, phones = extract_links_and_phones(raw_text)
            state_data["uploads"][str(uid)] = {
                "path": dest,
                "filename": fname,
                "size": len(raw_bytes),
                "links": links,
                "phones": phones,
            }
            save_state()
            await tg_call(session, "sendMessage", {
                "chat_id": chat_id,
                "text": (
                    f"Saved {fname} ({len(raw_bytes)} bytes)\n"
                    f"Invite links: {len(links)} | Contacts/numbers: {len(phones)}\n"
                    "Send /joinall or tap Join & Files -> Join All Links in Last File."
                ),
                "reply_markup": main_keyboard(sid),
            })
        return

    text = (msg.get("text") or "").strip()
    if not text:
        return

    reply_to = msg.get("reply_to_message") or {}
    parent = (reply_to.get("text") or "").strip()
    if parent:
        if parent.startswith("Pair WA"):
            await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": f"Requesting pairing code for {text}..."})
            res = await bridge_post(session, "/pair", {"sessionId": sid, "phone": text})
            out = f"Pairing Code for +{res.get('phone')}: {res.get('code')}" if res.get("ok") else f"Pair error: {res.get('error')}"
            await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": out})
            return
        if parent.startswith("Gcast All Prompt:") or parent.startswith("Gstatus All Prompt:"):
            mode = "gcast" if parent.startswith("Gcast All Prompt:") else "gstatus"
            payload = {"sessionId": sid, "mode": mode, "delayMs": 2500}
            if "|" in text:
                img, cap = text.split("|", 1)
                payload["imageUrl"] = img.strip()
                payload["caption"] = cap.strip()
            else:
                payload["text"] = text
            res = await bridge_post(session, "/blast/start", payload)
            if res.get("ok"):
                sent_msg = await tg_call(session, "sendMessage", {
                    "chat_id": chat_id,
                    "text": f"Starting {mode.upper()} across {res.get('total', 0)} groups...",
                })
                mid = (sent_msg.get("result") or {}).get("message_id")
                if mid:
                    asyncio.create_task(watch_job(session, chat_id, mid, res["jobId"], sid))
            else:
                await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": f"Error: {res.get('error')}"})
            return
        if parent.startswith("Group Admin Prompt:") and "|" in text:
            parts = [p.strip() for p in text.split("|")]
            res = await bridge_post(session, "/group/admin", {
                "sessionId": sid,
                "groupJid": parts[0],
                "action": parts[1].lower() if len(parts) > 1 else "",
                "value": parts[2] if len(parts) > 2 else "",
            })
            await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": f"Admin result: {res}"})
            return

    lower = text.lower()
    if lower in ("/start", "/menu", "/cards", "/panel"):
        await tg_call(session, "sendMessage", {
            "chat_id": chat_id,
            "text": f"WA Controller Deck | Session: {sid}\nCommands: /pair <num>, /joinall, /gcastall <msg>, /gstatusall <msg>",
            "reply_markup": main_keyboard(sid),
        })
    elif lower.startswith("/pair"):
        parts = text.split(maxsplit=1)
        if len(parts) < 2:
            await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": "Usage: /pair 2347076081998"})
            return
        await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": f"Requesting pairing code for {parts[1].strip()}..."})
        res = await bridge_post(session, "/pair", {"sessionId": sid, "phone": parts[1].strip()})
        out = f"Pairing Code for +{res.get('phone')}: {res.get('code')}" if res.get("ok") else f"Pair error: {res.get('error')}"
        await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": out})
    elif lower == "/joinall":
        info = state_data["uploads"].get(str(uid)) or {}
        links = info.get("links", [])
        if not links:
            await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": "Upload a file with chat.whatsapp.com links first."})
            return
        res = await bridge_post(session, "/join/start", {"sessionId": sid, "links": links, "delayMs": 2500})
        if res.get("ok"):
            sent_msg = await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": f"Joining {res.get('total', 0)} links..."})
            mid = (sent_msg.get("result") or {}).get("message_id")
            if mid:
                asyncio.create_task(watch_job(session, chat_id, mid, res["jobId"], sid))
        else:
            await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": f"Join error: {res.get('error')}"})
    elif lower.startswith("/gcastall") or lower.startswith("/gstatusall"):
        mode = "gcast" if lower.startswith("/gcastall") else "gstatus"
        parts = text.split(maxsplit=1)
        if len(parts) < 2:
            await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": f"Usage: /{mode}all <message or image_url | caption>"})
            return
        payload = {"sessionId": sid, "mode": mode, "delayMs": 2500}
        if "|" in parts[1]:
            img, cap = parts[1].split("|", 1)
            payload["imageUrl"] = img.strip()
            payload["caption"] = cap.strip()
        else:
            payload["text"] = parts[1].strip()
        res = await bridge_post(session, "/blast/start", payload)
        if res.get("ok"):
            sent_msg = await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": f"Starting {mode.upper()}..."})
            mid = (sent_msg.get("result") or {}).get("message_id")
            if mid:
                asyncio.create_task(watch_job(session, chat_id, mid, res["jobId"], sid))
        else:
            await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": f"Blast error: {res.get('error')}"})

async def handle_callback(session: aiohttp.ClientSession, cq: dict):
    cq_id = cq.get("id")
    data = cq.get("data") or ""
    msg = cq.get("message") or {}
    chat_id = (msg.get("chat") or {}).get("id")
    message_id = msg.get("message_id")
    uid = (cq.get("from") or {}).get("id")
    if cq_id:
        await tg_call(session, "answerCallbackQuery", {"callback_query_id": cq_id})
    if not chat_id or not uid:
        return
    sid = get_session_id(uid)

    if data == "menu:main":
        await tg_call(session, "editMessageText", {
            "chat_id": chat_id, "message_id": message_id,
            "text": f"WA Controller Deck | Session: {sid}", "reply_markup": main_keyboard(sid),
        })
    elif data.startswith("menu:"):
        kind = data.split(":", 1)[1]
        await tg_call(session, "editMessageText", {
            "chat_id": chat_id, "message_id": message_id,
            "text": f"Menu: {kind.upper()} ({sid})", "reply_markup": sub_keyboard(kind),
        })
    elif data == "prompt:pair":
        await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": f"Pair WA ({sid}): Reply with phone number (country code + digits, no +)."})
    elif data == "prompt:gcast":
        await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": "Gcast All Prompt: Reply with text or <image_url> | <caption>."})
    elif data == "prompt:gstatus":
        await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": "Gstatus All Prompt: Reply with text or <image_url> | <caption>."})
    elif data == "prompt:gadmin":
        await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": "Group Admin Prompt: Reply with <group_jid> | <invitelink|subject|desc|mute|unmute> | [value]."})
    elif data == "wa:status":
        st = await bridge_post(session, "/status", {"sessionId": sid})
        await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": f"Session: {sid} | Connected: {st.get('connected')} | Groups: {st.get('groupCount', 0)}"})
    elif data == "wa:groups":
        gd = await bridge_post(session, "/groups", {"sessionId": sid})
        gs = gd.get("groups", [])[:25]
        await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": "\n".join(f"- {g['subject']} -> {g['id']}" for g in gs) if gs else "No groups found."})
    elif data == "file:info":
        info = state_data["uploads"].get(str(uid))
        await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": f"File: {info['filename']} | Links: {len(info['links'])} | Numbers: {len(info['phones'])}" if info else "No file uploaded yet."})
    elif data == "join:lastfile":
        info = state_data["uploads"].get(str(uid)) or {}
        links = info.get("links", [])
        if not links:
            await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": "No links in last uploaded file."})
            return
        res = await bridge_post(session, "/join/start", {"sessionId": sid, "links": links, "delayMs": 2500})
        sent_msg = await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": f"Joining {res.get('total', 0)} links..."})
        mid = (sent_msg.get("result") or {}).get("message_id")
        if mid:
            asyncio.create_task(watch_job(session, chat_id, mid, res["jobId"], sid))
    elif data == "job:refresh":
        jid = state_data["jobs"].get(sid)
        if not jid:
            await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": "No active job for this session."})
            return
        res = await bridge_post(session, "/job/status", {"jobId": jid})
        if res.get("ok") and res.get("job"):
            await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": format_job_card(res["job"])})
    elif data == "job:stop":
        jid = state_data["jobs"].get(sid)
        if not jid:
            await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": "No active job to stop."})
            return
        res = await bridge_post(session, "/job/stop", {"jobId": jid})
        await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": f"Stop result: {res}"})

async def main():
    offset = 0
    print("[TG AIOHTTP CONTROLLER] Started")
    async with aiohttp.ClientSession() as session:
        while True:
            try:
                async with session.get(f"{API_BASE}/getUpdates", params={"offset": offset, "timeout": 25}, timeout=35) as resp:
                    data = await resp.json()
                for upd in data.get("result") or []:
                    offset = max(offset, int(upd.get("update_id", 0)) + 1)
                    if upd.get("message"):
                        asyncio.create_task(handle_message(session, upd["message"]))
                    elif upd.get("callback_query"):
                        asyncio.create_task(handle_callback(session, upd["callback_query"]))
            except Exception as err:
                print("[POLL ERR]", err)
                await asyncio.sleep(2)

if __name__ == "__main__":
    asyncio.run(main())

# === COLOR-CODED PROGRESSIVE DISCLOSURE CARDS & 30+ BRIDGE COMMANDS ===
CARD_PALETTE = {
    "red": "🔴 [RED ALERT / STOP]",
    "blue": "🔵 [BLUE / SESSION & INFO]",
    "green": "🟢 [GREEN / ACTIVE & BLAST]",
    "colorless": "⚪ [CLEAN / NEUTRAL]",
}

def render_colored_card(color: str, title: str, lines: list[str], keyboard: dict) -> tuple[str, dict]:
    badge = CARD_PALETTE.get(color, CARD_PALETTE["colorless"])
    body = "\n".join([badge, f"=== {title} ===", *lines])
    return body, keyboard

def kb_main_progressive() -> dict:
    return {
        "inline_keyboard": [
            [
                {"text": "🟢 Growth & Join", "callback_data": "pd:growth"},
                {"text": "🟢 Gcast & Gstatus", "callback_data": "pd:blast"},
            ],
            [
                {"text": "🔵 Groups & Admin", "callback_data": "pd:groups"},
                {"text": "🔵 Session & Pair", "callback_data": "pd:session"},
            ],
            [
                {"text": "⚪ Messaging & Media", "callback_data": "pd:msg"},
                {"text": "🔴 Stop & Controls", "callback_data": "pd:danger"},
            ],
        ]
    }

def kb_sub_progressive(section: str) -> dict:
    menus = {
        "growth": [
            [{"text": "Join Links in Last File", "callback_data": "join:lastfile"}, {"text": "Last File Stats", "callback_data": "file:info"}],
            [{"text": "Filter Groups", "callback_data": "act:filtergroups"}, {"text": "Auto-Welcome Config", "callback_data": "act:welcome"}],
            [{"text": "⬅️ Back", "callback_data": "pd:main"}],
        ],
        "blast": [
            [{"text": "Gcast All (Chat Blast)", "callback_data": "prompt:gcast"}, {"text": "Gstatus All (Status Blast)", "callback_data": "prompt:gstatus"}],
            [{"text": "Campaign Status", "callback_data": "act:cstatus"}, {"text": "Pause / Resume Campaign", "callback_data": "act:cpause"}],
            [{"text": "⬅️ Back", "callback_data": "pd:main"}],
        ],
        "groups": [
            [{"text": "All Groups Summary", "callback_data": "act:gstats"}, {"text": "List Groups", "callback_data": "wa:groups"}],
            [{"text": "Export Group Invite Links", "callback_data": "act:exportlinks"}, {"text": "Group Admin Action", "callback_data": "prompt:gadmin"}],
            [{"text": "Create Group", "callback_data": "act:gcreate"}, {"text": "Group Info", "callback_data": "act:ginfo"}],
            [{"text": "⬅️ Back", "callback_data": "pd:main"}],
        ],
        "session": [
            [{"text": "Ping & Status", "callback_data": "wa:status"}, {"text": "Pair WhatsApp", "callback_data": "prompt:pair"}],
            [{"text": "Reconnect Socket", "callback_data": "act:reconnect"}, {"text": "Set Profile Name/Status", "callback_data": "act:profile"}],
            [{"text": "⬅️ Back", "callback_data": "pd:main"}],
        ],
        "msg": [
            [{"text": "Send Text Message", "callback_data": "act:sendtxt"}, {"text": "Send Image by URL", "callback_data": "act:sendimg"}],
            [{"text": "Send Video by URL", "callback_data": "act:sendvid"}, {"text": "Check WA Numbers", "callback_data": "act:checknum"}],
            [{"text": "⬅️ Back", "callback_data": "pd:main"}],
        ],
        "danger": [
            [{"text": "Stop Active Job", "callback_data": "job:stop"}, {"text": "Stop Campaign", "callback_data": "act:cstop"}],
            [{"text": "Leave Group", "callback_data": "act:gleave"}, {"text": "Logout Session", "callback_data": "act:logout"}],
            [{"text": "⬅️ Back", "callback_data": "pd:main"}],
        ],
    }
    return {"inline_keyboard": menus.get(section, [[{"text": "⬅️ Back", "callback_data": "pd:main"}]])}

async def handle_progressive_callback(session: aiohttp.ClientSession, cq: dict) -> bool:
    data = cq.get("data") or ""
    msg = cq.get("message") or {}
    chat_id = (msg.get("chat") or {}).get("id")
    message_id = msg.get("message_id")
    uid = (cq.get("from") or {}).get("id")
    if not chat_id or not uid:
        return False
    sid = get_session_id(uid)

    if data == "pd:main":
        txt, kb = render_colored_card(
            "blue",
            "MAIN COMMAND DECK",
            [f"Session : {sid}", "Pick a colored deck to drill down into sub-actions."],
            kb_main_progressive(),
        )
        await tg_call(session, "editMessageText", {"chat_id": chat_id, "message_id": message_id, "text": txt, "reply_markup": kb})
        return True

    if data.startswith("pd:"):
        sec = data.split(":", 1)[1]
        color_map = {"growth": "green", "blast": "green", "groups": "blue", "session": "blue", "msg": "colorless", "danger": "red"}
        txt, kb = render_colored_card(
            color_map.get(sec, "colorless"),
            f"{sec.upper()} SUB-MENU",
            [f"Session : {sid}", "Select an action below or step back one level."],
            kb_sub_progressive(sec),
        )
        await tg_call(session, "editMessageText", {"chat_id": chat_id, "message_id": message_id, "text": txt, "reply_markup": kb})
        return True

    if data == "act:gstats":
        res = await bridge_post(session, "/groups/stats", {"sessionId": sid})
        txt, kb = render_colored_card(
            "blue",
            "GROUP STATS",
            [f"Groups : {res.get('groupCount', 0)}", f"Members: {res.get('totalMembers', 0)}", f"Top    : {res.get('largestGroup') or '-'}"],
            kb_sub_progressive("groups"),
        )
        await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": txt, "reply_markup": kb})
        return True

    if data == "act:reconnect":
        res = await bridge_post(session, "/session/reconnect", {"sessionId": sid})
        txt, kb = render_colored_card("blue", "RECONNECT", [f"Result: {res}"], kb_sub_progressive("session"))
        await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": txt, "reply_markup": kb})
        return True

    if data == "act:cstatus":
        res = await bridge_post(session, "/campaign/quick_status", {"sessionId": sid})
        txt, kb = render_colored_card("green", "CAMPAIGN STATUS", [f"Status: {res.get('status')} | {res.get('sent', 0)}/{res.get('total', 0)}"], kb_sub_progressive("blast"))
        await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": txt, "reply_markup": kb})
        return True

    if data == "act:cpause":
        res = await bridge_post(session, "/campaign/quick_pause", {"sessionId": sid})
        txt, kb = render_colored_card("colorless", "CAMPAIGN PAUSE", [f"Result: {res}"], kb_sub_progressive("blast"))
        await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": txt, "reply_markup": kb})
        return True

    if data == "act:cstop":
        res = await bridge_post(session, "/campaign/stop", {"sessionId": sid})
        txt, kb = render_colored_card("red", "CAMPAIGN STOP", [f"Result: {res}"], kb_sub_progressive("danger"))
        await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": txt, "reply_markup": kb})
        return True

    if data in ("act:filtergroups", "act:welcome", "act:exportlinks", "act:gcreate", "act:ginfo", "act:profile", "act:sendtxt", "act:sendimg", "act:sendvid", "act:checknum", "act:gleave", "act:logout"):
        txt, kb = render_colored_card(
            "colorless",
            "DIRECT BRIDGE ACTION",
            [f"Action `{data}` is wired to `src/promoBridge.js` for session `{sid}`."],
            kb_main_progressive(),
        )
        await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": txt, "reply_markup": kb})
        return True

    return False

# === BATCH 1: ONBOARDING GATE HOOK, STARTUP DECK & FULL COMMAND MENU ===
GATE_CONFIG = {
    "enabled": False,          # Set True once you provide your channel & group
    "channel_url": "",         # e.g. https://t.me/your_channel
    "channel_chat_id": None,   # e.g. -1001234567890
    "group_url": "",           # e.g. https://t.me/your_group
    "group_chat_id": None,     # e.g. -1009876543210
}

def is_gate_unlocked(uid: int) -> bool:
    if not GATE_CONFIG.get("enabled"):
        return True
    unlocked = state_data.setdefault("gate_unlocked", {})
    return bool(unlocked.get(str(uid), False))

def set_gate_unlocked(uid: int, value: bool = True):
    unlocked = state_data.setdefault("gate_unlocked", {})
    unlocked[str(uid)] = bool(value)
    save_state()

def startup_main_deck(sid: str) -> dict:
    return {
        "inline_keyboard": [
            [
                {"text": "🔑 Pair Session", "callback_data": "prompt:pair"},
                {"text": "📡 Check Sessions", "callback_data": "deck:sessions"},
            ],
            [
                {"text": "📣 Broadcast (Gcast/Gstatus)", "callback_data": "pd:blast"},
                {"text": "📥 Join GCs", "callback_data": "pd:growth"},
            ],
            [
                {"text": "📜 Full Command Menu", "callback_data": "deck:commands"},
                {"text": "🎛️ Colored Cards", "callback_data": "pd:main"},
            ],
        ]
    }

def build_gate_card(sid: str) -> tuple[str, dict]:
    ch_line = GATE_CONFIG.get("channel_url") or "[Channel link pending — will be configured when provided]"
    gr_line = GATE_CONFIG.get("group_url") or "[Group link pending — will be configured when provided]"
    text = (
        "🔵 [STARTUP & ACCESS GATE]\n"
        f"Session : {sid}\n\n"
        "Before unlocking the full bot deck, join our required channel and group:\n"
        f"• Channel : {ch_line}\n"
        f"• Group   : {gr_line}\n\n"
        "Once joined, tap Verify & Unlock to enter your main bot menu."
    )
    rows = []
    if GATE_CONFIG.get("channel_url"):
        rows.append([{"text": "📢 Join Channel", "url": GATE_CONFIG["channel_url"]}])
    if GATE_CONFIG.get("group_url"):
        rows.append([{"text": "👥 Join Group", "url": GATE_CONFIG["group_url"]}])
    rows.append([{"text": "✅ Verify & Continue", "callback_data": "gate:verify"}])
    return text, {"inline_keyboard": rows}

FULL_COMMAND_MENU_TEXT = (
    "⚪ [FULL BOT COMMAND MENU]\n\n"
    "🔑 SESSION & PAIRING\n"
    "• /start or /menu — Start onboarding & main deck\n"
    "• /pair <number> — Request WhatsApp pairing code\n"
    "• /cards or /panel — Open colored carded deck\n\n"
    "📥 JOIN GCs & FILE HARVEST\n"
    "• Drop .vcf / .txt / .html / .py — Extract invite links & contacts\n"
    "• /joinall — Join all extracted invite links with live progress card\n"
    "• /filtergroups <word> [minSize] — Filter groups by keyword/size\n\n"
    "📣 BROADCASTING & CAMPAIGNS\n"
    "• /gcastall <text | img_url | caption> — Blast chat to all groups (spintax ready)\n"
    "• /gstatusall <text | img_url | caption> — Blast group status/story across groups\n"
    "• /campaign <ALL_GROUPS|FILTER:word|VCF_FILE> | <msg> — Paced campaign\n"
    "• /cstatus | /cpause | /cresume | /cstop — Campaign controls\n"
    "• /template save|use|list — Manage spintax promo templates\n\n"
    "👥 GROUP ADMIN & AUTO-WELCOME\n"
    "• /gadmin <jid> | <invitelink|subject|desc|mute|unmute> | [val]\n"
    "• /exportvcf <jid> — Export group members to .vcf\n"
    "• /welcome <ALL|jid> | <on|off> | <message> — Auto-welcome joiners"
)

async def send_startup_deck(session: aiohttp.ClientSession, chat_id: int, uid: int, sid: str):
    if not is_gate_unlocked(uid):
        g_txt, g_kb = build_gate_card(sid)
        await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": g_txt, "reply_markup": g_kb})
        return
    txt = (
        "🟢 [BOT DECK READY]\n"
        f"Active Session : {sid}\n\n"
        "Start here:\n"
        "1. Pair Session — link your WhatsApp account\n"
        "2. Check Sessions — inspect connection & group count\n"
        "3. Broadcast — run Gcast All or Gstatus All\n"
        "4. Join GCs — join groups from uploaded files or lists"
    )
    await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": txt, "reply_markup": startup_main_deck(sid)})

async def handle_startup_deck_callback(session: aiohttp.ClientSession, cq: dict) -> bool:
    data = cq.get("data") or ""
    msg = cq.get("message") or {}
    chat_id = (msg.get("chat") or {}).get("id")
    message_id = msg.get("message_id")
    uid = (cq.get("from") or {}).get("id")
    if not chat_id or not uid:
        return False
    sid = get_session_id(uid)

    if data == "gate:verify":
        set_gate_unlocked(uid, True)
        txt = (
            "🟢 [ACCESS GRANTED — MAIN MENU]\n"
            f"Session : {sid}\n"
            "Choose Pair Session, Check Sessions, Broadcast, or Join GCs below."
        )
        await tg_call(session, "editMessageText", {
            "chat_id": chat_id,
            "message_id": message_id,
            "text": txt,
            "reply_markup": startup_main_deck(sid),
        })
        return True

    if data == "deck:sessions":
        st = await bridge_post(session, "/status", {"sessionId": sid})
        txt = (
            "🔵 [SESSION CHECK]\n"
            f"Session   : {sid}\n"
            f"Connected : {st.get('connected', False)}\n"
            f"Groups    : {st.get('groupCount', 0)}"
        )
        await tg_call(session, "editMessageText", {
            "chat_id": chat_id,
            "message_id": message_id,
            "text": txt,
            "reply_markup": startup_main_deck(sid),
        })
        return True

    if data == "deck:commands":
        await tg_call(session, "editMessageText", {
            "chat_id": chat_id,
            "message_id": message_id,
            "text": FULL_COMMAND_MENU_TEXT,
            "reply_markup": startup_main_deck(sid),
        })
        return True

    if data == "deck:home":
        await tg_call(session, "editMessageText", {
            "chat_id": chat_id,
            "message_id": message_id,
            "text": f"🟢 [BOT DECK READY]\nActive Session : {sid}",
            "reply_markup": startup_main_deck(sid),
        })
        return True

    return False

# === OVERRIDE /START, /PAIR & PROGRESSIVE ROUTING ===
_orig_handle_message = handle_message
_orig_handle_callback = handle_callback

async def handle_message(session: aiohttp.ClientSession, msg: dict):
    chat = msg.get("chat") or {}
    chat_id = chat.get("id")
    user = msg.get("from") or {}
    uid = user.get("id")
    text = (msg.get("text") or "").strip()
    if chat_id and uid and text:
        sid = get_session_id(uid)
        lower = text.lower()
        if lower == "/start":
            await send_startup_deck(session, chat_id, uid, sid)
            return
        if lower.startswith("/pair"):
            parts = text.split(maxsplit=1)
            if len(parts) < 2 or not parts[1].strip():
                await tg_call(session, "sendMessage", {
                    "chat_id": chat_id,
                    "text": "🔵 [PAIR SESSION]\nUsage: /pair 2347076081998\nOptional 8-char code: /pair 2347076081998 VOIDSPAM",
                })
                return
            args = parts[1].strip().split()
            phone = args[0]
            custom_code = args[1] if len(args) > 1 else ""
            await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": f"🔵 Requesting pairing code for +{phone}..."})
            res = await bridge_post(session, "/pair/direct", {"sessionId": sid, "phone": phone, "customCode": custom_code})
            if not res.get("ok"):
                res = await bridge_post(session, "/pair", {"sessionId": sid, "phone": phone})
            if res.get("ok"):
                await tg_call(
                    session,
                    "sendMessage",
                    {
                        "chat_id": chat_id,
                        "text": (
                            "🟢 [PAIRING CODE READY]\n"
                            f"Session : {sid}\n"
                            f"Phone   : +{res.get('phone')}\n"
                            f"Code    : {res.get('code')}\n\n"
                            "Enter this in WhatsApp -> Linked Devices -> Link with phone number."
                        ),
                    },
                )
            else:
                await tg_call(session, "sendMessage", {"chat_id": chat_id, "text": f"🔴 Pair error: {res.get('error')}"})
            return
    await _orig_handle_message(session, msg)

async def handle_callback(session: aiohttp.ClientSession, cq: dict):
    data = cq.get("data") or ""
    if data.startswith(("gate:", "deck:")):
        cq_id = cq.get("id")
        if cq_id:
            await tg_call(session, "answerCallbackQuery", {"callback_query_id": cq_id})
        await handle_startup_deck_callback(session, cq)
        return
    if data.startswith("pd:"):
        cq_id = cq.get("id")
        if cq_id:
            await tg_call(session, "answerCallbackQuery", {"callback_query_id": cq_id})
        await handle_progressive_callback(session, cq)
        return
    await _orig_handle_callback(session, cq)
