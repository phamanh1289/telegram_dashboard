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

    def watch_store(self, found: list[tuple[str, StoredMessage]]) -> int:
        """Keep (chat title, message) pairs. A new one is unread; a newer edit with other text replaces the kept copy
        and is unread again (marked edited). A refetched same version changes nothing. Returns how many changed."""
        n = 0
        with self._conn(write=True) as c:
            for title, m in found:
                row = c.execute("SELECT edit_date, data, deleted FROM watched WHERE chat_id=? AND message_id=?",
                                (m.chat_id, m.message_id)).fetchone()  # fmt: skip
                data = m.model_dump_json(include=set(StoredMessage.model_fields) - {"sender_username"})
                if row is None:
                    c.execute(
                        "INSERT INTO watched (chat_id,message_id,chat_title,sender_id,date,edit_date,data) "
                        "VALUES (?,?,?,?,?,?,?)",
                        (m.chat_id, m.message_id, title, m.sender_id or "", _ts(m.date), _ts(m.edit_date), data),
                    )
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
    ) -> list[tuple[str, StoredMessage, bool, bool]]:
        """(chat title, message, seen, edited) of the people still listed, newest first; at most `limit` per person,
        so a chatty tab never pushes another tab's messages out."""
        with self._conn() as c:
            rows = c.execute(
                "SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY sender_id ORDER BY date DESC) AS k "
                "FROM watched WHERE sender_id IN (SELECT value FROM rules WHERE kind='watch') "
                "AND (?1 IS NULL OR date>=?1) AND (?2 IS NULL OR date<?2)) WHERE k<=?3 ORDER BY date DESC",
                (_ts(since), _ts(until), limit),
            ).fetchall()
        out = []
        for r in rows:
            m = StoredMessage.model_validate_json(r["data"])
            if r["deleted"]:
                m = m.model_copy(update={"deleted": True})
            out.append((r["chat_title"], m, bool(r["seen"]), bool(r["edited"])))
        return out

    def watch_seen(self, refs: list[tuple[str, int]], seen: bool) -> None:
        with self._conn(write=True) as c:
            c.executemany("UPDATE watched SET seen=? WHERE chat_id=? AND message_id=?",
                          [(int(seen), cid, mid) for cid, mid in refs])  # fmt: skip
