"""Tab PO/PM: every message of the people Settings › Lắng nghe PO/PM lists, with read / edited / deleted."""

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
    assert [m.message_id for _, m, _, _ in env.store.list_watched()] == [9]


def test_watched_list_is_capped_per_person(client):
    store = client.app.state.store
    for uid in ("44", "45"):
        store.add_rule("watch", uid, uid)
    chatty = [("Alpha", msg(A, i, "x", sender="44")) for i in range(1, 6)]
    store.watch_store([*chatty, ("Alpha", msg(A, 9, "y", sender="45"))])
    rows = store.list_watched(limit=2)
    assert sorted(m.sender_id for _, m, _, _ in rows) == ["44", "44", "45"]  # 45's one message stays in
