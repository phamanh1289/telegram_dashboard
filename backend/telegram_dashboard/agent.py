"""Headless Claude Code (or Codex/Antigravity, see providers.py) sessions for tasks: no Terminal, driven
and shown from the dashboard.

Each turn is one `claude -p` process (the prompt goes in via stdin); follow-ups resume the same
session id. Output is normalized to a small JSONL log the UI polls. Nothing needs approval here,
so a task runs with a fixed permission mode: `plan` (read-only) or `acceptEdits`.
"""

import asyncio
import contextlib
import json
import logging
import time
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from pathlib import Path

from . import provider_cmds, providers
from .ai import at_usernames
from .ai_prompts import LANG_TURN, SCOPE_TURN
from .ai_run import cli_reason
from .claude import note_run
from .config import child_env, kill_tree, on_path, reap_after_exit
from .errors import ApiError
from .links import delete_links, links_dir

log = logging.getLogger("telegram_dashboard.agent")

STREAM_LIMIT = 32 * 1024 * 1024  # one stream-json line can carry a whole file read
# After a result the CLI can linger (background agents, hooks): quiet this long = the turn is over.
AFTER_RESULT_IDLE = 20.0


def _key(project: str) -> str:
    """One edit line per project, however its path was written."""
    return str(Path(project).expanduser().resolve())


def session_ref(task_id: str) -> str:
    """The session code the page shows (web/src/lib/inbox.ts `sessionId`)."""
    return f"REF-{task_id[-6:]}"


def tasks_dir(settings) -> Path:
    return settings.data_dir / "tasks"


def task_result_path(settings, task_id: str) -> Path:
    return tasks_dir(settings) / f"{task_id}.result.md"


def read_task_result(settings, task_id: str) -> str | None:
    p = task_result_path(settings, task_id)
    return at_usernames(p.read_text(errors="replace")[:20000]) if p.is_file() else None


def task_active_at(settings, task_id: str) -> datetime | None:
    """Last activity of a session: its log is appended on every turn and step."""
    p = tasks_dir(settings) / f"{task_id}.log.jsonl"
    return datetime.fromtimestamp(p.stat().st_mtime, UTC) if p.is_file() else None


def read_task_prompt(settings, task_id: str) -> str:
    """Prompt of a task older than prompts in the DB (its seed file minus the footer)."""
    p = tasks_dir(settings) / f"{task_id}.md"
    return p.read_text(errors="replace").split("\n\n---\nKhi xong,")[0] if p.is_file() else ""


def delete_task_files(settings, task_id: str) -> None:
    for suffix in (".md", ".result.md", ".log.jsonl"):
        (tasks_dir(settings) / f"{task_id}{suffix}").unlink(missing_ok=True)
    delete_links(settings, task_id)


class AgentRunner:
    def __init__(self, settings):
        self.settings = settings
        self.procs: dict[str, asyncio.subprocess.Process] = {}
        self.pumps: dict[str, asyncio.Task] = {}
        # Reserved before the first await (no double turn), with its process once spawned.
        self._starting: dict[str, asyncio.subprocess.Process | None] = {}
        self._cancel: set[str] = set()  # stopped while starting: never registered
        self._started: dict[str, asyncio.Event] = {}  # set once start() is through (stop() waits on it)
        self._why: dict[str, str] = {}  # stopped on purpose: what the log says instead of the exit code
        self.side: dict[str, asyncio.Task] = {}  # turns run in this process (Trợ lý AI), not by a CLI
        self.on_idle: Callable[[str], None] | None = None  # a CLI turn ended (autobe sends what waited for it)
        # One edit turn per project at a time: two writing the same tree overwrite each other's files, run builds over
        # each other and mix their "Thay đổi" / PR. Plan turns stay parallel. FIFO (asyncio.Lock wakes in order).
        self._locks: dict[str, asyncio.Lock] = {}
        self._holds: dict[str, tuple[str, asyncio.Lock]] = {}  # task_id → (project key, its lock) while it edits
        self._waits: dict[str, tuple[str, asyncio.Future, str]] = {}  # task_id → (project key, its wait, what was
        # typed), in line order
        self._waited: set[str] = set()  # waited in line during its current start() (tasks.start_task re-snapshots)

    @property
    def available(self) -> bool:
        p = providers.chosen(self.settings, task=True)
        return on_path(self.settings.ai_task_command) if p == "claude" else providers.installed(self.settings, p)

    def _zeplin(self, task_id: str, text: str) -> bool:
        """A Zeplin link in this turn or an earlier one of the session (its log)."""
        if providers.ZEPLIN.search(text):
            return True
        with contextlib.suppress(OSError):
            return bool(providers.ZEPLIN.search(self.log_path(task_id).read_text(errors="replace")))
        return False

    def log_path(self, task_id: str) -> Path:
        return tasks_dir(self.settings) / f"{task_id}.log.jsonl"

    def ran(self, task_id: str) -> bool:
        """Whether a turn of this session ever reached its CLI: start() logs the prompt only once the CLI has it. A
        first turn that failed before (a bad command, a stopped start) leaves just its error: there is nothing to
        resume. No log at all (an old session): taken as ran."""
        p = self.log_path(task_id)
        if not p.is_file():
            return True
        with p.open(errors="replace") as f:
            return any('"kind": "user"' in line for line in f)

    def running(self, task_id: str) -> bool:
        return task_id in self.procs or task_id in self._starting or task_id in self.side

    def queued(self, task_id: str) -> dict | None:
        """In line for its project's edit slot: {"pos": 1 = next, "after": the task editing now, "text": what was typed
        for the turn (the log gets it once the turn starts)}; None: not waiting."""
        if task_id not in self._waits:
            return None
        key, _, text = self._waits[task_id]
        line = [t for t, w in self._waits.items() if w[0] == key]
        after = next((t for t, (k, _) in self._holds.items() if k == key), None)
        return {"pos": line.index(task_id) + 1, "after": after, "text": text}

    def editing(self, project: str, but: str = "") -> str | None:
        """The session editing this project now (other than `but`), if any: a PR must not commit its half-made files."""
        key = _key(project)
        return next((t for t, (k, _) in self._holds.items() if k == key and t != but), None)

    def waited(self, task_id: str) -> bool:
        return task_id in self._waited

    async def _edit_slot(self, task_id: str, project: str, preview: str) -> None:
        """Take the project's edit slot, waiting in line (queued()) while another session's edit turn runs. Its holder
        frees it when its turn ends (_free). Stopped while in line: 409 task_cancelled."""
        key = _key(project)
        lock = self._locks.setdefault(key, asyncio.Lock())
        # a free lock whose next holder was woken but has not run yet still has it in _waits: queue behind it, never
        # wait on acquire() unseen (the caller would block a whole turn, not shown in line)
        if lock.locked() or any(w[0] == key for w in self._waits.values()):
            self._waited.add(task_id)
            w = asyncio.ensure_future(lock.acquire())
            self._waits[task_id] = (key, w, preview)
            try:
                await w
            except asyncio.CancelledError:
                if w.done() and not w.cancelled():  # got it as the wait was cancelled: hand it on
                    lock.release()
                if task_id in self._cancel:
                    raise ApiError(409, "task_cancelled") from None
                raise
            finally:
                self._waits.pop(task_id, None)
        else:
            await lock.acquire()
        self._holds[task_id] = (key, lock)

    def _free(self, task_id: str) -> None:
        """The edit turn is over: the next session in line for its project starts."""
        if held := self._holds.pop(task_id, None):
            held[1].release()

    @property
    def busy(self) -> bool:
        """Any task running or still starting (an update must not restart under it)."""
        return bool(self.procs or self._starting or self.side)

    def read(self, task_id: str, after: int = 0) -> tuple[list[dict], int]:
        """(items after byte offset `after`, the offset to poll from next). Only whole lines: the pump may be
        mid-write. A log shorter than `after` (the session ran again) reads nothing and gives its size: the page
        starts over from 0. Seeks, so a 1.5 s poll of a long session reads just what is new."""
        p = self.log_path(task_id)
        if not p.is_file():
            return [], 0
        with p.open("rb") as f:
            if after > (size := f.seek(0, 2)):
                return [], size
            f.seek(after)
            raw = f.read()
        raw = raw[: raw.rfind(b"\n") + 1]
        items = []
        for ln in raw.decode(errors="replace").splitlines():
            if not ln.strip():
                continue
            try:
                items.append(json.loads(at_usernames(ln)))  # a JSON line: "@user" needs no escaping
            except ValueError:
                log.warning("task %s: unreadable log line skipped", task_id)
        return items, after + len(raw)

    def note(self, task_id: str, text: str) -> None:
        """A line from the app in the session log (a PR opened from it, ...)."""
        self._append(task_id, {"kind": "note", "text": text})

    def _append(self, task_id: str, item: dict) -> None:
        """`at` (epoch seconds) lets the page show how long each step and turn took."""
        with self.log_path(task_id).open("a") as f:
            f.write(json.dumps(item | {"at": round(time.time(), 1)}, ensure_ascii=False) + "\n")

    def _why_failed(self, task_id: str, e: BaseException, stopped: bool = False) -> str:
        """What a turn's log ends with when it did not finish: why it was stopped, else its error."""
        if stopped or isinstance(e, asyncio.CancelledError):
            return self._why.pop(task_id, "Đã dừng.")
        if isinstance(e, ApiError):
            return f"AI lỗi ({e.code}){f': {e.detail}' if e.detail else ''}"
        return f"AI lỗi: {e!r}"

    async def start(
        self, task_id: str, project: str, text: str | Callable[[], Awaitable[str]], mode: str, session_id: str,
        resume: bool, ai: tuple[str | None, str | None] = (None, None), *, auto: bool = False, mcp: bool = False,
        preview: str = "",
    ) -> str:  # fmt: skip
        """Run one turn. `text` may be made here (reading links takes seconds): the task already
        shows running meanwhile, not stopped, and a second send meanwhile is busy.
        Returns once the process has the prompt; output streams into the log.
        A new session (not `resume`) replaces the old log and result, once it is running.
        `ai`: the session's own model/effort (None: the task picks in AI settings; an effort alone goes on that pick).
        `mcp`: this turn may use the user's own MCP servers / plugins (provider_cmds.task_cmd; an edit turn).
        `auto`: Vòng BE sent this turn, not the user (marked in the log: how much the automation runs can be counted).
        An edit turn waits in line while another session edits the same project (queued(); `preview`: what it shows).
        Returns the session id to keep: Codex and Antigravity name a new one ("codex:" in, "codex:<id>" out).
        Stopped while starting: the process is killed and 409 task_cancelled. A new session (not `resume`) that never
        ran ends its log with why, before it stops showing running: its page follows it from the id alone
        (tasks.start_task does not wait for this)."""
        if self.running(task_id):
            raise ApiError(409, "task_busy")
        if self.settings.forbids_project(project):  # registered before the rule, or the app itself
            raise ApiError(422, "project_forbidden")
        self._starting[task_id] = proc = None
        self._started[task_id] = asyncio.Event()
        provider, sid = providers.split_session(session_id)
        try:
            tasks_dir(self.settings).mkdir(mode=0o700, exist_ok=True)
            if mode == "edit":  # before the links are read: the turn's text is made once it is its turn
                await self._edit_slot(task_id, project, preview)
            if callable(text):
                text = await text()
            if task_id in self._cancel:  # stopped (deleted) while links were read: no CLI, nothing more on disk
                raise ApiError(409, "task_cancelled")
            choice = providers.run_choice(self.settings, task=True, provider=provider)  # the session's CLI
            if ai[0] is not None:  # picked for this session: used as is, no step-down
                choice = (ai[0], ai[1] or "", False)
            elif ai[1]:
                choice = (choice[0], ai[1], choice[2])
            links = links_dir(self.settings, task_id)  # long link content saved for this task (links.py)
            read_dir = str(links) if links.is_dir() else None
            zeplin, hint = provider_cmds.zeplin_for(text, found=self._zeplin(task_id, text), provider=provider)
            text += hint
            cmd = provider_cmds.task_cmd(self.settings, provider, mode, sid, resume, *choice[:2], read_dir,
                                     mcp=mcp, zeplin=zeplin, project=project)  # fmt: skip
            env = {**child_env(), **provider_cmds.run_env(provider, zeplin, mcp and mode != "plan")}
            try:  # its own process group: a kill also reaches the shell commands it started
                proc = await asyncio.create_subprocess_exec(
                    *cmd, cwd=project, stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
                    limit=STREAM_LIMIT, env=env, start_new_session=True,
                )  # fmt: skip
            except OSError as e:
                log.warning("agent for task %s not started: %s", task_id, e)
                raise ApiError(502, "task_launch_failed", detail=type(e).__name__) from None
            self._starting[task_id] = proc
            try:
                proc.stdin.write(providers.stdin(provider, text + (LANG_TURN + SCOPE_TURN if resume else "")))
                await proc.stdin.drain()
                proc.stdin.close()
            except OSError:  # the CLI quit at once (bad flag, unknown session): stderr says why
                kill_tree(proc)
                err = (await proc.communicate())[1]
                log.warning("agent for task %s exited: %s", task_id, err.decode(errors="replace")[-300:])
                raise ApiError(502, "task_launch_failed", detail=cli_reason(None, err)) from None
            if provider in providers.OTHERS and not resume:  # its first event names the new session
                session_id = await self._new_thread(task_id, proc, provider)
            if task_id in self._cancel:
                raise ApiError(409, "task_cancelled")
            self.procs[task_id] = proc
        except BaseException as e:
            self._free(task_id)
            if proc is not None and proc.returncode is None:
                kill_tree(proc)
                await proc.wait()
            stopped = task_id in self._cancel
            if not resume or task_id in self._waited:  # a turn that waited in line: nobody is there to read the error
                why = self._why_failed(task_id, e, stopped)
                with contextlib.suppress(OSError):
                    if task_id in self._waited and preview.strip():  # never logged: what it was, to send again
                        quote = "\n".join(f"> {ln}" for ln in preview.strip().splitlines())
                        # mode: "Chạy tiếp" goes on as the turn that never ran (an edit turn waits in line again)
                        self._append(task_id, {"kind": "note", "text": f"Lượt đang chờ chưa chạy:\n\n{quote}",
                                               "mode": mode})  # fmt: skip
                    self._append(task_id, {"kind": "result", "error": True, "text": why})
            if isinstance(e, ApiError) and stopped:
                raise ApiError(409, "task_cancelled") from None
            raise
        finally:
            self._starting.pop(task_id, None)
            self._waited.discard(task_id)
            self._cancel.discard(task_id)
            self._started.pop(task_id).set()
        # The pump owns the process from here; it first runs after these sync lines.
        self.pumps[task_id] = asyncio.create_task(self._pump(task_id, proc, choice, provider))
        if not resume:
            task_result_path(self.settings, task_id).unlink(missing_ok=True)
            self.log_path(task_id).unlink(missing_ok=True)
        # mode, and on an edit turn mcp: autobe reads whether edits were let, and with the user's MCP / plugins
        flags = ({"mcp": mcp} if mode == "edit" else {}) | ({"auto": True} if auto else {})
        self._append(task_id, {"kind": "user", "text": text, "mode": mode, **flags})
        return session_id

    def side_start(self, task_id: str, prompt: dict, run: Callable[[], Awaitable], text_of: Callable[..., str]):
        """A turn run in this process (Trợ lý AI: `run()` gives the result, `text_of` its Markdown), logged like a CLI
        turn: the session shows running, Stop cancels it. Once this returns the turn is logged and busy. Awaiting the
        task and being cancelled (a page leaving) cancels it too."""
        if self.running(task_id):
            raise ApiError(409, "task_busy")
        tasks_dir(self.settings).mkdir(mode=0o700, exist_ok=True)
        self._append(task_id, {"kind": "user", **prompt})

        async def turn():
            try:
                r = await run()
            except (asyncio.CancelledError, Exception) as e:
                self._append(task_id, {"kind": "result", "error": True, "text": self._why_failed(task_id, e)})
                raise
            text = text_of(r)
            task_result_path(self.settings, task_id).write_text(text)
            self._append(task_id, {"kind": "result", "error": False, "text": text})
            return r

        task = self.side[task_id] = asyncio.create_task(turn())
        # cleared once done whatever ended it (even cancelled before it ran), after its last log line
        task.add_done_callback(lambda t: self.side.pop(task_id) if self.side.get(task_id) is t else None)
        return task

    @staticmethod
    async def _new_thread(task_id: str, proc, provider: str) -> str:
        async def first() -> str:
            async for ev in providers.events(proc.stdout):
                for i in providers.items(provider, ev, {}):
                    if i["kind"] == "session" and i["id"]:
                        return i["id"]
            return ""

        try:
            thread = await asyncio.wait_for(first(), 30)
        except TimeoutError:
            thread = ""
        if not thread:
            kill_tree(proc)
            err = (await proc.communicate())[1]
            log.warning("%s for task %s gave no session: %s", provider, task_id, err.decode(errors="replace")[-300:])
            raise ApiError(502, "task_launch_failed", detail=cli_reason(None, err))
        return f"{provider}:{thread}"

    def _items(self, task_id: str, provider: str, ev: dict, st: dict) -> list[dict]:
        """Display items of one event; a CLI update can add event shapes: one we can't read is
        skipped, never the end of the run."""
        try:
            return [i for i in providers.items(provider, ev, st) if i["kind"] not in ("session", "reset", "delta")]
        except Exception:
            log.warning("task %s: skipped unreadable %r event", task_id, ev.get("type"), exc_info=True)
            return []

    async def _pump(self, task_id: str, proc: asyncio.subprocess.Process, choice=("", "", False),
                    provider="claude") -> None:  # fmt: skip
        got_result, t0, st, ref = False, time.monotonic(), {}, session_ref(task_id)
        err = asyncio.create_task(proc.stderr.read())
        reap = asyncio.create_task(reap_after_exit(proc))
        try:
            # once a result is in, a CLI that stays alive but silent is done, not "running"
            idle = lambda: AFTER_RESULT_IDLE if got_result else None  # noqa: B023, E731 (reads it live)
            try:
                async for ev in providers.events(proc.stdout, idle):
                    for item in self._items(task_id, provider, ev, st):
                        # work after a result means the turn goes on: only a result that stays last ends it
                        got_result = item["kind"] == "result"
                        if got_result:
                            run = (providers.run_model(provider, st.get("model"), choice[0]), *choice[1:])
                            final = item.pop("final")
                            note_run(self.settings, "agent", run, final, time.monotonic() - t0, None, ref=ref)
                            cost = final.get("total_cost_usd") if isinstance(final, dict) else None
                            if isinstance(cost, int | float):  # the CLI's own estimate: the session sums its turns
                                item["cost"] = round(float(cost), 4)
                            if not item["error"]:  # a failed turn is not a result
                                task_result_path(self.settings, task_id).write_text(item["text"])
                        self._append(task_id, item)
            except TimeoutError:
                log.info("task %s: no output %ss after its result, ending the run", task_id, AFTER_RESULT_IDLE)
                kill_tree(proc)
            code = await proc.wait()
            if not got_result:
                note_run(self.settings, "agent", choice, None, time.monotonic() - t0,
                         "ai_cancelled" if task_id in self._why else f"exit_{code}", ref=ref)  # fmt: skip
                tail = (await err).decode(errors="replace").strip()[-400:]
                text = self._why.get(task_id) or tail or f"Tiến trình dừng (mã {code})."
                self._append(task_id, {"kind": "result", "error": True, "text": text})
        except Exception as e:
            log.warning("agent output of task %s failed: %r", task_id, e, exc_info=True)
            self._append(task_id, {"kind": "result", "error": True,
                                   "text": f"Lỗi đọc output: {e!r}"})  # fmt: skip
        finally:
            kill_tree(proc)  # nobody reads its output any more: it, or what it left behind, stops now
            self._why.pop(task_id, None)
            if proc.returncode is None:
                await proc.wait()
            err.cancel()
            reap.cancel()
            if self.procs.get(task_id) is proc:
                del self.procs[task_id]
            if self.pumps.get(task_id) is asyncio.current_task():
                del self.pumps[task_id]
            self._free(task_id)
            if self.on_idle:
                self.on_idle(task_id)

    async def stop(self, task_id: str, why: str = "Đã dừng.") -> None:
        """Stop the run (and what it started) and wait until its pump is done, so nothing writes to
        the log after. A turn still starting is cancelled: start() kills it and never registers it."""
        if task_id in self._starting:
            self._cancel.add(task_id)
            if wait := self._waits.get(task_id):  # still in line: leaves it, its log saying why
                self._why[task_id] = why
                wait[1].cancel()
            if (starting := self._starting[task_id]) is not None:
                kill_tree(starting)
            if started := self._started.get(task_id):  # until start() is through: a delete after leaves nothing behind
                await started.wait()
        proc = self.procs.get(task_id)
        if proc:
            self._why[task_id] = why
            if proc.returncode is None:
                kill_tree(proc, term=True)
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(proc.wait(), 5)
            kill_tree(proc)  # also what it left behind holding the output pipe (the pump waits on it)
        if pump := self.pumps.get(task_id):
            await asyncio.gather(pump, return_exceptions=True)
        if side := self.side.get(task_id):
            self._why[task_id] = why
            side.cancel()
            await asyncio.gather(side, return_exceptions=True)
            self._why.pop(task_id, None)  # cancelled before it ran: nobody read it

    async def stop_all(self) -> None:
        why = 'Server khởi động lại nên lượt này dừng giữa chừng. Gửi tin (vd "tiếp tục") để chạy tiếp.'
        await asyncio.gather(*(self.stop(t, why) for t in {*self.procs, *self._starting, *self.side}))

    def new_session(self, provider: str | None = None) -> str:
        return providers.new_session(self.settings, provider)
