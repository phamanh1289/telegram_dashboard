"""Tab PO/PM: every message of the people Settings › Lắng nghe PO/PM lists (rules `watch`), with what you read."""

from datetime import datetime

from ..models import StoredMessage
from .common import _ts


class Watched:
    def watch_senders(self) -> set[str]:
        with self._conn() as c:
            return {r[0] for r in c.execute("SELECT value FROM rules WHERE kind='watch'")}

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
        """(chat title, message, seen, edited) of the people still listed, newest first."""
        with self._conn() as c:
            rows = c.execute(
                "SELECT * FROM watched WHERE sender_id IN (SELECT value FROM rules WHERE kind='watch') "
                "AND (?1 IS NULL OR date>=?1) AND (?2 IS NULL OR date<?2) ORDER BY date DESC LIMIT ?3",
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
