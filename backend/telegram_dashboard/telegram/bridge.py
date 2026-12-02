"""Telegram bridge: owns ingest, recovery and reply sending. Transport hides Telethon (transport.py)."""

import asyncio
import contextlib
import logging
import re
import secrets
import time
from collections.abc import Collection
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Protocol

from ..ai import role_tags, with_tags
from ..config import run_cli
from ..desktop import applescript_str as _applescript_str
from ..errors import ApiError
from ..models import FileInfo, GroupInfo, Member, OutboxDTO, ReplyRequest, SentMessage, StoredMessage, utf16_len
from ..storage import Db, Store
from .release import is_release

log = logging.getLogger("telegram_dashboard.telegram")

SEND_TIMEOUT = 30.0
RETRY_DELAY = 5.0
WATCH_INTERVAL = 20.0
BACKFILL_DAYS = 14  # look-back for tags on connect; a fresh sign-in picks its own (scan_from, 1..BACKFILL_MAX days)
BACKFILL_MAX = 30
NOTIFY_PREVIEW = False  # message text in tag banners (Settings › Telegram; privacy.py sets it)
BACKFILL_RETRY = 300.0  # seconds before retrying a backfill that failed (a flood wait says its own)
BACKFILL_MARGIN = timedelta(hours=1)  # a reconnect looks back from the last full backfill, minus this


class LoginRequired(Exception):
    """Session missing, expired or revoked."""


class PartialBackfill(Exception):
    """The mention scan stopped early (flood wait): `found` is what it read before, `done` the dialog ids
    it read in full (the retry skips them)."""

    def __init__(self, found: list, wait: int = 0, done: set[str] | None = None):
        super().__init__(len(found))
        self.found, self.wait, self.done = found, wait, done or set()


class SendRejected(Exception):
    """Telegram definitely did not accept the message."""

    def __init__(self, code: str, retry_after: int | None = None):
        super().__init__(code)
        self.code = code
        self.retry_after = retry_after


class Transport(Protocol):
    def attach(self, bridge: TelegramBridge) -> None: ...
    async def connect(self) -> bool: ...  # True when authorized
    async def disconnect(self) -> None: ...
    async def log_out(self) -> bool: ...  # ends the session on Telegram's side (uninstall)
    def is_connected(self) -> bool: ...
    async def list_groups(self) -> list[GroupInfo]: ...
    # (title, kind, message, we_replied) for tags/replies to us since `cutoff`, read or not, in groups
    # not in `skip`; raises PartialBackfill when cut short
    async def fetch_mentions(
        self, cutoff: datetime, *, skip: frozenset[str] = frozenset(), senders: frozenset[str] = frozenset(),
        watched: list[tuple[str, StoredMessage]] | None = None,
    ) -> list[tuple[str, str, StoredMessage, bool]]: ...  # `senders`' messages (Lắng nghe) appended to `watched`
    # (title, message) `senders` wrote since `cutoff` in the groups; raises PartialBackfill when cut short
    async def fetch_watch(self, cutoff: datetime, senders: frozenset[str]) -> list[tuple[str, StoredMessage]]: ...
    # (title, message) of the release / go-live messages since `cutoff` in every group; PartialBackfill when cut short
    async def fetch_release(self, cutoff: datetime) -> list[tuple[str, StoredMessage]]: ...
    async def latest_id(self, chat_id: str) -> int: ...
    # `limit` messages older than `before` (None: the newest), oldest first, in one request
    async def fetch_older(self, chat_id: str, before: int | None, limit: int) -> list[StoredMessage]: ...
    async def fetch_context(
        self, chat_id: str, message_id: int, before: int, after: int
    ) -> list[StoredMessage]: ...
    async def download_photo(self, chat_id: str, message_id: int, dest: Path) -> bool: ...
    async def download_file(self, chat_id: str, message_id: int, dest: Path, max_bytes: int) -> FileInfo | None: ...
    async def fetch_range(
        self, chat_id: str, since: datetime, until: datetime, limit: int
    ) -> list[StoredMessage]: ...  # newest `limit` in [since, until), oldest first
    async def fetch_ids(self, chat_id: str, ids: list[int]) -> list[StoredMessage]: ...
    async def send_reply(
        self, chat_id: str, reply_to: int | None, text: str, random_id: int, topic_id: int | None
    ) -> SentMessage: ...  # reply_to None: a new message (in topic_id, if any)
    # Add `emoji` unless we already reacted; None takes back only the bridge's own reaction.
    # Raises SendRejected("retry_after") on a flood wait.
    async def send_reaction(self, chat_id: str, message_id: int, emoji: str | None) -> None: ...
    async def send_saved(self, text: str) -> None: ...  # to my own Saved Messages, in ≤4000-char parts
    # text to a @username, then the (file name, bytes) photos as one album and `doc` as a file;
    # SendRejected("forbidden") if unreachable
    async def send_to(
        self, peer: str, text: str, photos: list[tuple[str, bytes]], *, doc: tuple[str, bytes] | None = None
    ) -> None: ...
    async def members(self, chat_id: str) -> list[Member]: ...  # people in the group, not me; 403 members_hidden


class TelegramBridge:
    def __init__(
        self, store: Store, db: Db, transport: Transport | None, *, retry_delay=RETRY_DELAY,
        notify: bool = False, reaction: str = "",
    ):
        self.store = store
        self.db = db
        self.transport = transport
        self.retry_delay = retry_delay
        self.notify = notify  # macOS notification for live tags
        self.state = "setup_required" if transport is None else "stopped"
        self.detail: str | None = None
        self._main: asyncio.Task | None = None
        self._wake = asyncio.Event()  # reconnect(): cut the wait between two connect attempts short
        self._send_lock = asyncio.Lock()
        self.reaction = reaction  # emoji mirrored on Telegram when a tag is marked done ("" = off)
        self._react_lock = asyncio.Lock()
        self._swap_lock = asyncio.Lock()  # two credential saves must not leave two clients on one session
        self._bg: set[asyncio.Task] = set()  # reactions, notifications
        self.me = ""  # logged-in account (@username or name), set by the transport on connect
        self.me_name = ""  # its display name (the know-it-all bot calls the user by it)
        self.on_tags = None  # async (new pending tags) -> None: autobe.AutoBe.on_tags, set by the app
        self._backfilled_at = datetime.fromtimestamp(0, UTC)  # last backfill that read everything
        self._partial: tuple[datetime, datetime, frozenset[str]] | None = None  # cut-short pass: cutoff, start, done
        # None: just signed in, waiting for the pick (scan_from); the pick until the first full scan; then BACKFILL_DAYS
        self.scan_days: int | None = BACKFILL_DAYS
        self._scan_now = False  # scan_from asked for a scan: `_run` starts it on its next turn
        self.watching: set[str] = set()  # sender ids of the Lắng nghe tabs (rules `watch`): it keeps all they write
        self._watch_new: set[str] = set()  # added to Lắng nghe, their past not read yet (backfill_watch)
        self._release_due: datetime | None = None  # Lắng nghe › Release: look back to here (backfill_release)
        self._watch_lock = asyncio.Lock()  # on_group: "kept already?" and the write as one (one Release banner)
        if transport is not None:
            transport.attach(self)

    # ---- lifecycle -----------------------------------------------------
    def _set_state(self, state: str, detail: str | None = None) -> None:
        if (state, detail) != (self.state, self.detail):
            self.state, self.detail = state, detail
            self.db.hub.notify()

    async def start(self) -> None:
        if self.transport is not None and (self._main is None or self._main.done()):
            self._main = asyncio.create_task(self._run())

    async def reconnect(self) -> None:
        """Try now instead of waiting out the retry delay (sidebar card, Thử lại); restarts a loop that ended."""
        if self.transport is None:
            raise ApiError(409, "telegram_not_configured")
        if self._main is None or self._main.done():
            await self.start()
        else:
            self._wake.set()

    def forget_account(self) -> None:
        """Another account signs in: its name is read again on connect and its first backfill waits for the user to
        pick how far back (popup → scan_from), then looks back in full."""
        self.me = self.me_name = ""
        self._backfilled_at, self._partial = datetime.fromtimestamp(0, UTC), None
        self.scan_days, self._watch_new = None, set()  # the first scan reads everyone in full

    def scan_from(self, days: int) -> bool:
        """The user picked the look-back after signing in: the first scan reads `days` back; once it has read
        everything, reconnects look back BACKFILL_DAYS again. False (nothing done) when no pick is awaited: a second
        tab, or a scan cut short and waiting out Telegram (an early call would only lengthen the wait)."""
        if self.scan_days is not None:
            return False
        self.scan_days, self._scan_now = days, True
        if self.detail == "backfill_choice":  # the popup closes on the next status read, not once the loop wakes
            self._set_state(self.state, "backfilling")
        self._wake.set()
        return True

    async def set_transport(self, transport: Transport) -> None:
        """Swap in a transport built from new API credentials (Settings) and connect it."""
        async with self._swap_lock:
            await self.stop()
            self.transport = transport
            transport.attach(self)
            await self.start()

    async def stop(self) -> None:
        tasks = [t for t in [self._main, *self._bg] if t]
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self._main = None
        if self.transport is not None:
            try:
                await self.transport.disconnect()
            except Exception:
                log.warning("disconnect failed", exc_info=False)
        if self.state != "setup_required":
            self._set_state("stopped")

    def _spawn(self, coro) -> None:
        """Background work the bridge owns: kept referenced, cancelled by stop()."""
        task = asyncio.create_task(coro)
        self._bg.add(task)
        task.add_done_callback(self._bg.discard)

    async def _run(self) -> None:
        assert self.transport is not None
        self._set_state("connecting")
        up = False  # connected and backfilled
        backfill_at = None  # monotonic time to retry a backfill that failed / was cut short
        release_at = None  # the same for the release look-back (its own retry: the tags are not read again)
        while True:
            if up and not self.transport.is_connected():
                up = False
                self._set_state("degraded", "disconnected")
            if not up:
                try:
                    if not await self.transport.connect():
                        self._set_state("login_required")
                        return
                except LoginRequired:
                    self._set_state("login_required")
                    return
                except Exception as e:
                    log.warning("telegram connect failed: %s: %s", type(e).__name__, e)
                    self._set_state("degraded", type(e).__name__)
                else:
                    up = True
                    if self.scan_days is None:  # just signed in: the inbox asks how far back first
                        self._set_state("connected", "backfill_choice")
                        backfill_at = None
                    else:
                        self._set_state("connected")
                        backfill_at = await self.backfill_mentions()  # its dialog scan also warms the entity cache
            elif self._scan_now or (backfill_at is not None and time.monotonic() >= backfill_at):
                backfill_at = await self.backfill_mentions()
            if up and backfill_at is None and self._watch_new and self.scan_days is not None:
                backfill_at = await self.backfill_watch()  # after the tags: no retry or pick pending
            due = release_at is None or time.monotonic() >= release_at
            if up and backfill_at is None and self._release_due and due:
                release_at = await self.backfill_release()
            # ponytail: liveness polling; Telethon 1.x exposes no reconnect event.
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(self._wake.wait(), WATCH_INTERVAL if up else self.retry_delay)
            self._wake.clear()

    def ensure_connected(self) -> Transport:
        if self.transport is None or self.state != "connected":
            raise ApiError(503, "not_connected", detail=self.state)
        return self.transport

    # ---- groups / tracking --------------------------------------------
    async def list_groups(self) -> list[GroupInfo]:
        return await self.ensure_connected().list_groups()

    async def members(self, chat_id: str) -> list[Member]:
        return await self.ensure_connected().members(chat_id)

    # ---- live updates (called by transport) ----------------------------
    async def on_message(self, m: StoredMessage) -> None:
        try:
            await self.db.write(self.store.apply_message, m)
        except Exception as e:
            log.warning("live message not stored (chat %s, message %s): %s", m.chat_id,
                        m.message_id, type(e).__name__)  # fmt: skip

    async def backfill_mentions(self) -> float | None:
        """Pull recent tags/replies to us (read or unread); nothing else is fetched. A reconnect
        looks back only to the last complete backfill (Telethon's catch-up replays the rest).
        Cut short / failed: the monotonic time `_run` retries it at (status detail says so meanwhile)."""
        started = datetime.now(UTC)
        self._scan_now = False
        # the inbox shows "gathering", not "no tag yet", until it ends (first sign-in: the days picked)
        if self.state == "connected":
            self._set_state("connected", "backfilling")
        days = self.scan_days or BACKFILL_DAYS
        cutoff = max(started - timedelta(days=days), self._backfilled_at - BACKFILL_MARGIN)
        skip: frozenset[str] = frozenset()
        if self._partial:  # finishing a cut-short pass: as far back, without the groups it read in full
            cutoff, started, skip = self._partial
        retry = None
        try:
            # Lắng nghe: the same groups and look-back as the tags (Việc cần xử lý), in the same pass
            self.watching = await self.db.read(self.store.watch_senders)
            scanned, full = set(self.watching), cutoff <= started - timedelta(days=days)
            watched: list[tuple[str, StoredMessage]] = []
            try:
                found = await self.ensure_connected().fetch_mentions(
                    cutoff, skip=skip, senders=frozenset(self.watching), watched=watched
                )
            except PartialBackfill as e:  # keep what it read; the retry looks back as far again
                log.warning("mention backfill cut short after %d tags", len(e.found))
                found, retry = e.found, e.wait + 5
                self._partial = (cutoff, started, skip | e.done)
            if watched:
                await self.db.write(self.store.watch_store, watched)
            fresh = set(await self.db.write(self.store.store_mentions, found))
            if fresh and self.on_tags:
                self._spawn(self.on_tags([m for _, _, m, _ in found if (m.chat_id, m.message_id) in fresh]))
            if retry is None:  # read everything: reconnects look back the usual window, not the first pick
                self._backfilled_at, self._partial, self.scan_days = started, None, BACKFILL_DAYS
                self._release_due = min(cutoff, self._release_due or cutoff)  # then Release, on its own
                if full:  # a full look-back read the people just added too
                    self._watch_new -= scanned
        except Exception as e:
            log.warning("mention backfill failed: %s: %s", type(e).__name__, e)
            retry = BACKFILL_RETRY
        if self.state == "connected":
            self._set_state("connected", None if retry is None else "backfill_partial")
        return None if retry is None else time.monotonic() + retry

    async def watch_changed(self, added: Collection[str] = ()) -> None:
        """Lắng nghe changed: live messages follow the new list; `added` (new to listening) are looked up over the
        look-back of Việc cần xử lý by backfill_watch, nobody else and no tag read again. Several adds before it runs
        share one pass; a scan cut short by a flood wait runs first (`_run`)."""
        self.watching = await self.db.read(self.store.watch_senders)
        if added:
            self._watch_new |= set(added)
            self._wake.set()

    async def backfill_watch(self) -> float | None:
        """What the people just added to Lắng nghe wrote in the groups over the look-back (one search per group each).
        Cut short / failed: they wait for the retry (the monotonic time returned), what was read is kept."""
        new, self._watch_new = self._watch_new & self.watching, set()  # removed meanwhile: not read
        if not new:
            return None
        self._set_state("connected", "backfilling")
        retry = None
        try:
            cutoff = datetime.now(UTC) - timedelta(days=self.scan_days or BACKFILL_DAYS)
            try:
                found = await self.ensure_connected().fetch_watch(cutoff, frozenset(new))
            except PartialBackfill as e:
                found, retry = e.found, e.wait + 5
            if found:
                await self.db.write(self.store.watch_store, found)
        except Exception as e:
            log.warning("Lắng nghe look-back failed: %s: %s", type(e).__name__, e)
            retry = BACKFILL_RETRY
        if retry is not None:
            self._watch_new |= new
        if self.state == "connected":
            self._set_state("connected", None if retry is None else "backfill_partial")
        return None if retry is None else time.monotonic() + retry

    async def backfill_release(self) -> float | None:
        """Lắng nghe › Release over the look-back of the last full tag scan (a few global searches). Cut short / failed:
        what was read is kept and only this is retried (the monotonic time returned), never the tags."""
        retry, found = None, []
        try:
            found = await self.ensure_connected().fetch_release(self._release_due or datetime.now(UTC))
        except PartialBackfill as e:
            found, retry = e.found, e.wait + 5
        except Exception as e:
            log.warning("release look-back failed: %s: %s", type(e).__name__, e)
            retry = BACKFILL_RETRY
        try:
            if found:
                await self.db.write(self.store.watch_store, found, release=True)
        except Exception as e:
            log.warning("release messages not stored: %s", type(e).__name__)
            retry = BACKFILL_RETRY
        if retry is None:
            self._release_due = None
        if self.state == "connected":
            self._set_state("connected", None if retry is None else "backfill_partial")
        return None if retry is None else time.monotonic() + retry

    async def on_group(self, m: StoredMessage, title: str, *, edit: bool = False, tagged: bool = False) -> None:
        """A live group message (new or edited) for Lắng nghe: kept when someone of its tabs wrote it, it replies in a
        thread whose question one of them asked (anyone but the author of what it replies to; `answer_of`: that
        question), it announces a release (any group), or it is kept already (an edit). A new release message notifies
        like a tag, unless it is a tag (`tagged`: that banner is shown already)."""
        reply = m.reply_to_id if m.reply_to_id != m.topic_id else None  # in a forum topic: the topic, not a reply
        try:
            async with self._watch_lock:
                mine = (m.sender_id or "") in self.watching
                parent = reply and await self.db.read(self.store.answer_parent, m.chat_id, reply)
                answer_of = parent[1] if parent and parent[0] != m.sender_id else None
                release = is_release(m.text)
                known = await self.db.read(self.store.is_watched, m.chat_id, m.message_id)
                if not (mine or answer_of or release or (edit and known)):
                    return
                await self.db.write(self.store.watch_store, [(title, m)], answer_of=answer_of, release=release)
        except Exception as e:
            log.warning("Lắng nghe message not stored (chat %s, message %s): %s", m.chat_id, m.message_id,
                        type(e).__name__)  # fmt: skip
            return
        if release and not known and not tagged and self.notify:
            body = m.text if NOTIFY_PREVIEW else "Mở dashboard để xem nội dung"
            self._spawn(notify_mac(f"Release · {title}", m.sender_name or "", body))

    async def on_my_reply(self, m: StoredMessage) -> None:
        """Our own reply (from any device) to a kept tag: keep it and mark the tag handled."""
        await self.on_message(m)
        if m.reply_to_id is not None:
            await self.db.write(self.store.set_handled, m.chat_id, m.reply_to_id, True, "reply")

    async def on_mention(self, m: StoredMessage, title: str, kind: str) -> None:
        """A live tag (new or edited). Notifies only for a tag not seen before and still pending."""
        try:
            fresh = await self.db.write(self.store.store_mentions, [(title, kind, m, False)])
        except Exception as e:
            log.warning(
                "live tag not stored (chat %s, message %s): %s", m.chat_id, m.message_id,
                type(e).__name__,
            )  # fmt: skip
            return
        if fresh and self.on_tags:
            self._spawn(self.on_tags([m]))
        if fresh and self.notify:
            # the text only when Settings allow it: banners show on the lock screen / Notification Center
            body = m.text if NOTIFY_PREVIEW else "Mở dashboard để xem nội dung"
            self._spawn(notify_mac(f"Tag mới · {title}", m.sender_name or "", body))

    # ---- live reads (not stored) ---------------------------------------
    async def fetch_context(self, chat_id: str, message_id: int) -> list[StoredMessage]:
        return await self.ensure_connected().fetch_context(chat_id, message_id, 10, 5)

    async def fetch_page(self, chat_id: str, before: int | None, limit: int) -> list[StoredMessage]:
        """`limit` messages older than `before` (None: the newest), oldest first."""
        return await self.ensure_connected().fetch_older(chat_id, before, limit)

    async def fetch_before(
        self, chat_id: str, message_id: int, reply_to: int | None = None, limit: int = 40
    ) -> list[StoredMessage]:
        """Where a message's question is: the one it replies to (however old) first, then the
        `limit` messages right before it, newest first."""
        t = self.ensure_connected()
        msgs = (await t.fetch_older(chat_id, message_id, limit))[::-1]
        if reply_to is not None:
            msgs = [m for m in msgs if m.message_id != reply_to]
            msgs = [m for m in await t.fetch_ids(chat_id, [reply_to]) if m.message_id == reply_to] + msgs
        return msgs

    async def download_photo(self, chat_id: str, message_id: int, dest: Path) -> bool:
        return await self.ensure_connected().download_photo(chat_id, message_id, dest)

    async def download_file(self, chat_id: str, message_id: int, dest: Path, max_bytes: int) -> FileInfo | None:
        return await self.ensure_connected().download_file(chat_id, message_id, dest, max_bytes)

    async def fetch_range(
        self, chat_id: str, since: datetime, until: datetime, limit: int
    ) -> list[StoredMessage]:
        return await self.ensure_connected().fetch_range(chat_id, since, until, limit)

    async def fetch_ids(self, chat_id: str, ids: list[int]) -> list[StoredMessage]:
        return await self.ensure_connected().fetch_ids(chat_id, ids)

    async def send_saved(self, text: str) -> None:
        t = self.ensure_connected()
        try:
            await asyncio.wait_for(t.send_saved(text), SEND_TIMEOUT)
        except SendRejected as e:
            raise ApiError(429, "flood_wait", retry_after=e.retry_after) from e
        except Exception as e:  # timeout, connection loss: some parts may already be in Saved Messages
            log.warning("saved send result unknown: %s", type(e).__name__)
            raise ApiError(504, "delivery_unknown") from e

    async def send_to(
        self, peer: str, text: str, photos: list[tuple[str, bytes]], *, doc: tuple[str, bytes] | None = None
    ) -> None:
        """Liên hệ: outside the outbox and its lock (an upload would hold up replies). Each photo / file adds a
        SEND_TIMEOUT to the wait; a timeout is `delivery_unknown` (the text may be there already)."""
        t = self.ensure_connected()
        try:
            wait = SEND_TIMEOUT * (1 + len(photos) + (doc is not None))
            await asyncio.wait_for(t.send_to(peer, text, photos, doc=doc), wait)
        except SendRejected as e:
            code = "flood_wait" if e.code == "retry_after" else e.code
            raise ApiError(429 if code == "flood_wait" else 403, code, retry_after=e.retry_after) from e
        except Exception as e:
            log.warning("contact send result unknown: %s", type(e).__name__)
            raise ApiError(504, "delivery_unknown") from e

    async def send_direct(self, chat_id: str, reply_to: int | None, text: str, *, random_id: int | None = None) -> int:
        """Post to any group the account is in, tracked or not, outside the outbox (Q&A); the new message's id.
        `random_id` from the caller's request id: Telegram refuses a second post with it (delivery_unknown).
        ponytail: no retry bookkeeping like the outbox; a timeout surfaces as `delivery_unknown` (it may have
        posted) so the user checks the group before resending."""
        t = self.ensure_connected()
        try:
            async with self._send_lock:
                sent = await asyncio.wait_for(
                    t.send_reply(chat_id, reply_to, text, random_id or secrets.randbits(63), None), SEND_TIMEOUT
                )
        except SendRejected as e:
            code = "flood_wait" if e.code == "retry_after" else e.code
            raise ApiError({"retry_after": 429, "forbidden": 403, "reply_not_found": 404}.get(e.code, 502), code,
                           retry_after=e.retry_after) from e  # fmt: skip
        except Exception as e:  # timeout, connection loss: Telegram may have posted it already
            log.warning("direct send result unknown: %s", type(e).__name__)
            raise ApiError(504, "delivery_unknown") from e
        return sent.message_id

    def react(self, chat_id: str, message_ids: list[int], done: bool) -> None:
        """Mirror "done" on Telegram as a reaction (reopen removes it). Background, best effort:
        a group that forbids reactions or a dropped connection never fails the mark itself."""
        if not (self.reaction and message_ids and self.transport):
            return
        if self.state != "connected":
            log.info("reaction skipped while %s (chat %s, %d tags)", self.state, chat_id,
                     len(message_ids))  # fmt: skip
            return
        emoji = self.reaction if done else None
        self._spawn(self._react(self.transport, chat_id, message_ids, emoji))

    async def _react(
        self, t: Transport, chat_id: str, message_ids: list[int], emoji: str | None
    ) -> None:
        async with self._react_lock:  # in commit order (the read too), so a quick undo ends with no reaction
            mine = [m.message_id for m in (await self.db.read(self.store.get_messages_by_ids, chat_id, message_ids))[0]
                    if m.outgoing]  # our own messages never get the Done reaction (nor its removal)
            message_ids = [mid for mid in message_ids if mid not in mine]
            for n, mid in enumerate(message_ids):
                try:
                    await asyncio.wait_for(t.send_reaction(chat_id, mid, emoji), SEND_TIMEOUT)
                except SendRejected as e:  # flood wait: every further call would fail too
                    left = len(message_ids) - n
                    log.warning("reactions stopped (chat %s): flood wait %ss, %d of %d not sent",
                                chat_id, e.retry_after, left, len(message_ids))  # fmt: skip
                    return
                except Exception as e:
                    log.warning("reaction not sent (chat %s, message %s): %s", chat_id, mid,
                                type(e).__name__)  # fmt: skip

    async def on_deleted(self, chat_id: str | None, message_ids: list[int]) -> None:
        try:
            await self.db.write(self.store.apply_deletion, chat_id, [str(i) for i in message_ids])
            await self.db.write(self.store.watch_deleted, chat_id, message_ids)
        except Exception as e:
            log.warning("deletion not stored: %s", type(e).__name__)

    async def on_migrated(self, old_chat_id: str, new_chat_id: str) -> None:
        await self.db.write(self.store.mark_migrated, old_chat_id, new_chat_id)

    # ---- sending -------------------------------------------------------
    async def submit_reply(self, req: ReplyRequest) -> OutboxDTO:
        rid = str(req.request_id)
        try:
            reply_to = int(req.reply_to_message_id)
        except ValueError:
            raise ApiError(404, "reply_not_found") from None
        # an AI Agent session's ask to BE / PO / QC: the people Settings lists for that role are tagged
        tags = role_tags(await self.db.read(self.store.list_rules)).get(req.qa_role, []) if req.qa_role else []
        rec, _ = await self.db.write(
            self.store.outbox_create, rid, req.chat_id, reply_to, req.text, secrets.randbits(63), req.quote,
            qa=req.qa, qa_role=req.qa_role, tagged=with_tags(req.text, tags),
        )
        if rec.status in ("sent", "sending") or (rec.status == "unknown" and not req.retry_unknown):
            return rec
        if self.transport is None or self.state != "connected":
            if rec.status == "pending":
                await self.db.write(
                    self.store.outbox_finish, rid, "failed", error_code="not_connected"
                )
            raise ApiError(503, "not_connected", detail=self.state)
        job = await self.db.write(self.store.outbox_claim, rid, req.retry_unknown)
        if job is None:  # another caller owns it, or it can no longer be sent
            return await self.db.read(self.store.outbox_get, rid)
        async with self._send_lock:  # one send in flight for the account
            return await self._send(rid, job)

    async def _send(self, rid: str, job: dict) -> OutboxDTO:
        assert self.transport is not None
        try:
            sent = await asyncio.wait_for(
                self.transport.send_reply(
                    job["chat_id"], job["reply_to"], job["text"], job["random_id"], job["topic_id"]
                ),
                SEND_TIMEOUT,
            )
        except SendRejected as e:
            return await self.db.write(
                self.store.outbox_finish, rid, "failed",
                error_code=e.code, retry_after=e.retry_after,
            )  # fmt: skip
        except Exception as e:  # timeout, connection loss, RANDOM_ID_DUPLICATE...
            log.warning("send result unknown: %s", type(e).__name__)
            return await self.db.write(
                self.store.outbox_finish, rid, "unknown", error_code="delivery_unknown"
            )
        msg = sent.message or StoredMessage(
            chat_id=job["chat_id"],
            message_id=sent.message_id,
            text=split_format(job["text"])[0],
            date=datetime.now(UTC),
            reply_to_id=job["reply_to"],
            topic_id=job["topic_id"],
            outgoing=True,
        )
        return await self.db.write(
            self.store.outbox_finish, rid, "sent", message_id=sent.message_id, sent=msg
        )


# ```block``` -> pre, `x` -> code, `[Name](tg://user?id=N)` (the reply box's tag of someone without a @username)
# -> mention, `[text](https://…)` (a document picked by "#") -> the link under the text; leftmost match wins, so a
# tag inside backticks stays code.
_FORMAT = re.compile(
    r"```(?:[^\n`]*\n)?([\s\S]+?)\n?```|`([^`\n]+)`|\[([^\[\]\n]{1,64})\]\(tg://user\?id=(\d{1,20})\)"
    r"|\[([^\[\]\n]{1,256})\]\((https?://[^\s()]{1,2000})\)"
)


def split_format(text: str) -> tuple[str, list[tuple[int, int, int | str]]]:
    """Markdown code spans, name tags and links -> plain text plus (offset, length, user_id | "code" | "pre" | url)
    per span, in UTF-16 units as Telegram entities count."""
    out, ents, at = [], [], 0
    for m in _FORMAT.finditer(text):
        out.append(text[at : m.start()])
        off = utf16_len("".join(out))
        body, kind = (
            (m[1], "pre") if m[1] is not None else (m[2], "code") if m[2] is not None
            else (m[3], int(m[4])) if m[3] is not None else (m[5], m[6])
        )  # fmt: skip
        out.append(body)
        ents.append((off, utf16_len(body), kind))
        at = m.end()
    out.append(text[at:])
    return "".join(out), ents

async def notify_mac(title: str, subtitle: str, body: str) -> None:
    """Best-effort macOS banner; failures (other OS, no permission) are ignored."""
    q = _applescript_str
    script = (
        f"display notification {q(body[:200])} with title {q(title[:80])} "
        f'subtitle {q(subtitle[:80])} sound name "Glass"'
    )
    await run_cli(["osascript", "-e", script], timeout=10)
