"""Lắng nghe › Release: messages that announce a release / go-live, from any group (keywords, no AI)."""

import logging
import re
from collections.abc import Awaitable, Callable
from datetime import datetime

from ..models import StoredMessage
from ..storage.common import fold

log = logging.getLogger(__name__)

# ponytail: keywords on the folded text (no accents, lower case); an AI filter if the chatter gets noisy.
_RELEASE = re.compile(r"\b(release|go[\s-]?live|deploy(ed)?|len prod|production|hotfix|rollout|v\d+\.\d+(\.\d+)?)\b")
# One global search each on the look-back (Telegram's search matches words, so the variants are spelled out).
SEARCH_WORDS = ("release", "golive", "go live", "deploy", "hotfix", "production", "rollout")


def is_release(text: str | None) -> bool:
    return bool(_RELEASE.search(fold(text)))


async def search_release(
    client, convert: Callable[[object], Awaitable[StoredMessage]], cutoff: datetime
) -> list[tuple[str, StoredMessage]]:
    """(group title, message) of the release messages in every group since `cutoff`: one global search per word.
    A flood wait keeps what was read (PartialBackfill)."""
    from telethon import errors

    from .bridge import PartialBackfill  # bridge imports is_release

    out: dict[tuple[str, int], tuple[str, StoredMessage]] = {}
    try:
        for word in SEARCH_WORDS:
            async for m in client.iter_messages(None, search=word):
                if m.date < cutoff:
                    break  # newest first
                key = (str(m.chat_id), m.id)
                if key in out or not m.is_group or not is_release(m.message):
                    continue
                out[key] = (getattr(m.chat, "title", None) or str(m.chat_id), await convert(m))
    except errors.FloodWaitError as e:
        log.warning("release look-back cut short by a %ss flood wait", e.seconds)
        raise PartialBackfill(list(out.values()), e.seconds) from e
    return list(out.values())
