"""Telethon transport: the only module that talks to Telegram (connect, login, ingest events, reads, send)."""

import logging
import os
import re
import secrets
import sqlite3
from datetime import datetime
from pathlib import Path

from .. import ai
from ..errors import ApiError
from ..models import FileInfo, GroupInfo, LinkSpan, Member, SentMessage, StoredMessage, TelegramCodeSent, utf16_len
from .bridge import LoginRequired, PartialBackfill, SendRejected, TelegramBridge, split_format
from .release import is_release, search_release

log = logging.getLogger("telegram_dashboard.telegram")


def _media_kind(msg) -> str | None:
    if not getattr(msg, "media", None):
        return None
    for attr in ("sticker", "voice", "video_note", "gif", "video", "audio", "photo", "document"):
        if getattr(msg, attr, None):
            return attr
    return "media"


def _file(msg) -> FileInfo | None:
    """A document's name / size / MIME (not photos, voice, stickers…: those are not documents to read)."""
    f = getattr(msg, "file", None) if _media_kind(msg) == "document" else None
    if f is None:
        return None
    return FileInfo(name=(f.name or "")[:255], size=f.size or 0, mime=(f.mime_type or "")[:100])


def _reply_fields(reply_to) -> tuple[int | None, int | None]:
    if reply_to is None:
        return None, None
    reply_id = getattr(reply_to, "reply_to_msg_id", None)
    topic = None
    if getattr(reply_to, "forum_topic", False):
        topic = getattr(reply_to, "reply_to_top_id", None) or reply_id
    return reply_id, topic


def raw_to_stored(msg, chat_id: str, sender_name: str | None = None) -> StoredMessage:
    reply_id, topic = _reply_fields(getattr(msg, "reply_to", None))
    sender_id = getattr(msg, "sender_id", None)
    if sender_id is None and getattr(msg, "from_id", None) is not None:
        from telethon import utils

        sender_id = utils.get_peer_id(msg.from_id)
    return StoredMessage(
        chat_id=chat_id,
        message_id=msg.id,
        sender_id=None if sender_id is None else str(sender_id),
        sender_name=sender_name,
        text=getattr(msg, "message", None) or "",
        date=msg.date,
        edit_date=getattr(msg, "edit_date", None),
        reply_to_id=reply_id,
        topic_id=topic,
        outgoing=bool(getattr(msg, "out", False)),
        media_kind=_media_kind(msg),
        file=_file(msg),
        links=[s for e in getattr(msg, "entities", None) or [] if (s := _span(e))],
    )


def tags_me(msg, me: str) -> bool:
    """Telegram flags @username, name mentions and replies to us. A bot that sends its own entities leaves "@me" as
    plain text, unflagged: that is a tag too (only an @username can be matched, not a display name)."""
    if msg.mentioned:
        return True
    return me.startswith("@") and re.search(rf"(?<![\w@]){re.escape(me)}(?!\w)", msg.message or "", re.I) is not None


def _span(e) -> LinkSpan | None:
    """Entities the UI renders: hidden links, name mentions, code and text formatting."""
    at = {"offset": e.offset, "length": e.length}
    if getattr(e, "url", None):  # MessageEntityTextUrl
        return LinkSpan(**at, url=e.url)
    if isinstance(getattr(e, "user_id", None), int):  # MessageEntityMentionName
        return LinkSpan(**at, url=f"tg://user?id={e.user_id}", kind="mention")
    if kind := _STYLE.get(type(e).__name__):
        return LinkSpan(**at, kind=kind)
    return None


_STYLE = {
    "MessageEntityCode": "code", "MessageEntityPre": "pre", "MessageEntityBold": "bold",
    "MessageEntityItalic": "italic", "MessageEntityUnderline": "underline", "MessageEntityStrike": "strike",
    "MessageEntitySpoiler": "spoiler", "MessageEntityBlockquote": "blockquote",
}  # fmt: skip


class TelethonTransport:
    def __init__(self, settings):
        from telethon import TelegramClient

        self.client = TelegramClient(
            str(settings.session_path),
            settings.telegram_api_id,
            settings.telegram_api_hash,
            flood_sleep_threshold=0,
            request_retries=0,
            connection_retries=1,  # blocked network: degraded after ~20s, not ~70s; the bridge retries
            catch_up=True,
        )
        self.bridge: TelegramBridge | None = None

    def attach(self, bridge: TelegramBridge) -> None:
        from telethon import events

        self.bridge = bridge
        ai.cached_username = self.cached_username
        c = self.client
        c.add_event_handler(self._on_new, events.NewMessage())
        c.add_event_handler(self._on_edit, events.MessageEdited())
        c.add_event_handler(self._on_deleted, events.MessageDeleted())

    def cached_username(self, user_id: str) -> str | None:
        """A user's @username from the session's entity cache (no network call): stored messages keep none."""
        if not self.client.is_connected():
            return None  # logged out: the session file may be gone, and a read would create an empty one
        try:  # ponytail: Telethon's private _execute; its public lookups return (id, hash) only
            row = self.client.session._execute("select username from entities where id = ?", int(user_id))
        except (AttributeError, ValueError, sqlite3.Error):
            return None
        return row[0] if row and row[0] else None

    async def _convert(self, msg) -> StoredMessage:
        from telethon import utils

        name = username = None
        try:  # the cached sender first: get_sender() is a network call when it is missing or "min"
            sender = msg.sender or await msg.get_sender()
            name = utils.get_display_name(sender) if sender else None
            username = getattr(sender, "username", None)
        except Exception as e:  # stored without a sender name
            log.debug("sender of message %s not resolved: %s", msg.id, type(e).__name__)
        return raw_to_stored(msg, str(msg.chat_id), name).model_copy(update={"sender_username": username})

    async def _on_new(self, event, edit: bool = False) -> None:
        from telethon import utils
        from telethon.tl import types

        assert self.bridge is not None
        msg = event.message
        if isinstance(getattr(msg, "action", None), types.MessageActionChatMigrateTo):
            new_id = utils.get_peer_id(types.PeerChannel(msg.action.channel_id))
            await self.bridge.on_migrated(str(event.chat_id), str(new_id))
            return
        chat_id = str(event.chat_id)
        if not event.is_group:
            return
        b = self.bridge
        reply_to = getattr(msg.reply_to, "reply_to_msg_id", None) if msg.is_reply else None
        if getattr(msg, "out", False):
            if reply_to and await b.db.read(b.store.get_message, chat_id, reply_to):
                m = await self._convert(msg)
                # Editing an old reply only updates it: it never re-closes a tag the user reopened.
                await (b.on_message(m) if edit else b.on_my_reply(m))
            return
        tagged = tags_me(msg, b.me)
        try:  # Lắng nghe (bridge.on_group decides): cheap checks first, so ordinary chatter is not converted
            reply, topic = _reply_fields(msg.reply_to)
            reply = None if reply == topic else reply  # a forum topic's own messages point at its root
            if msg.action is None and ((msg.sender_id is not None and str(msg.sender_id) in b.watching)
                    or is_release(msg.message) or (reply and await b.db.read(b.store.is_watched, chat_id, reply))
                    or (edit and await b.db.read(b.store.is_watched, chat_id, msg.id))):  # fmt: skip
                chat = await event.get_chat()
                title = getattr(chat, "title", None) or chat_id
                await b.on_group(await self._convert(msg), title, edit=edit, tagged=tagged)
        except Exception as e:  # never in the way of the tags below
            log.warning("Lắng nghe check failed (chat %s, message %s): %s", chat_id, msg.id, type(e).__name__)
        if tagged:
            chat = await event.get_chat()
            title = getattr(chat, "title", None) or chat_id
            kind = "supergroup" if event.is_channel else "group"
            await b.on_mention(await self._convert(msg), title, kind)
        elif await b.db.read(b.store.get_message, chat_id, msg.id):  # edit of a kept message
            await b.on_message(await self._convert(msg))
        elif not edit and reply_to:
            # someone answers a tag (or my reply to it) without tagging me: a "Tới khi có người trả lời" snooze wakes
            if await b.db.read(b.store.reply_snoozed, chat_id, reply_to):
                await b.db.write(b.store.wake_on_reply, chat_id, reply_to)

    async def _on_edit(self, event) -> None:
        await self._on_new(event, edit=True)  # on_mention notifies only for tags it has not seen before

    async def _on_deleted(self, event) -> None:
        assert self.bridge is not None
        chat_id = None if event.chat_id is None else str(event.chat_id)
        await self.bridge.on_deleted(chat_id, list(event.deleted_ids))

    async def connect(self) -> bool:
        from telethon import errors

        try:
            if not self.client.is_connected():
                await self.client.connect()
            ok = await self.client.is_user_authorized()
            if ok and self.bridge is not None and not self.bridge.me:
                self.bridge.me = await self._whoami()
            return ok
        except (
            errors.AuthKeyError,
            errors.AuthKeyUnregisteredError,
            errors.SessionRevokedError,
            errors.UserDeactivatedError,
            errors.UserDeactivatedBanError,
        ) as e:
            raise LoginRequired() from e

    async def _whoami(self) -> str:
        from telethon import utils

        try:
            me = await self.client.get_me()
        except Exception as e:  # drafts just miss the hint
            log.debug("get_me failed: %s", type(e).__name__)
            return ""
        name = utils.get_display_name(me)
        if self.bridge is not None:
            self.bridge.me_name = name
        return f"@{me.username}" if getattr(me, "username", None) else name

    # ---- login from the dashboard (Settings) --------------------------------
    async def send_code(self, phone: str) -> TelegramCodeSent:
        from telethon import errors
        from telethon.tl import types

        try:
            if not self.client.is_connected():
                await self.client.connect()
            self._phone = phone
            try:
                sent = await self.client.send_code_request(phone)
            except ValueError:  # request_retries=0: PHONE_MIGRATE only switched DC; ask again
                sent = await self.client.send_code_request(phone)
            self._code_hash = sent.phone_code_hash
            sms = (types.auth.SentCodeTypeSms, types.auth.SentCodeTypeSmsWord, types.auth.SentCodeTypeSmsPhrase)
            app = isinstance(sent.type, types.auth.SentCodeTypeApp)
            via = "app" if app else "sms" if isinstance(sent.type, sms) else "other"
            return TelegramCodeSent(via=via, length=getattr(sent.type, "length", None))
        except errors.FloodWaitError as e:
            raise ApiError(429, "flood_wait", retry_after=e.seconds) from e
        except (errors.PhoneNumberInvalidError, errors.PhoneNumberBannedError) as e:
            raise ApiError(422, "phone_invalid") from e
        except errors.ApiIdInvalidError as e:
            raise ApiError(422, "api_invalid") from e

    async def sign_in(self, code: str | None, password: str | None) -> bool:
        """True when logged in; False when the account has 2FA and the password is still needed."""
        from telethon import errors

        try:
            if password:
                await self.client.sign_in(password=password)
            elif getattr(self, "_code_hash", None) and code:
                await self.client.sign_in(self._phone, code, phone_code_hash=self._code_hash)
            else:
                raise ApiError(409, "code_not_sent")
        except errors.SessionPasswordNeededError:
            return False
        except errors.FloodWaitError as e:
            raise ApiError(429, "flood_wait", retry_after=e.seconds) from e
        except (errors.PhoneCodeInvalidError, errors.PhoneCodeEmptyError) as e:
            raise ApiError(422, "code_invalid") from e
        except errors.PhoneCodeExpiredError as e:
            raise ApiError(422, "code_expired") from e
        except errors.PasswordHashInvalidError as e:
            raise ApiError(422, "password_invalid") from e
        self._code_hash = None
        return True

    async def disconnect(self) -> None:
        await self.client.disconnect()

    async def log_out(self) -> bool:
        """End this session on Telegram's side (uninstall): it leaves Settings › Devices."""
        return await self.client.log_out()

    def is_connected(self) -> bool:
        return self.client.is_connected()

    async def list_groups(self) -> list[GroupInfo]:
        out = []
        async for d in self.client.iter_dialogs():
            if not d.is_group:
                continue
            e = d.entity
            if getattr(e, "deactivated", False):
                continue
            out.append(
                GroupInfo(
                    chat_id=str(d.id),
                    title=d.name or str(d.id),
                    kind="supergroup" if d.is_channel else "group",
                    migrated=getattr(e, "migrated_to", None) is not None,
                )
            )
        return out

    async def fetch_mentions(
        self, cutoff: datetime, *, skip: frozenset[str] = frozenset(), senders: frozenset[str] = frozenset(),
        watched: list[tuple[str, StoredMessage]] | None = None,
    ) -> list[tuple[str, str, StoredMessage, bool]]:
        """Tags/replies to us since `cutoff`; `senders`' messages (Lắng nghe) go to `watched`, which keeps what was
        read when a flood wait cuts the scan short."""
        from telethon import errors

        out, done = [], set()
        try:
            async for d in self.client.iter_dialogs():
                if not d.is_group or str(d.id) in skip or (d.date and d.date < cutoff):
                    continue  # dialogs come newest-activity first, but pinned ones break the order
                if senders and watched is not None:
                    watched += await self._dialog_from(d, cutoff, senders)
                out += await self._dialog_mentions(d, cutoff)
                done.add(str(d.id))
        except errors.FloodWaitError as e:  # keep what we have; the retry skips the dialogs already read
            log.warning("mention backfill cut short by a %ss flood wait", e.seconds)
            raise PartialBackfill(out, e.seconds, done) from e
        return out

    async def fetch_watch(self, cutoff: datetime, senders: frozenset[str]) -> list[tuple[str, StoredMessage]]:
        """What `senders` (just added to Lắng nghe) wrote in the groups since `cutoff`; no tag is read."""
        from telethon import errors

        out: list[tuple[str, StoredMessage]] = []
        try:
            async for d in self.client.iter_dialogs():
                if d.is_group and not (d.date and d.date < cutoff):
                    out += await self._dialog_from(d, cutoff, senders)
        except errors.FloodWaitError as e:  # keep what we have; the retry reads them again (stored once)
            log.warning("Lắng nghe look-back cut short by a %ss flood wait", e.seconds)
            raise PartialBackfill(out, e.seconds) from e
        return out

    async def fetch_release(self, cutoff: datetime) -> list[tuple[str, StoredMessage]]:
        return await search_release(self.client, self._convert, cutoff)

    async def _dialog_from(self, d, cutoff: datetime, senders: frozenset[str]) -> list[tuple[str, StoredMessage]]:
        """What `senders` wrote in this group since `cutoff` (one search each)."""
        out = []
        for uid in senders:
            try:
                async for m in self.client.iter_messages(d.id, from_user=int(uid)):
                    if m.date < cutoff:
                        break  # newest first
                    out.append((d.name or str(d.id), await self._convert(m)))
            except ValueError:  # not in the session's entity cache yet: their live messages still arrive
                log.debug("Lắng nghe sender %s not resolved in %s", uid, d.id)
        return out

    async def _dialog_mentions(self, d, cutoff: datetime) -> list[tuple[str, str, StoredMessage, bool]]:
        from telethon.tl.types import InputMessagesFilterMyMentions

        tags = []
        async for m in self.client.iter_messages(d.id, filter=InputMessagesFilterMyMentions):
            if m.date < cutoff:
                break  # newest first
            tags.append(m)
        if not tags:
            return []
        # Which tags we already answered: our own replies to them since the oldest.
        oldest = min(m.date for m in tags)
        replied: set[int] = set()
        async for m in self.client.iter_messages(d.id, from_user="me"):
            if m.date < oldest:
                break
            if (rid := getattr(m.reply_to, "reply_to_msg_id", None)) is not None:
                replied.add(rid)
        title, kind = d.name or str(d.id), "supergroup" if d.is_channel else "group"
        return [(title, kind, await self._convert(m), m.id in replied) for m in tags]

    async def fetch_context(
        self, chat_id: str, message_id: int, before: int, after: int
    ) -> list[StoredMessage]:
        peer = int(chat_id)
        # offset_id is exclusive: +1 brings the message itself with the `before` older ones, one request
        older = [m async for m in self.client.iter_messages(peer, offset_id=message_id + 1, limit=before + 1)]
        if older and older[0].id != message_id:  # the message itself is gone
            older = older[:before]
        newer = []
        if after:
            newer = [m async for m in self.client.iter_messages(peer, min_id=message_id, reverse=True, limit=after)]
        return [await self._convert(m) for m in [*reversed(older), *newer]]

    async def fetch_older(self, chat_id: str, before: int | None, limit: int) -> list[StoredMessage]:
        it = self.client.iter_messages(int(chat_id), offset_id=before or 0, limit=limit)
        return [await self._convert(m) for m in reversed([m async for m in it])]

    async def download_photo(self, chat_id: str, message_id: int, dest: Path) -> bool:
        msg = await self.client.get_messages(int(chat_id), ids=message_id)
        if msg is None or not getattr(msg, "photo", None):
            return False
        # a private temp name, then rename: a failed or concurrent download never leaves a broken "cached" photo
        tmp = dest.with_name(f".{dest.stem}.{secrets.token_hex(4)}.jpg")
        try:
            if await self.client.download_media(msg, file=str(tmp)) is None:
                return False
            os.replace(tmp, dest)
            return True
        finally:
            tmp.unlink(missing_ok=True)

    async def download_file(self, chat_id: str, message_id: int, dest: Path, max_bytes: int) -> FileInfo | None:
        """A message's document saved at `dest` (temp name, then rename); None: no such message / not a document.
        ValueError("too_big") past `max_bytes`, checked before anything is downloaded."""
        msg = await self.client.get_messages(int(chat_id), ids=message_id)
        info = _file(msg) if msg is not None else None
        if info is None:
            return None
        if info.size > max_bytes:
            raise ValueError("too_big")
        tmp = dest.with_name(f".{dest.name}.{secrets.token_hex(4)}")
        try:
            if await self.client.download_media(msg, file=str(tmp)) is None:
                return None
            os.replace(tmp, dest)
            return info
        finally:
            tmp.unlink(missing_ok=True)

    async def members(self, chat_id: str) -> list[Member]:
        from telethon import errors, utils

        try:  # ponytail: first 1000 only; a bigger group would need a server-side search per typed name
            users = await self.client.get_participants(int(chat_id), limit=1000)
        except (errors.ChatAdminRequiredError, errors.ChannelPrivateError) as e:
            raise ApiError(403, "members_hidden") from e
        return [
            Member(user_id=str(u.id), name=utils.get_display_name(u) or str(u.id), username=u.username or None)
            for u in users
            if not (u.is_self or u.deleted)
        ]

    async def latest_id(self, chat_id: str) -> int:
        msgs = await self.client.get_messages(int(chat_id), limit=1)
        return msgs[0].id if msgs else 0

    async def fetch_range(
        self, chat_id: str, since: datetime, until: datetime, limit: int
    ) -> list[StoredMessage]:
        out = []
        # wait_time=0: no 1s pause per 100-message chunk (the loop stops itself at `since`/limit)
        it = self.client.iter_messages(int(chat_id), offset_date=until, wait_time=0)
        async for m in it:
            if m.date < since or len(out) >= limit:
                break
            if not getattr(m, "action", None):  # skip service messages (joins, pins…)
                out.append(await self._convert(m))
        out.reverse()
        return out

    async def fetch_ids(self, chat_id: str, ids: list[int]) -> list[StoredMessage]:
        msgs = await self.client.get_messages(int(chat_id), ids=ids, wait_time=0)  # ≤4 chunks
        keep = [m for m in msgs if m is not None and not getattr(m, "action", None)]
        return [await self._convert(m) for m in keep]

    async def send_reaction(self, chat_id: str, message_id: int, emoji: str | None) -> None:
        from telethon import errors
        from telethon.tl import functions, types

        assert self.bridge is not None
        ours = types.ReactionEmoji(emoticon=emoji or self.bridge.reaction)
        try:
            peer = await self.client.get_input_entity(int(chat_id))
            # SendReaction replaces our whole set: read what we picked so the user's own stays.
            msg = await self.client.get_messages(peer, ids=message_id)
            if msg is None:
                return
            results = getattr(msg.reactions, "results", None) or []
            chosen = [r.reaction for r in sorted(
                (r for r in results if r.chosen_order is not None), key=lambda r: r.chosen_order
            )]  # fmt: skip
            if emoji:
                if chosen:
                    return  # already reacted (ours or the user's): leave it
                new = [ours]
            elif ours in chosen:
                new = [r for r in chosen if r != ours]
            else:
                return  # nothing of ours to take back
            await self.client(
                functions.messages.SendReactionRequest(peer=peer, msg_id=message_id, reaction=new)
            )
        except (errors.FloodWaitError, errors.SlowModeWaitError) as e:
            raise SendRejected("retry_after", int(e.seconds)) from e

    async def send_saved(self, text: str) -> None:
        from telethon import errors

        try:
            for part in chunks(text):
                await self.client.send_message("me", part, parse_mode="md", link_preview=False)
        except errors.FloodWaitError as e:
            raise SendRejected("retry_after", int(e.seconds)) from e

    async def send_to(
        self, peer: str, text: str, photos: list[tuple[str, bytes]], *, doc: tuple[str, bytes] | None = None
    ) -> None:
        """Plain text to a @username (Liên hệ), then its photos as one album and `doc` as a file, both
        replying to the first part."""
        import io

        from telethon import errors

        try:
            to = await self.client.get_input_entity(peer)
        except (ValueError, errors.UsernameInvalidError, errors.UsernameNotOccupiedError) as e:
            raise SendRejected("forbidden") from e  # nothing sent yet: a plain failure, not "unknown"
        except errors.FloodWaitError as e:
            raise SendRejected("retry_after", int(e.seconds)) from e
        first = None
        try:
            for part in chunks(text):
                m = await self.client.send_message(to, part, parse_mode=None, link_preview=False)
                first = first or m
            if photos:
                files = []
                for name, data in photos:
                    f = io.BytesIO(data)
                    f.name = name  # Telethon tells a photo from a document by the extension
                    files.append(f)
                await self.client.send_file(to, files, reply_to=first.id if first else None)
            if doc:
                f = io.BytesIO(doc[1])
                f.name = doc[0]
                await self.client.send_file(to, f, force_document=True, reply_to=first.id if first else None)
        except (errors.FloodWaitError, errors.UserIsBlockedError, errors.UserPrivacyRestrictedError,
                errors.ChatWriteForbiddenError) as e:  # fmt: skip
            if first:  # the text went out already: a resend would send it twice (bridge: delivery_unknown)
                raise
            if isinstance(e, errors.FloodWaitError):
                raise SendRejected("retry_after", int(e.seconds)) from e
            raise SendRejected("forbidden") from e

    async def _entities(self, tags: list[tuple[int, int, int | str]]) -> list:
        from telethon import utils
        from telethon.tl import types

        out = []
        for off, length, uid in tags:
            if uid == "code":
                out.append(types.MessageEntityCode(off, length))
                continue
            if uid == "pre":
                out.append(types.MessageEntityPre(off, length, ""))
                continue
            if isinstance(uid, str):  # a link under its text (split_format)
                out.append(types.MessageEntityTextUrl(off, length, uid))
                continue
            try:  # known from the members list (session cache); unknown: the name goes as plain text
                user = utils.get_input_user(await self.client.get_input_entity(uid))
            except (ValueError, TypeError):
                log.info("mention of %s sent as plain text: user not cached", uid)
                continue
            out.append(types.InputMessageEntityMentionName(off, length, user))
        return out

    async def send_reply(
        self, chat_id: str, reply_to: int | None, text: str, random_id: int, topic_id: int | None
    ) -> SentMessage:
        from telethon import errors
        from telethon.tl import functions, types

        text, tags = split_format(text)
        try:  # resolving a tagged user is a request too: its flood wait is a plain rejection, nothing sent yet
            entities = await self._entities(tags)
            peer = await self.client.get_input_entity(int(chat_id))
            result = await self.client(
                functions.messages.SendMessageRequest(
                    peer=peer,
                    message=text,
                    random_id=random_id,
                    entities=entities or None,
                    # a new message in a forum topic still "replies" to the topic's top message
                    reply_to=types.InputReplyToMessage(reply_to_msg_id=reply_to, top_msg_id=topic_id)
                    if reply_to
                    else types.InputReplyToMessage(reply_to_msg_id=topic_id) if topic_id else None,
                )
            )
        except (errors.FloodWaitError, errors.SlowModeWaitError) as e:
            raise SendRejected("retry_after", int(e.seconds)) from e
        except (
            errors.ChatWriteForbiddenError,
            errors.ChatAdminRequiredError,
            errors.UserBannedInChannelError,
            errors.ChannelPrivateError,
        ) as e:
            raise SendRejected("forbidden") from e
        except errors.MessageIdInvalidError as e:
            raise SendRejected("reply_not_found") from e
        # Unknown errors (incl. RANDOM_ID_DUPLICATE) propagate => outbox status unknown.

        if isinstance(result, types.UpdateShortSentMessage):
            return SentMessage(message_id=result.id)
        updates = getattr(result, "updates", [])
        msg_id = next(
            (
                u.id
                for u in updates
                if isinstance(u, types.UpdateMessageID) and u.random_id == random_id
            ),
            None,
        )
        for u in updates:
            if isinstance(u, (types.UpdateNewMessage, types.UpdateNewChannelMessage)) and (
                msg_id is None or u.message.id == msg_id
            ):
                return SentMessage(
                    message_id=u.message.id, message=raw_to_stored(u.message, chat_id)
                )
        if msg_id is not None:
            return SentMessage(message_id=msg_id)
        raise RuntimeError("send result without message id")


def chunks(text: str, size: int = 4000) -> list[str]:
    """Split at line breaks (a longer line is cut) so each part fits one Telegram message, sized in UTF-16 units
    as Telegram counts (an emoji takes two)."""
    out, cur = [], ""
    for line in text.splitlines(keepends=True):
        while line:
            n = size  # code points that fit in `size` units: at most `size`, fewer with astral characters
            while (over := utf16_len(line[:n]) - size) > 0:
                n -= (over + 1) // 2  # each dropped character frees one or two units
            piece, line = line[:n], line[n:]
            if cur and utf16_len(cur) + utf16_len(piece) > size:
                out.append(cur)
                cur = ""
            cur += piece
    out.append(cur)
    return [p for p in out if p.strip()]
