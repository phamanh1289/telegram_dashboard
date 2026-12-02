"""Standalone e2e backend: real app + fake Telegram on :E2E_PORT (8766), test control API on :E2E_CONTROL (8799).

Never part of the live app (which owns :8765). Data lives in a temp dir; nothing touches Telegram or a real AI.
"""

import asyncio
import json
import os
import sys
import tempfile
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from urllib.parse import parse_qsl

import uvicorn
from fastapi import FastAPI, Request

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests"))
sys.path.insert(0, str(ROOT / "backend"))

from conftest import FakeTransport, msg  # noqa: E402
from telegram_dashboard import zeplin_names  # noqa: E402
from telegram_dashboard.app import create_app  # noqa: E402
from telegram_dashboard.config import Settings  # noqa: E402
from telegram_dashboard.docs import sync as doc_sync  # noqa: E402
from telegram_dashboard.models import FileInfo, GroupInfo, SentMessage  # noqa: E402
from telegram_dashboard.storage import Store  # noqa: E402
from telegram_dashboard.telegram.bridge import SendRejected  # noqa: E402
from telegram_dashboard.youtrack import flow as uiflow  # noqa: E402
from telegram_dashboard.youtrack import flow_md, flow_prompt  # noqa: E402
from telegram_dashboard.youtrack.flow_jobs import FlowJobs  # noqa: E402

A, B = "-1001", "-1002"
PORT = int(os.environ.get("E2E_PORT", "8766"))
CONTROL_PORT = int(os.environ.get("E2E_CONTROL", "8799"))

tmp = Path(tempfile.mkdtemp(prefix="td-e2e-"))
(tmp / "web").mkdir()
(tmp / "web" / "out").symlink_to(ROOT / "web" / "out")
AGENT = "sh -c \"cat >/dev/null; echo 'Bản nháp AI: cảm ơn mọi người!'\""  # fake claude CLI
# "Trả lời từ code": the fake reading agent answers in ANSWER_TASK's shape (never a real CLI on this machine), slowly
# enough to close the reply panel while it runs
AGENT_CODE = ("sh -c \"cat >/dev/null; sleep 4; printf '**Trả lời:** OTP hết hạn sau 120 giây.\\n**Căn cứ:**\\n"
              "- `auth/Otp.kt:verify` "
              "đếm lần sai\\n**Độ chắc:** Cao\\n===\\nDạ OTP dùng được 2 phút ạ.\\n---\\nMã OTP có hiệu lực 2 phút; "
              "nhập sai 5 lần sẽ bị khoá 15 phút.\\n'\"")
# Consent mode off: the inbox AI may read the seeded tags (the AI-draft test needs it).
settings = Settings(
    root=tmp, port=PORT, ai_agent_command=AGENT, ai_agent_project_command=AGENT_CODE, ai_model="",
    app_origin=os.environ.get("APP_ORIGIN", f"http://127.0.0.1:{PORT}"),  # web-fixture (next dev :3002) proxies here
)

fake = FakeTransport(
    groups=[
        GroupInfo(chat_id=A, title="Nhóm Dự án", kind="supergroup"),
        GroupInfo(chat_id=B, title="Nhóm Bạn bè", kind="supergroup"),
    ]
)
fake.history[A] = [msg(A, i, f"Tin A số {i}", sender="7") for i in range(1, 121)]
XSS = '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>'
fake.history[A][-1] = msg(A, 120, XSS)
fake.history[B] = [msg(B, i, f"Tin B số {i}", sender="8") for i in range(1, 6)]

control = {"send": "ok", "sent": 0, "slow_chat": None, "slow_ms": 0, "fail_changes": 0,
           "yt": False, "flow": "file", "flow_save": "ok", "flow_posts": [], "ai_ms": 0, "ai_calls": 0, "att": "1-1",
           "save_ms": 0}

# UI flow (ticket VA-1, YouTrack in mock mode): the ticket, its uiflow file and the AI run, faked here.
# `yt`: off until a spec asks for it, so the other specs keep the real (token-less) YouTrack routes.
# `flow`: what GET /api/yt/flow answers (file / none / broken / fail); `flow_save`: POST /api/yt/flow (ok / 409 / 502);
# `flow_posts`: the bodies POST /api/yt/flow got; `ai_ms`: how long the AI run takes; `save_ms`: the save.
FLOW = {
    "v": 1, "ticket": "VA-1", "rev": 1, "device": "mobile",
    "screens": [
        {"id": "login", "title": "Đăng nhập", "kind": "screen", "parent": None,
         "items": [{"id": "otp", "label": "Gửi OTP"}]},
        {"id": "code", "title": "Nhập OTP", "kind": "screen", "parent": None,
         "items": [{"id": "ok", "label": "Xác nhận"}, {"id": "later", "label": "Để sau"}]},
        {"id": "err", "title": "Sai mã", "kind": "popup", "parent": "code", "items": []},
        {"id": "home", "title": "Trang chủ", "kind": "screen", "parent": None,
         "items": [{"id": "out", "label": "Đăng xuất"}]},
    ],
    "links": [
        {"src": "login.otp", "to": "code", "act": "navigate", "when": "", "ac": "AC-1"},
        {"src": "code.ok", "to": "err", "act": "open", "when": "Mã sai", "ac": "AC-2"},
        {"src": "code.later", "to": "home", "act": "navigate", "when": "", "ac": "AC-3"},
        {"src": "code", "to": "login", "act": "back", "when": "", "ac": ""},
    ],
}
FLOW0 = json.loads(json.dumps(FLOW))  # what /set puts back: a save rewrites FLOW and ISSUE, tests share one backend
ISSUE: dict = {
    "id": "VA-1", "summary": "Đăng nhập bằng OTP", "created": 1_700_000_000_000, "updated": 1_700_000_000_000,
    "resolved": None, "type": "Feature", "state": "Open", "priority": "Normal", "assignee": None, "assigneeLogin": None,
    "qc": None, "reporter": "PO", "due": None, "estimate": None, "sprints": [],
    "description": "AC-1: gửi OTP. AC-2: sai mã báo lỗi. AC-3: để sau về trang chủ.", "comments": [], "links": [],
    "attachments": [{"id": "1-1", "name": "uiflow-VA-1.html", "mime": "text/html", "size": 2048, "comment": None}],
}


ISSUE0 = json.loads(json.dumps(ISSUE))
JOBS = FlowJobs(Store(tmp / "flow-fixture.sqlite3"))
FLOW_SCOPE = "fixture-account-server"


async def answer(send, status: int, body) -> None:
    await send({"type": "http.response.start", "status": status, "headers": [(b"content-type", b"application/json")]})
    await send({"type": "http.response.body", "body": json.dumps(body).encode()})


async def body_of(receive) -> dict:
    data = b""
    while True:
        m = await receive()
        data += m.get("body", b"")
        if not m.get("more_body"):
            return json.loads(data or b"{}")


# A YouTrack connection, so the YouTrack tab opens instead of sending the user to Cài đặt (no token here, so the real
# routes answer empty lists; the ones the UI flow dialog reads are faked below).
CONFIG = {
    "base": "https://youtrack.example.test", "mock": False,
    "t": {"wip": 3, "stale": 7, "dead": 14}, "hist": 0, "ai": True,
}


async def fake_yt(scope, receive, send) -> bool:
    """The YouTrack routes the UI flow dialog reads, in place of the real (mock-mode) ones. True when answered."""
    path, post, q = scope["path"], scope["method"] == "POST", scope["query_string"].decode()
    if path == "/api/yt/config":
        await answer(send, 200, CONFIG)
    elif path == "/api/yt/projects" and control.get("kb"):  # Tài liệu › Nguồn lists it, to pick branches
        await answer(send, 200, [{"shortName": "VA", "name": "Bán V2"}])
    elif path == "/api/yt/flow/scope":
        await answer(send, 200, {"scope": control.get("flow_scope", FLOW_SCOPE)})
    elif path == "/api/yt/flow/jobs":
        issue = dict(parse_qsl(q)).get("issue")
        await answer(send, 200, await JOBS.call("flow_job_get", control.get("flow_scope", FLOW_SCOPE), issue=issue))
    elif path.startswith("/api/yt/flow/jobs/"):
        account = control.get("flow_scope", FLOW_SCOPE)
        suffix = path.removeprefix("/api/yt/flow/jobs/")
        job, _, action = suffix.partition("/")
        current = await JOBS.get(account, job)
        if scope["method"] == "DELETE":
            if control.get("cancel_fail"):
                await answer(send, 503, {"error": "Không xác nhận được yêu cầu dừng"})
            else:
                await answer(send, 200, await JOBS.cancel(account, job))
        elif not current:
            await answer(send, 404, {"error": "Không tìm thấy lượt vẽ trong tài khoản này"})
        elif action == "events":
            await JOBS.stream(account, job, int(dict(parse_qsl(q)).get("after", 0)))(scope, receive, send)
        elif action == "processed":
            await JOBS.update(account, job, processed=True)
            await answer(send, 200, await JOBS.get(account, job))
        else:
            await answer(send, 200, current)
    elif path == "/api/yt/issue" and q == "id=VA-1":
        await answer(send, 200, ISSUE)
    elif path == "/api/yt/flow" and not post:
        mode = control["flow"]
        if mode == "fail":
            await answer(send, 502, {"error": "YouTrack 502 khi tải tệp"})
        else:
            got = {
                "file": (control["att"], FLOW, False), "none": (None, None, False), "broken": ("1-1", None, True),
            }[mode]
            await answer(send, 200, {
                **dict(zip(("att", "flow", "broken"), got, strict=True)),
                "ticket_newer": control.get("ticket_newer", False),
                "author": control.get("owner"), "yours": not control.get("owner"),  # owner: someone else's file
            })
    elif path == "/api/yt/flow":
        b = await body_of(receive)
        control["flow_posts"].append(b)
        await asyncio.sleep(control["save_ms"] / 1000)
        mode = control["flow_save"]
        now = control["att"] if control["flow"] in ("file", "broken") else None  # the file a save must be based on
        if mode == "409" or b.get("base") != now:  # as yt_dashboard checks it: someone saved since
            await answer(send, 409, {"error": "UI flow vừa được người khác cập nhật — mở lại để xem bản mới"})
        elif mode == "502":
            await answer(send, 502, {"error": "Không rõ đã lưu chưa — mở lại UI flow để kiểm tra trước khi lưu lại"})
        else:  # stored: a later GET serves what was saved, as YouTrack would
            rev = (b["flow"].get("rev") or 0) + 1
            FLOW.clear()
            FLOW.update({**b["flow"], "rev": rev})
            control["flow"], control["att"] = "file", "1-2"
            changes = ["thêm màn Trang chủ", "Để sau: Nhập OTP → Trang chủ"]
            ISSUE["attachments"] = [{**ISSUE["attachments"][0], "id": "1-2"}]
            ISSUE["comments"] = [*ISSUE["comments"], {  # as yt_dashboard writes it: the file named in plain text
                "id": f"c{rev}", "author": "Tôi", "created": 1_700_000_100_000,
                "text": (f"UI flow cập nhật (rev {rev}) — tệp đính kèm uiflow-VA-1.html\n"
                         + "\n".join(f"- {c}" for c in changes)),
            }]
            await answer(send, 200, {"att": "1-2", "rev": rev, "changes": changes, "warn": ""})
    elif path == "/api/yt/flow/md":  # the real builder over the fixture's ticket (no YouTrack / Zeplin read)
        b = await body_of(receive)
        md = flow_md.build(uiflow.clean(b["flow"], "VA-1"), [{"id": "VA-1", "summary": ISSUE.get("summary", ""),
                           "description": ISSUE.get("description") or "", "comments": []}], {},
                           flow_md.Options(note=b.get("note", ""), sources=b.get("sources", True),
                                           paths=b.get("paths", True), data=b.get("data", False)))
        await answer(send, 200, {"name": "uiflow-VA-1.md", "md": md, "tokens": flow_prompt.estimate(md)})
    elif path == "/api/yt/flow/precheck":  # `flow_check`: the counts a render would send (risks: the warning)
        await body_of(receive)
        await answer(send, 200, control.get("flow_check") or {
            "tokens": 12400, "parts": {"ticket": 900, "story": 7000, "zeplin": 2500, "note": 0, "rules": 2000},
            "screens": 2, "links": 1, "risks": [], "warnings": [], "model": "claude-haiku-5-5", "cost_usd": 0.007,
            "cost_runs": 4, "chunks": 1})
    elif path == "/api/yt/flow/delete":  # only the file seen, as the real route; `flow_deleted`: what it removed
        b = await body_of(receive)
        if control["flow"] not in ("file", "broken") or b.get("base") != control["att"]:
            await answer(send, 409, {"error": "UI flow vừa được người khác cập nhật — mở lại để xem bản mới"})
        else:
            control["flow"], control["flow_deleted"] = "none", b["base"]
            await answer(send, 200, {"warnings": []})
    elif path == "/api/yt/ai/flow":
        request_body = await body_of(receive)
        control["ai_calls"] += 1
        control["ai_keep"] = request_body.get("keep")  # the flow on screen the render carries edits over from

        async def work(on_text=None):
            # the stages the real route tells (ai_flow), spread over ai_ms: the dialog's progress view has data
            say = (
                (lambda **e: on_text({"kind": "stage", "at": round(time.time(), 1), **e}))
                if on_text else (lambda **e: None)
            )
            body = json.dumps({"screens": FLOW["screens"], "links": FLOW["links"]}, ensure_ascii=False)
            steps = [{"stage": "ticket", "id": "VA-1"},
                     {"stage": "ticket", "id": "VA-1", "done": True, "chars": 5400, "stories": ["VA-2"]},
                     {"stage": "zeplin", "n": 0, "of": 2}, {"stage": "zeplin", "n": 1, "of": 2},
                     {"stage": "zeplin", "n": 2, "of": 2, "done": True, "texts": 2, "missing": 0},
                     {"stage": "ai", "deep": False, "chars": 12800, "screens": 2}]
            seen = uiflow.Progress()
            steps += [e for i in range(0, len(body), 40) for e in seen.feed(body[i : i + 40])]
            steps += [{"stage": "check", "chars": len(body)},
                      {"stage": "check", "done": True, "screens": len(FLOW["screens"]),
                       "links": len(FLOW["links"]), "dropped": 0}]
            for e in steps:
                say(**e)
                await asyncio.sleep(control["ai_ms"] / 1000 / len(steps))
            return {"flow": {**FLOW, "rev": 0}, "manifest": control.get("manifest")}

        job = dict(scope["headers"]).get(b"x-ai-job", b"").decode()
        if job:
            stream = await JOBS.start(
                control.get("flow_scope", FLOW_SCOPE), job, request_body["id"], request_body.get("base"), work)
            if stream:
                await stream(scope, receive, send)
            else:
                await answer(send, 409, {"error": "Mã lượt AI đã dùng"})
        else:
            await answer(send, 200, await work())
    else:
        return False
    return True


async def send_impl(call):
    mode = control["send"]
    if mode == "slow":
        await asyncio.sleep(1.5)
    if mode == "flood":
        raise SendRejected("retry_after", 30)
    if mode == "unknown":
        raise TimeoutError
    control["sent"] += 1
    mid = 10_000 + control["sent"]
    m = msg(call["chat_id"], mid, call["text"], outgoing=True)
    return SentMessage(message_id=mid, message=m)


fake.send_impl = send_impl


async def zeplin_find(name: str) -> list[dict]:
    """Tài liệu's Zeplin links: never the real Zeplin (this machine's MCP token), one known screen."""
    screen = {"project": "p1", "project_name": "Bán Web", "platform": "web", "id": "s1", "name": "Banv2-00",
              "image": "", "w": 375, "h": 812}  # fmt: skip
    return [screen] if name.lower() == "banv2-00" else []


zeplin_names.NAMES.find = zeplin_find
app = create_app(settings, transport=fake)


class Faults:
    """Slow message pages / failing change drains, only in this fixture."""

    def __init__(self, inner):
        self.inner = inner

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            path = scope["path"]
            if control["yt"] and path.startswith("/api/yt/") and await fake_yt(scope, receive, send):
                return
            if control["slow_chat"] and path == f"/api/chats/{control['slow_chat']}/messages":
                await asyncio.sleep(control["slow_ms"] / 1000)
            if path == "/api/changes" and control["fail_changes"] > 0:
                control["fail_changes"] -= 1
                await send({"type": "http.response.start", "status": 500, "headers": []})
                await send({"type": "http.response.body", "body": b""})
                return
        await self.inner(scope, receive, send)


ctl = FastAPI()


@ctl.post("/set")
async def set_(request: Request):
    b = await request.json()
    if b.pop("reset_jobs", False):
        for row in await JOBS.call("flow_job_get", control.get("flow_scope", FLOW_SCOPE)):
            await JOBS.cancel(control.get("flow_scope", FLOW_SCOPE), row["id"])
        with JOBS.store._conn(write=True) as connection:
            connection.execute("DELETE FROM flow_job_events")
            connection.execute("DELETE FROM flow_jobs")
        control.pop("flow_scope", None)
        control.pop("cancel_fail", None)
        control.pop("manifest", None)
    if "flow" in b:  # a UI flow test: start from the pristine ticket and file
        FLOW.clear()
        FLOW.update(json.loads(json.dumps(FLOW0)))
        ISSUE.clear()
        ISSUE.update(json.loads(json.dumps(ISSUE0)))
        control["att"] = "1-1"
    control.update(b)
    return control


@ctl.get("/state")
async def state():
    rows = await JOBS.call("flow_job_get", control.get("flow_scope", FLOW_SCOPE))
    return {**control, "send_calls": len(fake.send_calls),
            "jobs": {j["id"]: j["status"] for j in rows}, "flow_jobs": rows}


@ctl.post("/message")
async def message(request: Request):
    """A live tag (new or edited), as Telegram delivers one that mentions us. `file`: {name, body} attaches a document
    (Việc cần xử lý › the file's chip downloads `body`)."""
    b = await request.json()
    m = msg(b["chat"], b["id"], b["text"], edit=b.get("edit"), sender=b.get("sender", "7"))
    m.date = datetime.now(UTC)
    if f := b.get("file"):
        data = f.get("body", "").encode()
        m.media_kind, m.file = "document", FileInfo(name=f["name"], size=len(data), mime="text/markdown")
        fake.files[(m.chat_id, m.message_id)] = (m.file, data)
    await app.state.bridge.on_mention(m, TITLES[b["chat"]], "supergroup")
    return {"ok": True}


@ctl.post("/group")
async def group(request: Request):
    """A live group message for Lắng nghe (bridge.on_group): `reply_to` answers a kept message; release words go to
    tab Release."""
    b = await request.json()
    m = msg(b["chat"], b["id"], b["text"], sender=b.get("sender", "7"))
    m.date, m.reply_to_id = datetime.now(UTC), b.get("reply_to")
    await app.state.bridge.on_group(m, TITLES[b["chat"]])
    return {"ok": True}


@ctl.post("/delete")
async def delete(request: Request):
    b = await request.json()
    await app.state.bridge.on_deleted(b["chat"], [b["id"]])
    return {"ok": True}


TITLES = {A: "Nhóm Dự án", B: "Nhóm Bạn bè"}

# Tài liệu (docs.spec): the real library over folders in the temp dir. DOCS holds `files`; EXTRA (`extra`: true) one
# more folder, which `extra: "gone"` deletes before the sync, as an unplugged drive (its docs stay, with an error);
# `kb_cache`: true adds a Knowledge Base article of a project not in the sources (the Agent's hidden cache);
# `kb`: true serves project VA's Knowledge Base tree (KB below) in place of YouTrack, to pick branches in Nguồn;
# `kb_articles`: the chosen branches, set directly.
# outside `tmp` (the app's root): the library skips the app's own dirs (Settings.guarded_dirs)
_side = Path(tempfile.mkdtemp(prefix="td-e2e-docs-"))
DOCS, EXTRA = _side / "docs-e2e", _side / "docs-e2e-extra"
KB = {"VA-A-1": ("Bán V2 · Bàn giao", None), "VA-A-2": ("FE / Mobile", "VA-A-1"),
      "VA-A-3": ("Đợt 1a — Khảo sát", "VA-A-2"), "VA-A-4": ("Sprint tuần 3", None)}  # fmt: skip
ORDINAL = {"VA-A-4": 0, "VA-A-1": 1}  # YouTrack's tree order: not by title
# what VA-A-3's foot reads: the ticket it names, the ticket and article naming it (YouTrack's mentions)
ISSUES = {"VA-12": "Điều kiện giải ngân", "VA-30": "Màn khảo sát V2"}


def kb_yt(real):
    def row(aid: str, **more) -> dict:
        title, parent = KB[aid]
        return {"idReadable": aid, "summary": title, "updated": 1, "ordinal": ORDINAL.get(aid),
                "parentArticle": {"idReadable": parent} if parent else None, **more}  # fmt: skip

    def page(rows: list, params: dict) -> list:
        return rows[params["$skip"] : params["$skip"] + params["$top"]]

    def issues(ids) -> list:
        return [{"idReadable": i, "summary": ISSUES[i], "resolved": None} for i in ids]

    async def yt(path, **params):
        if path == "/api/admin/projects":
            return page([{"id": "0-1", "shortName": "VA", "name": "Bán V2"}], params)
        if path == "/api/admin/projects/VA/articles":
            return page([row(a) for a in KB], params)
        if path.startswith("/api/articles/") and (aid := path.rsplit("/", 1)[1]) in KB:
            more = " Xem VA-12 và VA-A-4." if aid == "VA-A-3" else ""
            return row(aid, content=f"Nội dung bài {KB[aid][0]}, giải ngân theo nhánh.{more}")
        if path == "/api/articles" and params.get("query") == '"VA-A-3"':
            return page([row("VA-A-3"), row("VA-A-4")], params)
        if path == "/api/issues" and params.get("query") == "issue id: VA-12":
            return issues(["VA-12"])
        if path == "/api/issues" and params.get("query") == "mentions: VA-A-3":
            return page(issues(["VA-30"]), params)
        return await real(path, **params)

    return yt


@ctl.post("/docs")
async def docs_(request: Request):
    b = await request.json()
    DOCS.mkdir(exist_ok=True)
    for name, text in b.get("files", {}).items():  # "api/mua.md": in a sub-folder (the list's tree)
        (DOCS / name).parent.mkdir(parents=True, exist_ok=True)
        (DOCS / name).write_text(text, encoding="utf-8")
    extra = b.get("extra")
    if extra is True:
        EXTRA.mkdir(exist_ok=True)
        (EXTRA / "so-tay.md").write_text("# Sổ tay\n\nGhi chú nội bộ của nhóm.\n", encoding="utf-8")
    elif extra == "gone" and EXTRA.exists():
        for f in EXTRA.iterdir():
            f.unlink()
        EXTRA.rmdir()
    lib = app.state.docs
    if b.get("kb") and not control.get("kb"):
        control["kb"] = control["yt"] = True
        app.state.yt.yt = kb_yt(app.state.yt.yt)
        app.state.yt._cache.pop("projects", None)  # an empty list cached before this YouTrack had a project
    if "yt_base" in b:  # the KB articles' YouTrack link (Dùng tài liệu › Hỏi trong Q&A nhóm); "" takes it away
        app.state.yt.base = b["yt_base"]
    if b.get("kb_cache"):  # an article the AI Agent opened, its project not in the sources
        text = "# XO-A-1 Bài ngoài nguồn\n\nAgent đã mở."
        await lib.put("yt_article", "XO-A-1", "Bài ngoài nguồn", text, updated_at=1)
    await lib.set_sources([], [str(DOCS), *([str(EXTRA)] if extra else [])], articles=b.get("kb_articles"))
    await doc_sync.run(lib, app.state.yt)
    return {"errors": lib.errors}


async def main():
    async def seed():
        while not hasattr(app.state, "store") or app.state.bridge.state != "connected":
            await asyncio.sleep(0.05)
        # The app keeps only tags: A's last 10 and all of B's are tags (pending), the rest is live history.
        now = datetime.now(UTC)
        tags = [m for m in fake.history[A] if m.message_id > 110] + fake.history[B]
        for k, m in enumerate(tags):
            m.date = now - timedelta(minutes=len(tags) - k)
        found = [(TITLES[m.chat_id], "supergroup", m, False) for m in tags]
        await app.state.db.write(app.state.store.store_mentions, found)
        # Tab Lắng nghe: what B's first sender wrote, kept but hidden until a Lắng nghe tab lists them.
        po = fake.history[B][0].sender_id
        theirs = [(TITLES[m.chat_id], m) for m in tags if m.sender_id == po]
        await app.state.db.write(app.state.store.watch_store, theirs)
        # A read-only AI Agent session that never ran: its composer's "Cho sửa code" (inbox.spec).
        await app.state.db.write(app.state.store.add_task, "20260101-000000-e2e001", None, None, str(tmp),
                                 "Phiên plan e2e", title="Phiên plan e2e")  # fmt: skip

    main_srv = uvicorn.Server(
        uvicorn.Config(Faults(app), host="127.0.0.1", port=PORT, log_level="warning")
    )
    ctl_srv = uvicorn.Server(uvicorn.Config(ctl, host="127.0.0.1", port=CONTROL_PORT, log_level="warning"))
    await asyncio.gather(main_srv.serve(), ctl_srv.serve(), seed())


if __name__ == "__main__":
    asyncio.run(main())
