"""Tab PO/PM: every message of the people Settings › Lắng nghe PO/PM lists, with read / edited / deleted."""

import asyncio
from datetime import UTC, datetime

from conftest import ORIGIN, A, msg

H = {"Origin": ORIGIN}


def _items(client):
    return [(i["message"]["message_id"], i["message"]["text"], i["seen"], i["edited"], i["message"]["deleted"])
            for i in client.get("/api/watch").json()]  # fmt: skip


def test_watch_keeps_listed_senders_and_reopens_on_edit_or_delete(client):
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

    store.watch_seen([(A, 1)], True)
    assert store.watch_deleted(None, [1]) == 1  # basic-group deletion: no chat id
    assert _items(client)[0][2] is False and _items(client)[0][4] is True

    rule = next(r for r in client.get("/api/rules").json() if r["kind"] == "watch")
    assert rule["group"] == "PO/PM"  # no tab given (or saved before tabs): PO/PM
    client.delete(f"/api/rules/{rule['id']}", headers=H)
    assert _items(client) == [] and bridge.watching == set()  # off the list: hidden, kept for a re-add


def test_done_on_a_po_tag_marks_it_read(client):
    store = client.app.state.store
    client.post("/api/rules", json={"kind": "watch", "value": "44", "label": "Lan Anh PO"}, headers=H)
    m = msg(A, 5, "@me check giúp", sender="44")
    store.store_mentions([("Alpha", "supergroup", m, False)])  # a tag of theirs, also kept for PO/PM
    store.watch_store([("Alpha", m)])
    assert _items(client)[0][2] is False
    client.put(f"/api/chats/{A}/messages/5/handled", json={"handled": True}, headers=H)
    assert _items(client)[0][2] is True


def test_watch_rule_keeps_its_tab(client):
    rule = {"kind": "watch", "value": "45", "label": "Minh iOS", "group": " Mobile "}
    client.post("/api/rules", json=rule, headers=H)
    groups = {r["value"]: r["group"] for r in client.get("/api/rules").json()}
    assert groups["45"] == "Mobile"
    client.post("/api/rules", json={"kind": "priority", "value": "46", "label": "X", "group": "Mobile"}, headers=H)
    assert {r["value"]: r["group"] for r in client.get("/api/rules").json()}["46"] == ""  # only watch has a tab


def test_tab_is_made_and_removed_in_one_go(client, monkeypatch):
    store, bridge = client.app.state.store, client.app.state.bridge
    added, changed = [], bridge.watch_changed

    async def spy(new=()):
        added.append(set(new))
        await changed(new)

    monkeypatch.setattr(bridge, "watch_changed", spy)
    people = [{"user_id": "44", "name": "Lan"}, {"user_id": "45", "name": "Minh"}]
    assert client.post("/api/watch/tabs", json={"name": "Mobile", "people": people}, headers=H).status_code == 204
    assert bridge.watching == {"44", "45"} and added == [{"44", "45"}]  # one pass looks both up
    r = client.post("/api/watch/tabs", json={"name": "mobile", "people": people[:1]}, headers=H)
    assert r.status_code == 409  # same name, any case: nothing written
    assert client.post("/api/watch/tabs", json={"name": "PO", "people": []}, headers=H).status_code == 422
    client.post("/api/watch/tabs", json={"name": "PO", "people": people[:1]}, headers=H)  # Lan moves to PO
    assert {r["value"]: r["group"] for r in client.get("/api/rules").json()} == {"44": "PO", "45": "Mobile"}
    assert added[-1] == set()  # already listened to: nothing read again
    assert client.delete("/api/watch/tabs", params={"name": "Mobile"}, headers=H).status_code == 204
    assert bridge.watching == {"44"} and store.watch_senders() == {"44"}
    assert client.delete("/api/watch/tabs", params={"name": "Mobile"}, headers=H).status_code == 404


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
    assert rows["2"]["answer_of"] == "1" and rows["2"]["release"] is False and rows["1"]["answer_of"] is None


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


def test_watch_release_from_anyone(client):
    client.app.state.store.watch_store([("Alpha", msg(A, 3, "golive 9h", sender="9"))], release=True)
    assert _watch(client)["3"]["release"] is True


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


async def test_on_group_reply_to_release_not_stored(env):
    await env.bridge.on_group(msg(A, 5, "golive 9h", sender="9"), "Alpha")
    await env.bridge.on_group(_reply(6, "ok", "8", 5), "Alpha")
    assert _row(env, 5)[5] is True and _row(env, 6) is None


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


async def test_on_group_release_notifies_once(env, monkeypatch):
    import telegram_dashboard.telegram.bridge as bridge_mod

    sent = []

    async def fake_notify(title, subtitle, body):
        sent.append(title)

    monkeypatch.setattr(bridge_mod, "notify_mac", fake_notify)
    env.bridge.notify = True
    for _ in range(2):
        await env.bridge.on_group(msg(A, 5, "golive 9h", sender="9"), "Alpha")
    await asyncio.sleep(0)
    assert sent == ["Release · Alpha"]


async def test_backfill_stores_release(env):
    async def fetch_release(cutoff):
        return [("Alpha", msg(A, 9, "golive 9h", sender="3"))]

    env.fake.fetch_release = fetch_release
    await env.bridge.backfill_mentions()
    await env.bridge.backfill_release()
    assert _row(env, 9)[5] is True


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


async def test_release_that_tags_me_notifies_once(env, monkeypatch):  # review I-8
    import telegram_dashboard.telegram.bridge as bridge_mod

    sent = []

    async def fake_notify(title, subtitle, body):
        sent.append(title)

    monkeypatch.setattr(bridge_mod, "notify_mac", fake_notify)
    env.bridge.notify = True
    await asyncio.gather(*[env.bridge.on_group(msg(A, 5, "golive 9h", sender="9"), "Alpha") for _ in range(3)])
    await env.bridge.on_group(msg(A, 6, "@me golive 9h", sender="9"), "Alpha", tagged=True)
    await asyncio.sleep(0)
    assert sent == ["Release · Alpha"]  # concurrent copies: one banner; a tag already notifies as a tag


async def test_release_search_error_keeps_the_tags(env):  # review I-1
    env.bridge._set_state("connected")
    tag = ("Alpha", "supergroup", msg(A, 7, "@me xem giúp", sender="7"), False)

    async def fetch_mentions(cutoff, **_):
        return [tag]

    async def fetch_release(cutoff):
        raise RuntimeError("search restricted")

    env.fake.fetch_mentions, env.fake.fetch_release = fetch_mentions, fetch_release
    assert await env.bridge.backfill_mentions() is None  # the tags are complete
    assert env.store.get_message(A, 7) is not None
    assert await env.bridge.backfill_release() is not None  # retried later, on its own


async def test_release_flood_retries_only_the_release_search(env):  # review I-2
    from telegram_dashboard.telegram.bridge import PartialBackfill

    env.bridge._set_state("connected")
    scans, tries = [], []

    async def fetch_mentions(cutoff, **_):
        scans.append(cutoff)
        return []

    async def fetch_release(cutoff):
        tries.append(cutoff)
        if len(tries) == 1:
            raise PartialBackfill([("Alpha", msg(A, 8, "golive 9h", sender="9"))], 3)
        return [("Alpha", msg(A, 9, "hotfix 1.2.1", sender="9"))]

    env.fake.fetch_mentions, env.fake.fetch_release = fetch_mentions, fetch_release
    await env.bridge.backfill_mentions()
    assert await env.bridge.backfill_release() is not None  # cut short: what it read is kept
    assert _row(env, 8)[5] is True
    assert await env.bridge.backfill_release() is None
    assert _row(env, 9)[5] is True and len(scans) == 1 and env.bridge._release_due is None
