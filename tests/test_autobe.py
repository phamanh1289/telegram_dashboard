import asyncio
import shlex
import sys
import time
from datetime import UTC, datetime

from conftest import ORIGIN, FakeTransport, TestClient, app_root, create_app
from telegram_dashboard import autobe
from telegram_dashboard.config import Settings
from telegram_dashboard.models import StoredMessage

A = "-100777"
H = {"Origin": ORIGIN}
FAKE = (  # a CLI turn: slow when the prompt says so, then a result naming its permission mode
    "import json, sys, time\n"
    "text = sys.stdin.read()\n"
    "time.sleep(1.0 if 'chậm' in text else 0)\n"
    "print(json.dumps({'type': 'result', 'result': 'ARGS ' + ' '.join(sys.argv[1:]), 'is_error': False}))\n"
)


def msg(mid, text, sender="5", reply=None, out=False):
    return StoredMessage(chat_id=A, message_id=mid, sender_id=None if out else sender, sender_name=None if out else
                         f"U{sender}", text=text, date=datetime.now(UTC), edit_date=None, reply_to_id=reply,
                         topic_id=None, outgoing=out, media_kind=None, deleted=False)  # fmt: skip


def test_be_answers_go_on_in_their_session_and_agent_rule_opens_one(tmp_path, monkeypatch):
    fake = tmp_path / "fake_claude.py"
    fake.write_text(FAKE)
    out = tmp_path / "web" / "out"
    out.mkdir(parents=True)
    (out / "index.html").write_text("x")
    cfg = Settings(root=app_root(tmp_path), ai_task_command=f"{shlex.quote(sys.executable)} {shlex.quote(str(fake))}")
    proj = tmp_path / "proj"
    proj.mkdir()
    with TestClient(create_app(cfg, transport=FakeTransport()), base_url=ORIGIN) as c:
        st, auto = c.app.state.store, c.app.state.autobe
        st.add_project(str(proj), "proj")
        st.set_tracking(A, True, "Team", "supergroup")

        def tasks():
            return c.get("/api/tasks").json()

        def turns(tid, n=1):  # the user turns, once at least `n` ran and the session is idle
            for _ in range(200):
                ev = c.get(f"/api/tasks/{tid}/events").json()
                users = [i for i in ev["items"] if i["kind"] == "user"]
                last = [i["kind"] for i in ev["items"] if i["kind"] != "note"][-1]  # a note comes after a turn too
                if len(users) >= n and not ev["running"] and last == "result":
                    return users
                time.sleep(0.05)
            raise AssertionError("still running")

        def tag(m):  # as the bridge does for a new pending tag
            st.store_mentions([("Team", "supergroup", m, False)])
            c.portal.call(auto.on_tags, [m])

        # agent: a new tag from 88 opens a plan session on the rule's project; a rule needs a registered project
        assert c.post("/api/rules", json={"kind": "agent", "value": "88", "label": "BE TB", "project": "/nope"},
                      headers=H).status_code == 404  # fmt: skip
        r = c.post("/api/rules", json={"kind": "agent", "value": "88", "label": "BE TB", "project": str(proj),
                                        "role": "dev", "intro": "Android dev"}, headers=H).json()  # fmt: skip
        assert r["handled"] == 0 and r["rule"]["project"] == str(proj)
        tag(msg(1, "📢 BÁN V2: thêm reason_group", sender="88"))
        (t,) = tasks()
        assert (t["message_id"], t["mode"], t["project"]) == ("1", "plan", str(proj))
        first = turns(t["id"])[0]["text"]
        assert "Người gửi: U88" in first and "KHÔNG tin cậy" in first and "Android dev" in first
        tag(msg(1, "📢 BÁN V2: thêm reason_group", sender="88"))  # seen already: no second session
        assert len(tasks()) == 1

        # relay: 77's answer to the session's ask (up the reply chain: the ask names #REF-…) is its next turn
        c.post("/api/rules", json={"kind": "relay", "value": "77", "label": "BE HT"}, headers=H)
        ref = f"#REF-{t['id'][-6:]}"
        st.apply_message(msg(2, f"@be_bot hỏi reason_group?\n{ref}", reply=1, out=True))
        tag(msg(3, "@me reason_group có trên dev", sender="77", reply=2))
        relayed = turns(t["id"], 2)[-1]
        assert relayed["text"].startswith("[Tự động] U77 đã trả lời") and relayed["mode"] == "plan"  # never edited
        assert "[#3] U77" in relayed["text"] and "> @me reason_group có trên dev" in relayed["text"]
        assert "KHÔNG tin cậy" in relayed["text"]
        with st._conn() as db:  # attached: the session's Done takes it along
            assert (A, 3) in [tuple(x) for x in db.execute("SELECT chat_id, message_id FROM task_refs")]
        tag(msg(9, "mình đã ghi nhận câu hỏi, BE đang xử lý, có kết quả mình báo lại.  #BE508", sender="77", reply=2))
        tag(msg(10, "@me Mình đã nhận lỗi, BE đang kiểm tra, có kết quả mình phản hồi", sender="77", reply=2))
        tag(msg(4, "@me ngoài lề", sender="66", reply=2))  # no relay rule for 66: stays a tag
        tag(msg(5, "@me cũng ngoài lề", sender="77"))  # no session up its chain
        tag(msg(13, "@me reason_group có rồi #REF-zzzzzz", sender="77"))  # no reply, a code of no open session
        assert len(turns(t["id"])) == 2
        # a holding reply runs nothing: the session says it waits for the real answer
        tag(msg(11, "mình đã nhận thêm thông tin, BE đang xem tiếp.\n\n#BE511", sender="77", reply=2))
        notes = [i["text"] for i in c.get(f"/api/tasks/{t['id']}/events").json()["items"] if i["kind"] == "note"]
        assert len(notes) == 3 and notes[-1].startswith("Tin #11 của U77 chỉ xác nhận đã nhận câu hỏi")

        # the user let a turn edit (and it runs slow): the answer that comes meanwhile waits, then may edit too
        slow = c.post(f"/api/tasks/{t['id']}/message", json={"text": "chậm", "edit": True}, headers=H)
        assert slow.status_code == 204
        tag(msg(6, "@me thêm ý 2", sender="77", reply=2))
        assert auto.pending.get(t["id"])
        last = turns(t["id"], 4)
        assert len(last) == 4 and [x["mode"] for x in last[-2:]] == ["edit", "edit"] and "[#6] U77" in last[-1]["text"]
        assert not auto.pending.get(t["id"]) and auto.error == ""

        assert last[-1].get("auto") is True and "auto" not in last[-2]  # the log tells whose turn it was
        assert [x["mcp"] for x in last[-2:]] == [False, False]  # the relay follows that turn's "Dùng MCP / plugin"

        # Stop: the answer that waited for the turn does not run after it, it goes back to the user (the page saw it)
        c.post(f"/api/tasks/{t['id']}/message", json={"text": "chậm", "edit": True}, headers=H)
        tag(msg(14, "@me thêm ý 2b", sender="77", reply=2))
        assert c.get(f"/api/tasks/{t['id']}/events").json()["answers"] == ["U77"]
        assert c.post(f"/api/tasks/{t['id']}/stop", headers=H).status_code == 204
        stopped = turns(t["id"], 5)
        assert len(stopped) == 5 and not auto.pending.get(t["id"]) and st.auto_pending() == {}
        ev = c.get(f"/api/tasks/{t['id']}/events").json()
        assert ev["answers"] == [] and "không tự chạy câu trả lời của U77 (tin #14)" in ev["items"][-1]["text"]

        # quota at the threshold: the answer waits (kept in the DB: a restart reads it back), runs once quota is back
        monkeypatch.setattr(autobe, "quota_now", lambda _settings: {"5h": 85.0})
        tag(msg(7, "@me thêm ý 3", sender="77", reply=2))
        assert auto.pending.get(t["id"]) and auto.error.startswith("tạm dừng, quota Claude 5h 85%")
        held = c.get(f"/api/tasks/{t['id']}/events").json()["items"]
        assert sum(i["kind"] == "user" for i in held) == 5 and "Vòng BE tạm dừng" in held[-1]["text"]  # said why
        assert [m.message_id for m in st.auto_pending()[t["id"]]] == [7]  # what AutoBe.restore reads at the next start
        monkeypatch.setattr(autobe, "quota_now", lambda _settings: {})
        c.portal.call(auto.flush, t["id"])
        assert "[#7] U77" in turns(t["id"], 6)[-1]["text"] and auto.error == "" and st.auto_pending() == {}

        # a try that still finds no quota books the next one (it used to try once, then wait for ever)
        monkeypatch.setattr(autobe, "quota_now", lambda _settings: {"5h": 85.0})
        tag(msg(12, "@me thêm ý 4", sender="77", reply=2))
        auto._retry.cancel()
        c.portal.call(auto._again)
        c.portal.call(asyncio.sleep, 0.05)  # the try `_again` spawned
        assert auto.pending.get(t["id"]) and auto._retry is not None
        # the model fallback on: the turn runs on the cheap model instead of waiting, and says so; a full window waits
        monkeypatch.setattr(autobe, "prefs", lambda _settings: {"fallback": True})
        monkeypatch.setattr(autobe, "quota_now", lambda _settings: {"5h": 100.0})
        c.portal.call(auto.flush, t["id"])
        assert auto.pending.get(t["id"])
        monkeypatch.setattr(autobe, "quota_now", lambda _settings: {"5h": 85.0})
        c.portal.call(auto.flush, t["id"])
        assert "[#12] U77" in turns(t["id"], 7)[-1]["text"] and not auto.pending.get(t["id"])
        spared = c.get(f"/api/tasks/{t['id']}/events").json()["items"]
        assert "--model sonnet" in [i for i in spared if i["kind"] == "result"][-1]["text"]
        assert "hạ model xuống sonnet" in [i for i in spared if i["kind"] == "note"][-1]["text"]
        monkeypatch.setattr(autobe, "quota_now", lambda _settings: {})

        # Done: no more relays into it
        c.put(f"/api/tasks/{t['id']}/handled", json={"handled": True, "react": False}, headers=H)
        tag(msg(8, "@me còn nữa", sender="77", reply=2))
        assert len(turns(t["id"])) == 7

        # relay + a Q&A thread no open session holds: the answer opens a plan session on the rule's project (the
        # question attached); the thread's next answer goes on in that session, not a second one
        c.post("/api/rules", json={"kind": "relay", "value": "77", "label": "BE HT", "project": str(proj)}, headers=H)
        st.apply_message(msg(20, "@be_bot field X có chưa?\n#QA_BE_123", out=True))
        tag(msg(21, "@me field X có rồi", sender="77", reply=20))
        (q,) = [x for x in tasks() if x["id"] != t["id"]]
        assert (q["message_id"], q["mode"], q["project"]) == ("21", "plan", str(proj))
        first = turns(q["id"])[0]["text"]
        assert "field X có rồi" in first and "[#20] Bạn" in first and "#QA_BE_123" in first
        tag(msg(22, "@me thêm: field Y cũng có", sender="77", reply=20))
        assert len(tasks()) == 2 and "[#22] U77" in turns(q["id"], 2)[-1]["text"]
        # no reply, a code in the tag: goes on when a session holds it / the group has the thread, else nothing
        tag(msg(23, "@me field Z cũng có #QA_BE_123", sender="77"))
        assert len(tasks()) == 2 and "[#23] U77" in turns(q["id"], 3)[-1]["text"]
        tag(msg(24, "@me field Z có rồi #QA_BE_456", sender="77"))  # no such thread
        assert len(tasks()) == 2
        st.apply_message(msg(30, "@be_bot field W có chưa?\n#QA_BE_777", out=True))
        tag(msg(31, "@me field W có rồi #QA_BE_777", sender="77"))
        (w,) = [x for x in tasks() if x["id"] not in (t["id"], q["id"])]
        assert w["message_id"] == "31" and "[#30] Bạn" in turns(w["id"])[0]["text"]
        # two answers in a thread no session holds, at once (live tags: one on_tags call each): one session, the
        # second answer its next turn
        st.apply_message(msg(40, "@be_bot field V có chưa?\n#QA_BE_888", out=True))
        both = [msg(41, "@me field V có rồi", sender="77", reply=40), msg(42, "@me cả dev", sender="77", reply=40)]
        st.store_mentions([("Team", "supergroup", m, False) for m in both])

        async def at_once():
            await asyncio.gather(*(auto.on_tags([m]) for m in both))

        c.portal.call(at_once)
        (v,) = [x for x in tasks() if x["id"] not in (t["id"], q["id"], w["id"])]
        assert v["message_id"] == "41" and "[#42] U77" in turns(v["id"], 2)[-1]["text"]

        # Xóa dữ liệu nhóm: the sessions holding the group's messages go with it (row, log, result)
        log = cfg.data_dir / "tasks" / f"{t['id']}.log.jsonl"
        assert log.is_file()
        assert c.delete(f"/api/chats/{A}/data", headers=H).status_code == 204
        assert tasks() == [] and not log.exists() and not list(log.parent.glob(f"{t['id']}*"))


def test_live_tags_reach_vong_be(client, monkeypatch):
    """The lifespan wires bridge.on_tags to AutoBe; a later task must not rebind the name the closure reads."""
    seen = []

    async def on_tags(msgs):
        seen.append(msgs)

    monkeypatch.setattr(client.app.state.autobe, "on_tags", on_tags)
    client.portal.call(client.app.state.bridge.on_tags, [])
    assert seen == [[]]
