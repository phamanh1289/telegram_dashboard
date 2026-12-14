"""Q&A: questions posted from the dashboard (text, then a "#QA…" line) and the reply chains under them."""

import re
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime

from ..models import StoredMessage

# "#QA27012345", or with who it asks "#QA_BE_27012345" (AI Agent asks to BE / PO / QC); group 1: the part after "#QA".
_CODE = re.compile(r"#QA((?:_(?:BE|PO|QC)_)?\d+)\b", re.IGNORECASE)
_EPOCH = datetime(2026, 1, 1, tzinfo=UTC)


def qa_code(now: datetime, *, role: str | None = None) -> str:
    """#QA27012345: seconds since 2026, known before sending (the question's own id is not). `role` (BE / PO / QC):
    "#QA_BE_27012345", who it asks. Letters, digits and "_" only: Telegram makes it a hashtag listing the thread."""
    n = int((now - _EPOCH).total_seconds())
    return f"#QA_{role}_{n}" if role else f"#QA{n}"


def names_code(text: str) -> bool:
    return bool(_CODE.search(text))


def codes(text: str) -> set[str]:
    """Every "#QA…" code a message names, as the Q&A list keys them."""
    return {f"#QA{d.upper()}" for d in _CODE.findall(text)}


_TAG = re.compile(r"(?<![\w.])@[A-Za-z0-9_]{5,32}")  # a Telegram @username, not an e-mail address


def has_tag(text: str) -> bool:
    """Tags someone: only such a message opens a Q&A (an untagged one goes out as a plain message)."""
    return bool(_TAG.search(text)) or "](tg://user?id=" in text  # or a tag by name (split_format)


# "mình đã ghi nhận câu hỏi, BE đang xử lý, có kết quả mình báo lại": a holding reply, nothing answered yet.
# ponytail: phrase match on a short text; a real answer saying "đang kiểm tra" in under ACK_MAX chars counts as one too
_ACK = re.compile(r"ghi nhận|đã nhận (?:được |thêm )?(?:thông tin|câu hỏi|lỗi|yêu cầu)|có kết quả"
                  r"|đang (?:xử lý|kiểm tra|check|xem|tìm hiểu)|(?:báo|phản hồi|trả lời|update|cập nhật) (?:lại|sau)",
                  re.I)  # fmt: skip
ACK_MAX = 300


def ack_only(m: StoredMessage) -> bool:
    """A short "got it, will report back" with no file: not an answer (Q&A stays waiting, Vòng BE runs nothing)."""
    return not m.media_kind and len(m.text) <= ACK_MAX and bool(_ACK.search(m.text))


Fetch = Callable[[list[int]], Awaitable[list[StoredMessage]]]


async def chain_walk(fetch: Fetch, mid: int, hops: int = 10):
    """The message, then each one up its reply chain (a message not found ends it). ponytail: one read per hop;
    `hops` caps a deep chain."""
    for _ in range(hops):
        m = next(iter(await fetch([mid])), None)
        if m is None:
            return
        yield m
        if not m.reply_to_id:
            return
        mid = m.reply_to_id


async def chain_code(fetch: Fetch, mid: int, hops: int = 10) -> str | None:
    """The "#QA…" code of the thread a message sits in, found up its reply chain (the message itself first): answering
    with Q&A a reply to an existing question then answers in that thread instead of opening a second one."""
    async for m in chain_walk(fetch, mid, hops):
        if found := _CODE.search(m.text):
            return f"#QA{found[1].upper()}"
    return None


def find_threads(msgs: list[StoredMessage]) -> list[tuple[str, list[StoredMessage]]]:
    """Threads in `msgs`, each oldest first: it starts at the first message naming a #QA code and takes every message
    naming that code or replying, down any chain, to one already in it (ask → answer → follow-up → answer...). A code
    first named in a reply (someone asked, you answered with Q&A) puts the message it replies to first: the question.
    Several codes first named in replies to one question (an AI Agent session asking BE and PO) each get a thread
    with that question first; a reply to it naming no code joins the first. A new code in a reply to a message already
    in a thread (an AI Agent session's next round of asks, posted as a reply to the answer) opens its own thread."""
    live = sorted((m for m in msgs if not m.deleted), key=lambda m: m.message_id)  # a reply comes after its target
    by_id = {m.message_id: m for m in live}
    threads: dict[str, list[StoredMessage]] = {}
    owner: dict[int, str] = {}  # message id -> its thread's code
    asked: set[int] = set()  # questions put first for a code named in a reply to them
    for m in live:
        codes = [c.upper() for c in _CODE.findall(m.text)]
        up = owner.get(m.reply_to_id)
        own = next((c for c in codes if c in threads), None)
        code = own or next(iter(codes), None) or up
        if not code:
            continue
        q = by_id.get(m.reply_to_id)
        if code not in threads and q and (q.message_id not in owner or q.message_id in asked):
            threads[code] = [q]
            owner.setdefault(q.message_id, code)
            asked.add(q.message_id)
        threads.setdefault(code, []).append(m)
        owner[m.message_id] = code
    return [(f"#QA{c}", ms) for c, ms in threads.items()]


if __name__ == "__main__":

    def msg(mid, text, reply=None):
        return StoredMessage(chat_id="-1", message_id=mid, sender_id="1", sender_name="U", text=text,
                             date=datetime.now(UTC), reply_to_id=reply)  # fmt: skip

    found = find_threads([
        msg(1, "API login lỗi 500?\n#QA11"), msg(2, "ok"), msg(3, "Bị từ hôm qua", 1), msg(4, "log đâu?", 3),
        msg(5, "đây", 4), msg(6, "Deploy?\n#QA22"), msg(7, "rồi nhé #qa22"), msg(8, "lạc đề", 2),
        msg(9, "A hỏi: staging đâu?"), msg(10, "đây nhé\n#QA33", 9), msg(11, "cảm ơn", 10), msg(12, "#QA44 lại", 1),
        msg(13, "ok", 12),
    ])  # fmt: skip
    got = [(c, [m.message_id for m in ms]) for c, ms in found]
    assert got == [("#QA11", [1, 3, 4, 5]), ("#QA22", [6, 7]), ("#QA33", [9, 10, 11]), ("#QA44", [12, 13])], got
    assert qa_code(datetime(2026, 1, 1, 0, 1, tzinfo=UTC)) == "#QA60"
    assert qa_code(datetime(2026, 1, 1, 0, 1, tzinfo=UTC), role="BE") == "#QA_BE_60"
    assert codes("hỏi\n#QA_BE_7 #qa_qc_8 #QA9 #QA_XX_1") == {"#QA_BE_7", "#QA_QC_8", "#QA9"}
    got = [(c, [m.message_id for m in ms]) for c, ms in find_threads([msg(1, "API?\n#QA_BE_5"), msg(2, "ok #qa_be_5")])]
    assert got == [("#QA_BE_5", [1, 2])], got
    asks = [msg(1, "hạn 24h?"), msg(2, "API?\n#REF-13dbee\n#QA_BE_5", 1), msg(3, "màn nào?\n#REF-13dbee\n#QA_PO_6", 1),
            msg(4, "trả lời PO", 3), msg(5, "thêm ý", 1)]  # fmt: skip
    got = [(c, [m.message_id for m in ms]) for c, ms in find_threads(asks)]
    assert got == [("#QA_BE_5", [1, 2, 5]), ("#QA_PO_6", [1, 3, 4])], got  # one question, asked to BE and PO
    asks += [msg(6, "@be lượt 2?\n#REF-13dbee\n#QA_BE_7", 5), msg(7, "@po lượt 2?\n#REF-13dbee\n#QA_PO_8", 5),
             msg(8, "BE trả lời", 6)]  # fmt: skip
    got = [(c, [m.message_id for m in ms]) for c, ms in find_threads(asks)]
    assert got[2:] == [("#QA_BE_7", [6, 8]), ("#QA_PO_8", [7])], got  # round 2: its own threads, not BE's first one
    assert has_tag("@minh_be xem giúp") and has_tag("hỏi @MinhBE nhé")
    assert has_tag("hỏi [Minh](tg://user?id=42) nhé")
    assert not has_tag("mail a.b@citics.vn") and not has_tag("@abc ngắn") and not has_tag("không tag ai")
    print("ok")
