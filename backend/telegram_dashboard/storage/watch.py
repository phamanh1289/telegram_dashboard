"""Tab Lắng nghe: every message of the people its tabs list (rules `watch`, tab in `extra`), with what you read."""

import json
from datetime import datetime

from ..errors import ApiError
from ..models import StoredMessage
from .common import _ts
from .tasks import _rule


class Watched:
    def watch_senders(self) -> set[str]:
        with self._conn() as c:
            return {r[0] for r in c.execute("SELECT value FROM rules WHERE kind='watch'")}

    def _watch_rules(self, c) -> list[dict]:
        return [_rule(r) for r in c.execute("SELECT * FROM rules WHERE kind='watch'")]

    def watch_tab_add(self, name: str, people: list[tuple[str, str]]) -> set[str]:
        """A Lắng nghe tab: one watch rule per (sender id, name), all or none; someone in another tab moves here.
        409 when a tab has that name. Returns the ids nobody listened to yet (their past is to be read)."""
        name = name.strip()
        with self._conn(write=True) as c:
            rules = self._watch_rules(c)
            if any(r["group"].casefold() == name.casefold() for r in rules):
                raise ApiError(409, "watch_tab_exists")
            extra = json.dumps({"group": name}, ensure_ascii=False)
            c.executemany(
                "INSERT INTO rules (kind,value,label,extra) VALUES ('watch',?,?,?) "
                "ON CONFLICT(kind,value) DO UPDATE SET label=excluded.label, extra=excluded.extra",
                [(uid, label, extra) for uid, label in people],
            )
        return {uid for uid, _ in people} - {r["value"] for r in rules}

    def watch_tab_remove(self, name: str) -> int:
        """Remove a tab: its rules go in one go (what its people wrote stays kept, for a re-add)."""
        with self._conn(write=True) as c:
            ids = [(r["id"],) for r in self._watch_rules(c) if r["group"] == name]
            c.executemany("DELETE FROM rules WHERE id=?", ids)
        return len(ids)

    def is_watched(self, chat_id: str, message_id: int) -> bool:
        with self._conn() as c:
            q = "SELECT 1 FROM watched WHERE chat_id=? AND message_id=?"
            return c.execute(q, (chat_id, message_id)).fetchone() is not None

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

    def watch_store(
        self, found: list[tuple[str, StoredMessage]], *, answer_of: int | None = None, release: bool = False
    ) -> int:
        """Keep (chat title, message) pairs. A new one is unread; a newer edit with other text replaces the kept copy
        and is unread again (marked edited). A refetched same version changes nothing. Returns how many changed.
        `answer_of` / `release` mark every message given (an answer in the thread of that kept question / a release
        message); a
        kept one gains them, never loses them."""
        n = 0
        with self._conn(write=True) as c:
            for title, m in found:
                row = c.execute("SELECT edit_date, data, deleted FROM watched WHERE chat_id=? AND message_id=?",
                                (m.chat_id, m.message_id)).fetchone()  # fmt: skip
                data = m.model_dump_json(include=set(StoredMessage.model_fields) - {"sender_username"})
                if row is not None and (answer_of or release):  # gains a mark: the page is told (watch_rev)
                    n += c.execute(
                        "UPDATE watched SET answer_of=COALESCE(answer_of, ?1), release=MAX(release, ?2) "
                        "WHERE chat_id=?3 AND message_id=?4 AND (answer_of IS NULL AND ?1 IS NOT NULL OR release < ?2)",
                        (answer_of, int(release), m.chat_id, m.message_id),
                    ).rowcount
                if row is None:
                    c.execute(
                        "INSERT INTO watched (chat_id,message_id,chat_title,sender_id,date,edit_date,data,answer_of,"
                        "release) VALUES (?,?,?,?,?,?,?,?,?)",
                        (m.chat_id, m.message_id, title, m.sender_id or "", _ts(m.date), _ts(m.edit_date), data,
                         answer_of, int(release)),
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
        """They deleted it: kept (that is a change to read), unread again. chat_id None: a basic group's deletion
        (message ids are unique per account there)."""
        with self._conn(write=True) as c:
            return sum(
                c.execute("UPDATE watched SET deleted=1, seen=0 WHERE message_id=? AND deleted=0 "
                          "AND (?2 IS NULL OR chat_id=?2)", (i, chat_id)).rowcount  # fmt: skip
                for i in ids
            )

    def list_watched(
        self, since: datetime | None = None, until: datetime | None = None, limit: int = 300
    ) -> list[tuple[str, StoredMessage, bool, bool, int | None, bool]]:
        """(chat title, message, seen, edited, answer_of, release), newest first: what the people still listed wrote,
        the answers to it, and the release messages; at most `limit` per sender, so a chatty tab never pushes another
        tab's messages out. A question answered in the range comes too, however old (no answer without its question)."""
        listed = "SELECT value FROM rules WHERE kind='watch'"
        # answer_of is the thread's question (bridge.on_group): one level, however long the back-and-forth
        asked = (f"SELECT 1 FROM watched q WHERE q.chat_id=w.chat_id AND q.message_id=w.answer_of "
                 f"AND q.sender_id IN ({listed})")  # fmt: skip
        with self._conn() as c:
            rows = c.execute(
                "SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY sender_id ORDER BY date DESC) AS k "
                f"FROM watched w WHERE (sender_id IN ({listed}) OR release=1 OR EXISTS ({asked})) "
                "AND (?1 IS NULL OR date>=?1) AND (?2 IS NULL OR date<?2)) WHERE k<=?3 ORDER BY date DESC",
                (_ts(since), _ts(until), limit),
            ).fetchall()
            have = {(r["chat_id"], r["message_id"]) for r in rows}
            want = {(r["chat_id"], r["answer_of"]) for r in rows if r["answer_of"] is not None} - have
            one = "SELECT * FROM watched WHERE chat_id=? AND message_id=?"
            rows += [r for key in want for r in c.execute(one, key)]
        out = []
        for r in sorted(rows, key=lambda r: r["date"], reverse=True):
            m = StoredMessage.model_validate_json(r["data"])
            if r["deleted"]:
                m = m.model_copy(update={"deleted": True})
            out.append((r["chat_title"], m, bool(r["seen"]), bool(r["edited"]), r["answer_of"], bool(r["release"])))
        return out

    def watch_seen(self, refs: list[tuple[str, int]], seen: bool) -> None:
        with self._conn(write=True) as c:
            c.executemany("UPDATE watched SET seen=? WHERE chat_id=? AND message_id=?",
                          [(int(seen), cid, mid) for cid, mid in refs])  # fmt: skip
