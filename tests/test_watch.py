"""Lắng nghe: every message of the people it listens to, with read / edited; deleted ones dropped."""

from datetime import UTC, datetime

from conftest import ORIGIN, A, msg

H = {"Origin": ORIGIN}


def _items(client):
    return [(i["message"]["message_id"], i["message"]["text"], i["seen"], i["edited"], i["message"]["deleted"])
            for i in client.get("/api/watch").json()]  # fmt: skip


def test_watch_keeps_listed_senders_reopens_on_edit_and_drops_deleted(client):
    store, bridge = client.app.state.store, client.app.state.bridge
    r = client.post("/api/rules", json={"kind": "watch", "value": "44", "label": "Lan Anh PO"}, headers=H)
    assert r.status_code == 200
    assert bridge.watching == {"44"}
    store.watch_store([("Alpha", msg(A, 1, "đổi màu nút", sender="44")), ("Alpha", msg(A, 2, "ai đó", sender="7"))])
    assert _items(client) == [("1", "đổi màu nút", False, False, False)]  # sender 7 is not listed

    r = client.put("/api/watch/seen", json={"items": [{"chat_id": A, "message_id": "1"}], "seen": True}, headers=H)
    assert r.status_code == 204 and _items(client)[0][2] is True
    rev = store.watch_rev
    store.watch_store([("Alpha", msg(A, 1, "đổi màu nút", sender="44"))])  # refetched, same version
    assert _items(client)[0][2:4] == (True, False) and store.watch_rev == rev  # nothing new: the page is not told
    store.watch_store([("Alpha", msg(A, 1, "đổi màu nút", edit=100, sender="44"))])  # edit_date only (reaction…)
    assert _items(client)[0][2:4] == (True, False)
    store.watch_store([("Alpha", msg(A, 1, "đổi màu nút sang xanh", edit=200, sender="44"))])  # they changed it
    assert _items(client) == [("1", "đổi màu nút sang xanh", False, True, False)] and store.watch_rev > rev  # to SSE

    assert store.watch_deleted(None, [1]) == 0  # no chat id (basic group / private chat): a supergroup's id 1 stays
    assert store.watch_deleted(A, [1]) == 1
    assert _items(client) == []  # deleted on Telegram: off the page

    store.watch_store([("Alpha", msg(A, 3, "thêm màn", sender="44"))])
    rule = next(r for r in client.get("/api/rules").json() if r["kind"] == "watch")
    client.delete(f"/api/rules/{rule['id']}", headers=H)
    assert _items(client) == [] and bridge.watching == set()  # off the list: hidden, kept for a re-add


def test_done_tag_leaves_the_page(client):
    store = client.app.state.store
    client.post("/api/rules", json={"kind": "watch", "value": "44", "label": "Lan Anh PO"}, headers=H)
    m = msg(A, 5, "@me check giúp", sender="44")
    store.store_mentions([("Alpha", "supergroup", m, False)])  # a tag of theirs, also kept for PO/PM
    store.watch_store([("Alpha", m)])
    assert _items(client)[0][2] is False
    client.put(f"/api/chats/{A}/messages/5/handled", json={"handled": True}, headers=H)
    assert _items(client) == []  # done: off the page
    client.put(f"/api/chats/{A}/messages/5/handled", json={"handled": False}, headers=H)
    assert _items(client)[0][0] == "5"  # undo brings it back


def test_watch_rule_keeps_its_tab(client):
    rule = {"kind": "watch", "value": "45", "label": "Minh iOS", "group": " Mobile "}
    client.post("/api/rules", json=rule, headers=H)
    groups = {r["value"]: r["group"] for r in client.get("/api/rules").json()}
    assert groups["45"] == "Mobile"
    client.post("/api/rules", json={"kind": "priority", "value": "46", "label": "X", "group": "Mobile"}, headers=H)
    assert {r["value"]: r["group"] for r in client.get("/api/rules").json()}["46"] == ""  # only watch has a tab


async def test_added_people_alone_are_looked_up(env):
    env.bridge._set_state("connected")
    asked = []

    async def fetch_watch(cutoff, senders):
        asked.append(senders)
        return [("Alpha", msg(A, 9, "mới", sender="45"))]

    env.fake.fetch_watch = fetch_watch
    env.store.add_rule("watch", "44", "Lan")
    env.store.add_rule("watch", "45", "Minh")
    await env.bridge.watch_changed({"45"})
    await env.bridge.watch_changed({"45"})  # two adds before the pass: one pass
    assert await env.bridge.backfill_watch() is None
    assert asked == [frozenset({"45"})] and env.bridge._watch_new == set()  # Lan (44) and the tags not read again
    assert [m.message_id for _, m, *_ in env.store.list_watched()] == [9]


def test_watched_list_is_capped_per_person(client):
    store = client.app.state.store
    for uid in ("44", "45"):
        store.add_rule("watch", uid, uid)
    chatty = [("Alpha", msg(A, i, "x", sender="44")) for i in range(1, 6)]
    store.watch_store([*chatty, ("Alpha", msg(A, 9, "y", sender="45"))])
    rows = store.list_watched(limit=2)
    assert sorted(m.sender_id for _, m, *_ in rows) == ["44", "44", "45"]  # 45's one message stays in


def _watch(client, **params):
    return {i["message"]["message_id"]: i for i in client.get("/api/watch", params=params).json()}


def _ask(client, who="44"):
    client.post("/api/rules", json={"kind": "watch", "value": who, "label": "Lan Anh PO"}, headers=H)
    client.app.state.store.watch_store([("Alpha", msg(A, 1, "status null thì app hiện gì?", sender=who))])


def test_watch_answer_from_outsider_listed_under_question(client):
    _ask(client)
    answer = msg(A, 2, "ẩn badge", sender="7").model_copy(update={"reply_to_id": 1})
    client.app.state.store.watch_store([("Alpha", answer)], answer_of=1)
    rows = _watch(client)
    assert rows["2"]["answer_of"] == "1" and rows["1"]["answer_of"] is None


def test_watch_answer_drops_when_asker_removed(client):
    _ask(client)
    client.app.state.store.watch_store([("Alpha", msg(A, 2, "ẩn badge", sender="7"))], answer_of=1)
    rule = next(r for r in client.get("/api/rules").json() if r["kind"] == "watch")
    client.delete(f"/api/rules/{rule['id']}", headers=H)
    assert _watch(client) == {}  # no orphan answer


def test_watch_pulls_question_older_than_range(client):
    _ask(client)  # the question: 2026-01-01
    later = msg(A, 2, "ẩn badge", sender="7").model_copy(update={"date": datetime(2026, 1, 20, tzinfo=UTC)})
    client.app.state.store.watch_store([("Alpha", later)], answer_of=1)
    assert set(_watch(client, since="2026-01-19T00:00:00Z")) == {"1", "2"}


def test_answer_parent(client):
    store = client.app.state.store
    _ask(client)
    assert store.answer_parent(A, 1) == ("44", 1) and store.answer_parent(A, 99) is None
    store.watch_store([("Alpha", msg(A, 2, "ẩn badge", sender="7"))], answer_of=1)
    assert store.answer_parent(A, 2) == ("7", 1)  # an answer: its sender, and the thread's question
    rule = next(r for r in client.get("/api/rules").json() if r["kind"] == "watch")
    client.delete(f"/api/rules/{rule['id']}", headers=H)
    assert store.answer_parent(A, 1) is None


def _row(env, mid):
    return next((r for r in env.store.list_watched() if r[1].message_id == mid), None)


async def _asked(env):
    env.store.add_rule("watch", "44", "Lan")
    env.store.add_rule("watch", "55", "Minh")
    env.bridge.watching = env.store.watch_senders()
    await env.bridge.on_group(msg(A, 1, "status null thì sao?", sender="44"), "Alpha")


def _reply(mid, text, sender, to, **kw):
    return msg(A, mid, text, sender=sender, **kw).model_copy(update={"reply_to_id": to})


async def test_on_group_answer_from_other_tab_person(env):
    await _asked(env)
    await env.bridge.on_group(_reply(2, "ẩn badge", "55", 1), "Alpha")
    assert _row(env, 2)[4] == 1


async def test_on_group_self_reply_is_not_answer(env):
    await _asked(env)
    await env.bridge.on_group(_reply(2, "à quên, thêm nữa", "44", 1), "Alpha")
    assert _row(env, 2) is not None and _row(env, 2)[4] is None


async def test_on_group_release_words_from_others_not_kept(env):  # Lắng nghe › Release is gone
    await env.bridge.on_group(msg(A, 5, "golive 9h", sender="9"), "Alpha")
    assert _row(env, 5) is None


async def test_on_group_outsider_answer_edit_reopens(env):
    await _asked(env)
    await env.bridge.on_group(_reply(2, "ẩn badge", "7", 1), "Alpha")
    env.store.watch_seen([(A, 2)], True)
    await env.bridge.on_group(_reply(2, "hiện badge xám", "7", 1, edit=300), "Alpha", edit=True)
    assert _row(env, 2)[2:5] == (False, True, 1)


async def test_on_group_skips_other_chatter(env):
    await _asked(env)
    await env.bridge.on_group(msg(A, 3, "trưa nay ăn gì", sender="8"), "Alpha")
    assert _row(env, 3) is None


async def test_on_group_back_and_forth_stays_in_the_card(env):
    await _asked(env)  # 44 asks (A/1)
    await env.bridge.on_group(_reply(2, "null là đơn nháp", "7", 1), "Alpha")  # an outsider answers
    await env.bridge.on_group(_reply(3, "OK chốt ẩn badge", "44", 2), "Alpha")  # the asker confirms on that answer
    await env.bridge.on_group(_reply(4, "đã deploy fix", "8", 2), "Alpha")  # another outsider follows up on it
    assert _row(env, 3)[4] == 1 and _row(env, 4)[4] == 1  # answer_of: the thread's question


async def test_back_and_forth_leaves_no_orphan(env):  # review I-3
    await _asked(env)
    await env.bridge.on_group(_reply(2, "null là đơn nháp", "7", 1), "Alpha")
    await env.bridge.on_group(_reply(3, "đã sửa xong", "8", 2), "Alpha")
    env.store.remove_rule(next(r["id"] for r in env.store.list_rules() if r["value"] == "44"))
    assert {r[1].message_id for r in env.store.list_watched()} == set()
    await env.bridge.on_group(_reply(4, "còn ai hỏi không", "8", 2), "Alpha")  # the thread is no one's now
    assert _row(env, 4) is None


async def test_forum_topic_root_is_not_a_question(env):  # review I-7: a topic message "replies" to the topic root
    await _asked(env)  # A/1 by 44
    topic_msg = msg(A, 2, "trong topic", sender="7", topic=1).model_copy(update={"reply_to_id": 1})
    await env.bridge.on_group(topic_msg, "Alpha")
    assert _row(env, 2) is None


def test_watch_message_photo_opens(client, monkeypatch):
    """A Lắng nghe message is in `watched`, not `messages`: its photo still loads (not "[Ảnh, chưa tải]")."""
    store, bridge = client.app.state.store, client.app.state.bridge
    client.post("/api/rules", json={"kind": "watch", "value": "44", "label": "Lan Anh PO"}, headers=H)
    store.watch_store([("Alpha", msg(A, 9, "", sender="44").model_copy(update={"media_kind": "photo"}))])

    async def download(chat_id, message_id, dest):
        dest.write_bytes(b"jpg")
        return True

    monkeypatch.setattr(bridge, "download_photo", download)
    r = client.get(f"/api/chats/{A}/messages/9/photo")
    assert r.status_code == 200 and r.content == b"jpg"
    assert client.get(f"/api/chats/{A}/messages/8/photo").status_code == 404  # neither kept nor listened to


def test_read_all_marks_past_the_cap_and_keeps_filters(client):
    """Đọc hết marks what the per-person cap hides too (it came back later, still unread), within the filters."""
    store = client.app.state.store
    for uid in ("44", "45"):
        store.add_rule("watch", uid, uid)
    store.watch_store([("Alpha", msg(A, i, "x", sender="44")) for i in range(1, 5)])
    store.watch_store([("Alpha", msg(A, 9, "y", sender="45"))])
    store.watch_store([("Alpha", msg(A, 10, "trả lời", sender="7"))], answer_of=1)  # an answer to 44's question

    def seen():
        return {m.message_id: s for _, m, s, *_ in store.list_watched(limit=100)}

    later = datetime(2026, 1, 2, tzinfo=UTC).isoformat()
    assert client.put("/api/watch/seen-all", json={"since": later}, headers=H).status_code == 204
    assert not any(seen().values())  # out of the range: left alone
    client.put("/api/watch/seen-all", json={"sender_id": "44", "chat_ids": [A]}, headers=H)
    assert seen() == {1: True, 2: True, 3: True, 4: True, 10: True, 9: False}  # 45 is filtered out
