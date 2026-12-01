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
    store.watch_store([("Alpha", msg(A, 1, "đổi màu nút", sender="44"))])  # refetched, same version
    assert _items(client)[0][2:4] == (True, False)
    store.watch_store([("Alpha", msg(A, 1, "đổi màu nút", edit=100, sender="44"))])  # edit_date only (reaction…)
    assert _items(client)[0][2:4] == (True, False)
    store.watch_store([("Alpha", msg(A, 1, "đổi màu nút sang xanh", edit=200, sender="44"))])  # they changed it
    assert _items(client) == [("1", "đổi màu nút sang xanh", False, True, False)]

    store.watch_seen([(A, 1)], True)
    assert store.watch_deleted(None, [1]) == 1  # basic-group deletion: no chat id
    assert _items(client)[0][2] is False and _items(client)[0][4] is True

    rule = next(r for r in client.get("/api/rules").json() if r["kind"] == "watch")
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
