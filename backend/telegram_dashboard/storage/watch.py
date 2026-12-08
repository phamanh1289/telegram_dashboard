"""Tab Lắng nghe: every message of the people it listens to (rules `watch`), with what you read."""

import json
from datetime import datetime

from ..models import StoredMessage
from .common import _ts
from .tasks import _rule


class Watched:
    def watch_senders(self) -> set[str]:
        with self._conn() as c:
            return {r[0] for r in c.execute("SELECT value FROM rules WHERE kind='watch'")}

    def _watch_rules(self, c) -> list[dict]:
        return [_rule(r) for r in c.execute("SELECT * FROM rules WHERE kind='watch'")]

    def is_watched(self, chat_id: str, message_id: int) -> bool:
        with self._conn() as c:
            q = "SELECT 1 FROM watched WHERE chat_id=? AND message_id=?"
            return c.execute(q, (chat_id, message_id)).fetchone() is not None

    def kept_message(self, chat_id: str, message_id: int) -> StoredMessage | None:
        """A kept tag, else the Lắng nghe copy: the messages whose photo / file the page may open."""
        if (m := self.get_message(chat_id, message_id)) is not None:
            return m
        with self._conn() as c:
            q = "SELECT data, deleted FROM watched WHERE chat_id=? AND message_id=?"
            r = c.execute(q, (chat_id, message_id)).fetchone()
        if r is None:
            return None
        return StoredMessage.model_validate_json(r["data"]).model_copy(update={"deleted": bool(r["deleted"])})

    def answer_parent(self, chat_id: str, message_id: int) -> tuple[str, int] | None:
        """(its sender, the thread's question) of this kept message when a reply to it is kept as an answer: the
        question (itself, or the one it answers) was written by someone still listened to."""
        with self._conn() as c:
            r = c.execute(
                "SELECT p.sender_id, COALESCE(p.answer_of, p.message_id) FROM watched p JOIN watched q "
                "ON q.chat_id=p.chat_id AND q.message_id=COALESCE(p.answer_of, p.message_id) "
                "WHERE p.chat_id=? AND p.message_id=? AND q.sender_id IN (SELECT value FROM rules WHERE kind='watch')",
                (chat_id, message_id),
            ).fetchone()
        return (r[0], r[1]) if r else None

    def watch_store(self, found: list[tuple[str, StoredMessage]], *, answer_of: int | None = None) -> int:
        """Keep (chat title, message) pairs. A new one is unread; a newer edit with other text replaces the kept copy
        and is unread again (marked edited). A refetched same version changes nothing. Returns how many changed.
        `answer_of` marks every message given as an answer in the thread of that kept question; a kept one gains it,
        never loses it."""
        n = 0
        with self._conn(write=True) as c:
            for title, m in found:
                row = c.execute("SELECT edit_date, data, deleted FROM watched WHERE chat_id=? AND message_id=?",
                                (m.chat_id, m.message_id)).fetchone()  # fmt: skip
                data = m.model_dump_json(include=set(StoredMessage.model_fields) - {"sender_username"})
                if row is not None and answer_of:  # gains a mark: the page is told (watch_rev)
                    n += c.execute(
                        "UPDATE watched SET answer_of=? WHERE chat_id=? AND message_id=? AND answer_of IS NULL",
                        (answer_of, m.chat_id, m.message_id),
                    ).rowcount
                if row is None:
                    c.execute(
                        "INSERT INTO watched (chat_id,message_id,chat_title,sender_id,date,edit_date,data,answer_of) "
                        "VALUES (?,?,?,?,?,?,?,?)",
                        (m.chat_id, m.message_id, title, m.sender_id or "", _ts(m.date), _ts(m.edit_date), data,
                         answer_of),
                    )  # fmt: skip
                elif not row["deleted"] and (_ts(m.edit_date) or 0) > (row["edit_date"] or 0):
                    if StoredMessage.model_validate_json(row["data"]).text == m.text:
                        continue  # a reaction or a link preview bumps edit_date: nothing to read again
                    c.execute(
                        "UPDATE watched SET data=?, edit_date=?, chat_title=?, seen=0, edited=1 "
                        "WHERE chat_id=? AND message_id=?",
                        (data, _ts(m.edit_date), title, m.chat_id, m.message_id),
                    )
                else:
                    continue
                n += 1
        self.watch_rev += bool(n)
        return n

    def watch_deleted(self, chat_id: str | None, ids: list[int]) -> int:
        """They deleted it: kept but off the page. chat_id None: a basic group's deletion (message ids are unique per
        account there, not across supergroups: those are left alone, like apply_deletion)."""
        with self._conn(write=True) as c:
            return sum(
                c.execute("UPDATE watched SET deleted=1 WHERE message_id=? AND deleted=0 AND "
                          "(?2 IS NULL AND chat_id NOT LIKE '-100%' OR chat_id=?2)", (i, chat_id)).rowcount  # fmt: skip
                for i in ids
            )

    def list_watched(
        self, since: datetime | None = None, until: datetime | None = None, limit: int = 300
    ) -> list[tuple[str, StoredMessage, bool, bool, int | None]]:
        """(chat title, message, seen, edited, answer_of), newest first: what the people still listed wrote and the
        answers to it, neither deleted nor a tag of yours marked done; at most `limit` per sender, so a chatty person
        never pushes another's messages out. A question answered in the range comes too, however old (no answer
        without its question)."""
        listed = "SELECT value FROM rules WHERE kind='watch'"
        # gone from the page: deleted on Telegram, or a tag of yours marked done (Xong / answered)
        kept = ("w.deleted=0 AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.chat_id=w.chat_id "
                "AND m.message_id=w.message_id AND m.handled=1)")
        # answer_of is the thread's question (bridge.on_group): one level, however long the back-and-forth
        asked = (f"SELECT 1 FROM watched q WHERE q.chat_id=w.chat_id AND q.message_id=w.answer_of "
                 f"AND q.sender_id IN ({listed})")  # fmt: skip
        with self._conn() as c:
            rows = c.execute(
                "SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY sender_id ORDER BY date DESC) AS k "
                f"FROM watched w WHERE {kept} AND (sender_id IN ({listed}) OR EXISTS ({asked})) "
                "AND (?1 IS NULL OR date>=?1) AND (?2 IS NULL OR date<?2)) WHERE k<=?3 ORDER BY date DESC",
                (_ts(since), _ts(until), limit),
            ).fetchall()
            have = {(r["chat_id"], r["message_id"]) for r in rows}
            want = {(r["chat_id"], r["answer_of"]) for r in rows if r["answer_of"] is not None} - have
            one = f"SELECT * FROM watched w WHERE {kept} AND chat_id=? AND message_id=?"
            rows += [r for key in want for r in c.execute(one, key)]
        out = []
        for r in sorted(rows, key=lambda r: r["date"], reverse=True):
            m = StoredMessage.model_validate_json(r["data"])
            out.append((r["chat_title"], m, bool(r["seen"]), bool(r["edited"]), r["answer_of"]))
        return out

    def watch_seen(self, refs: list[tuple[str, int]], seen: bool) -> None:
        with self._conn(write=True) as c:
            c.executemany("UPDATE watched SET seen=? WHERE chat_id=? AND message_id=?",
                          [(int(seen), cid, mid) for cid, mid in refs])  # fmt: skip

    def watch_seen_all(
        self, since: datetime | None, until: datetime | None, sender: str | None = None, chats: list[str] | None = None
    ) -> int:
        """Đọc hết: every unread kept message in [since, until) and the questions answered there, under the page's
        person (who wrote the card's message: theirs and the answers to them) and group filters. Past the page's
        per-person cap too, or the ones it hides come back later still unread. Returns how many it marked."""
        rng = "(?1 IS NULL OR date>=?1) AND (?2 IS NULL OR date<?2)"
        with self._conn(write=True) as c:
            return c.execute(
                f"UPDATE watched AS w SET seen=1 WHERE seen=0 AND deleted=0 "
                f"AND ({rng} OR (chat_id, message_id) IN (SELECT chat_id, answer_of FROM watched WHERE {rng})) "
                "AND (?3 IS NULL OR sender_id=?3 OR EXISTS (SELECT 1 FROM watched q WHERE q.chat_id=w.chat_id "
                "AND q.message_id=w.answer_of AND q.sender_id=?3)) "
                "AND (?4 IS NULL OR chat_id IN (SELECT value FROM json_each(?4)))",
                (_ts(since), _ts(until), sender, json.dumps(chats) if chats else None),
            ).rowcount
