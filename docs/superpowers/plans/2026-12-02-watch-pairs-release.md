# Lắng nghe: cặp hỏi–đáp + tab Release — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Lắng nghe hiện mỗi tin thành cặp (tin gốc / câu trả lời lồng), Đối chiếu một bấm, và có tab Release gom tin release / go-live mọi nhóm.

**Architecture:** Bảng `watched` thêm `answer_of` + `release`; bridge quyết định lưu một tin nhóm theo 4 luật; `/api/watch` trả thêm 2 trường và kéo câu hỏi ngoài khung ngày. Frontend gom hàng thành cụm (`clustersOf`), thêm tab cố định `__release__`, đưa `DeepPick` ra cạnh ✓.

**Tech Stack:** Python 3 / FastAPI / Telethon / SQLite; Next.js 16, React 19, TanStack Query 5, Tailwind 4, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-02-watch-pairs-release-design.md`

## Global Constraints

- Tham số tùy chọn mới: keyword-only; đổi chữ ký thì grep mọi caller (kể cả `tests/`, `web/tests/fixture_server.py`).
- Không đọc Telegram riêng từng dòng; không poll trong dòng list.
- Chuỗi UI mới: key tiếng Việt qua `useT()`, bản en trong `web/src/shared/lib/i18n/en/inbox.ts`.
- Gập / mở có animation (`Fold`; thêm / bớt dòng: `AnimatePresence` + `height: "auto"`); icon giải thích bằng `Hint`.
- File nguồn ≤ 600 dòng mục tiêu; `transport.py` đã 626 → code mới không vào đó ngoài lời gọi.
- Đổi DTO → `npm run api:types` từ root.
- Không đụng `:8765`, không build đè `web/out`; e2e chạy trên bản copy ở scratchpad.
- Commit chỉ khi người dùng yêu cầu (không có bước commit trong từng task).

## Review Focus

1. Gỡ người hỏi khỏi tab → câu trả lời của người ngoài tab cho họ cũng biến mất (không mồ côi). → Task 2 test.
2. Câu hỏi cũ hơn khung ngày, câu trả lời trong khung → API vẫn trả câu hỏi. → Task 2 test.
3. Người trong tab reply tin của chính mình → không thành `answer_of` (dòng thường kèm tin gốc). → Task 3 test.
4. Người ngoài tab reply một tin release của người ngoài tab → không lưu làm câu trả lời. → Task 3 test.
5. Người ngoài tab sửa câu trả lời đã lưu → lưu lại, Chưa đọc + `edited`. → Task 3 test.

---

### Task 1: Nhận diện release

**Files:**
- Create: `backend/telegram_dashboard/telegram/release.py`
- Test: `tests/test_release.py`

**Interfaces:**
- Produces: `is_release(text: str | None) -> bool`; `SEARCH_WORDS: tuple[str, ...]`;
  `async def search_release(client, convert, cutoff: datetime) -> list[tuple[str, StoredMessage]]`
  (`convert`: coroutine `Message -> StoredMessage`, tức `TelethonTransport._convert`).

- [ ] **Step 1: Viết test**

```python
from telegram_dashboard.telegram.release import is_release

def test_is_release_matches_announcements():
    for t in ["Release v2.3.1 lên store chiều nay", "Mai golive nhé", "Go-live 9h sáng", "go live xong",
              "đã deploy lên prod", "Lên prod lúc 17h", "Hotfix 1.4.2", "rollout 50% production", "v3.0 đã ra"]:
        assert is_release(t), t

def test_is_release_ignores_chatter():
    for t in ["", None, "unreleased branch", "deployment note ở wiki", "ok anh", "prodigy", "version mới thế nào"]:
        assert not is_release(t), t
```

- [ ] **Step 2: Chạy** `uv run pytest -q tests/test_release.py` → FAIL (module không có).
- [ ] **Step 3: Viết `is_release`**: `fold()` từ `storage/common.py`, một regex `re.compile(r"\b(release|go[\s-]?live|deploy(ed)?|len prod|production|hotfix|rollout|v\d+\.\d+(\.\d+)?)\b")`. Viết `search_release`: với mỗi từ trong `SEARCH_WORDS = ("release", "golive", "go live", "deploy", "hotfix", "production", "rollout")`, `client.iter_messages(None, search=w)` (tìm toàn cục), dừng khi `m.date < cutoff`, chỉ tin nhóm (`m.is_group`), lọc lại `is_release(m.message)`, khử trùng theo `(chat_id, id)`, tiêu đề lấy từ `(await m.get_chat()).title`. `FloodWaitError` → `raise PartialBackfill(out, e.seconds)` (import từ nơi transport đang import).
- [ ] **Step 4: Chạy** `uv run pytest -q tests/test_release.py` → PASS; `uv run ruff check backend/telegram_dashboard/telegram/release.py`.

---

### Task 2: Storage + API

**Files:**
- Modify: `backend/telegram_dashboard/storage/schema.py` (migration `_watched_kinds` cuối `MIGRATIONS`)
- Modify: `backend/telegram_dashboard/storage/watch.py` (`watch_store`, `list_watched`, mới `answer_parent`)
- Modify: `backend/telegram_dashboard/models.py:415` (`WatchItem`)
- Modify: `backend/telegram_dashboard/telegram/routes.py:238-245`
- Modify callers của `list_watched` (grep `list_watched`: routes, tests)
- Regenerate: `web/src/shared/lib/api.generated.d.ts`
- Test: `tests/test_watch.py`

**Interfaces:**
- Produces:
  - `watch_store(found: list[tuple[str, StoredMessage]], *, answer_of: int | None = None, release: bool = False) -> int` — cờ áp cho mọi tin trong lô; tin đã có: `answer_of = COALESCE(answer_of, ?)`, `release = MAX(release, ?)`.
  - `answer_parent(chat_id: str, message_id: int) -> str | None` — `sender_id` của hàng `watched` đó nếu sender còn trong rule `watch`, ngược lại `None`.
  - `list_watched(since, until, limit=300) -> list[tuple[str, StoredMessage, bool, bool, int | None, bool]]` — (title, m, seen, edited, answer_of, release). Giữ hàng khi: sender trong rule `watch`, **hoặc** `release=1`, **hoặc** `answer_of` trỏ tới hàng có sender trong rule `watch`. Sau đó kéo thêm (không lọc ngày) các câu hỏi được trả lời mà chưa có trong kết quả.
  - `WatchItem.answer_of: str | None = None`, `WatchItem.release: bool = False`.

- [ ] **Step 1: Viết test** trong `tests/test_watch.py` (dùng `msg(...)`, `client` như các test có sẵn):
  - `test_watch_answer_from_outsider_listed_under_question`: rule watch `44`; store tin A/1 của `44`; store A/2 của `7` với `answer_of=1` → `/api/watch` có A/2 với `answer_of == "1"`, `release is False`.
  - `test_watch_answer_drops_when_asker_removed` (Review Focus 1): như trên rồi xóa rule `44` → `/api/watch` rỗng.
  - `test_watch_pulls_question_older_than_range` (Review Focus 2): A/1 date 10 ngày trước, A/2 (answer_of=1) hôm nay; `GET /api/watch?since=<hôm qua>` → có cả A/1 và A/2.
  - `test_watch_release_from_anyone`: không rule nào; store A/3 sender `9` với `release=True` → `/api/watch` có A/3, `release is True`.
  - `test_answer_parent`: `answer_parent(A, 1) == "44"` khi rule còn; `None` khi tin không có / rule bị xóa.
- [ ] **Step 2: Chạy** `uv run pytest -q tests/test_watch.py` → các test mới FAIL.
- [ ] **Step 3: Viết** migration `_watched_kinds(c)`: `_add_cols(c, "watched", {"answer_of": "INTEGER", "release": "INTEGER NOT NULL DEFAULT 0"})`; sửa `_watched` để DB mới có sẵn 2 cột. Sửa `watch_store`, `list_watched`, thêm `answer_parent`; `WatchItem`; route map 6-tuple (`answer_of=str(a) if a else None`). Cập nhật mọi caller `list_watched`.
- [ ] **Step 4: Chạy** `uv run pytest -q tests/test_watch.py tests/test_inbox_features.py` → PASS; `npm run api:types` (root) rồi `git diff --stat web/src/shared/lib/api.generated.d.ts` thấy 2 trường mới.

---

### Task 3: Nhận tin live + backfill release + thông báo

**Files:**
- Modify: `backend/telegram_dashboard/telegram/bridge.py` (thay `on_watch` bằng `on_group`; Protocol `Transport` thêm `fetch_release`; `backfill` gọi nó)
- Modify: `backend/telegram_dashboard/telegram/transport.py:165-167` (`_on_new`), thêm `fetch_release` một dòng gọi `search_release`
- Modify: `tests/conftest.py` (`FakeTransport.fetch_release` trả `[]`)
- Test: `tests/test_watch.py`

**Interfaces:**
- Consumes: `is_release`, `search_release` (Task 1); `watch_store`, `answer_parent`, `is_watched` (Task 2).
- Produces:
  - `TelegramBridge.on_group(m: StoredMessage, title: str, *, edit: bool = False) -> None` — 4 luật:
    `mine = m.sender_id in self.watching`; `parent = answer_parent(chat, m.reply_to_id)` nếu có reply;
    `answer_of = m.reply_to_id if parent and parent != m.sender_id else None`; `release = is_release(m.text)`;
    `known = is_watched(chat, m.message_id)`; không có cái nào đúng → bỏ. Lưu `watch_store([(title, m)], answer_of=..., release=...)`.
    `release and not known and self.notify` → `notify_mac(f"Release · {title}", m.sender_name or "", body)` (body theo `NOTIFY_PREVIEW` như tag). Lỗi ghi: log như `on_watch` cũ, không ném.
  - `Transport.fetch_release(cutoff: datetime) -> list[tuple[str, StoredMessage]]`.
- `_on_new` (không phải `out`, trong nhóm): lọc rẻ trước khi `_convert`: `str(sender) in b.watching or is_release(msg.message) or (reply_to and is_watched(chat, reply_to)) or (edit and is_watched(chat, msg.id))` → `await b.on_group(converted, title, edit=edit)`. Đặt trước nhánh `tags_me`, giữ nguyên các nhánh khác.
- `backfill`: sau khối `fetch_mentions`, `fetch_release(cutoff)` → `watch_store(found, release=True)`; `PartialBackfill` → giữ phần đọc được, `retry = e.wait + 5` như tag. Không thông báo khi backfill.

- [ ] **Step 1: Viết test** (gọi `bridge.on_group` trực tiếp, `asyncio.run` / fixture async như test bridge có sẵn):
  - `test_on_group_answer_from_other_tab_person`: rule `44`, `55`; A/1 của `44`; `on_group(A/2 của 55, reply_to 1)` → hàng A/2 có `answer_of == 1`.
  - `test_on_group_self_reply_is_not_answer` (Review Focus 3): A/2 của `44` reply A/1 của `44` → lưu, `answer_of is None`.
  - `test_on_group_reply_to_release_not_stored` (Review Focus 4): A/5 của `9` `release` đã lưu; `on_group(A/6 của 8, reply_to 5, text "ok")` → A/6 không có trong `/api/watch`.
  - `test_on_group_outsider_answer_edit_reopens` (Review Focus 5): A/2 của `7` (answer_of 1) đã đọc; `on_group(A/2 text mới, edit_date mới, edit=True)` → `seen False`, `edited True`.
  - `test_on_group_release_notifies_once`: `bridge.notify = True`, patch `notify_mac` (patch theo tên tra cứu trong `bridge`) → gọi `on_group` tin release 2 lần → `notify_mac` được gọi 1 lần.
  - `test_backfill_stores_release`: `env.fake.fetch_release = lambda cutoff: _async([("Alpha", msg(A, 9, "golive 9h", sender="3"))])` → sau backfill, `/api/watch` có A/9 `release True`.
- [ ] **Step 2: Chạy** `uv run pytest -q tests/test_watch.py` → test mới FAIL.
- [ ] **Step 3: Viết** `on_group`, `fetch_release` (Protocol + transport + Fake), sửa `_on_new`, `backfill`. Grep `on_watch` để thay hết caller.
- [ ] **Step 4: Chạy** `uv run pytest -q tests/test_watch.py tests/test_storage_sync.py` → PASS; `uv run ruff check .`; `wc -l backend/telegram_dashboard/telegram/transport.py` không tăng quá ~10 dòng.

---

### Task 4: Frontend — dữ liệu cụm + tab Release

**Files:**
- Modify: `web/src/features/telegram/lib/watch.ts`
- Modify: `web/src/features/telegram/components/deep-think.tsx` (export mở dialog, `DeepPick` nhận `q`)
- Modify: `web/src/features/telegram/lib/inbox.ts` (`useListShortcuts` thêm `onDeep`)

**Interfaces:**
- Produces:
  - `RELEASE_TAB = "__release__"`.
  - `type WatchCluster = { head: WatchRow; answers: WatchRow[]; last: number; seen: boolean }` — `last`: ms của tin mới nhất trong cụm; `seen`: mọi tin đều đã đọc.
  - `clustersOf(rows: WatchRow[], senders: ReadonlySet<string>): WatchCluster[]` — đầu cụm: hàng có sender trong `senders` và không phải câu trả lời cho một đầu cụm khác cùng tab; câu trả lời (`answer_of` trỏ tới đầu cụm) lồng dưới, cũ → mới; câu trả lời của người trong `senders` cho câu hỏi cùng tab chỉ lồng, không thành cụm riêng; câu trả lời không tìm được câu hỏi trong `rows` bị bỏ (câu hỏi bị Q&A lấy → ẩn cả cụm).
  - `releaseRows(rows: WatchRow[]): WatchRow[]` = `rows.filter((r) => r.release)`.
  - `openDeep(t: { m: Message; q?: string }): void` export từ `deep-think.tsx` (chính là `open` hiện có).
  - `DeepPick({ m, q, className })` — `q?: string` id câu hỏi, chuyển vào `open({ m, q })`.
  - `useListShortcuts(items, onReply, actions, { onPick, initial, onDeep })` — `onDeep?: (m: Message) => void`, phím `b` gọi nó với dòng đang chọn.
- `WatchRow` lấy `answer_of`, `release` từ `WatchItem` (types sinh ở Task 2); tag thêm từ `pending` có `answer_of: null, release: false`.

- [ ] **Step 1: Viết** các hàm / type trên; grep `DeepPick` và `useListShortcuts` để chắc caller cũ không đổi hành vi.
- [ ] **Step 2: Chạy** `npm run typecheck && npm run lint` (root) → sạch.

---

### Task 5: Frontend — giao diện

**Files:**
- Create: `web/src/features/telegram/components/watch-pairs.tsx` (`WatchCard`)
- Modify: `web/src/features/telegram/components/watch-inbox.tsx`
- Modify: `web/src/features/telegram/components/message-item.tsx` (prop `quoteOpen`)
- Modify: `web/src/features/telegram/components/message/row-actions.tsx` (bỏ `DeepPick` gập khi có `edge`)
- Modify: `web/src/shared/lib/i18n/en/inbox.ts`

**Interfaces:**
- Consumes: Task 4 toàn bộ.
- Produces:
  - `MessageItem` prop `quoteOpen?: boolean` → trạng thái `quote` khởi tạo bằng nó.
  - `WatchCard({ c, now, focused, replyTo, onReply }: { c: WatchCluster; now: number; focused: string | null; replyTo: string | null; onReply: (m: Message) => void })`: đầu cụm là `MessageItem` (`quoteOpen` khi có `reply_to_id`), `edge` = `[DeepPick m={last answer ?? head} q={answers.length ? head.message_id : undefined}]` + ✓ (đánh dấu cả cụm qua `useSeen`, `Hint` như hiện có). Câu trả lời: danh sách thụt dưới đầu cụm, `MessageItem` gọn (`clamp`), thêm / bớt bằng `AnimatePresence` + `height: "auto"`. Tag (QuietDone) giữ nguyên cách render hiện có.
- `RowActions`: grep mọi nơi truyền `edge`; nơi nào còn cần Đối chiếu thì tự đặt nó trong `edge`; xóa dòng `{!tag && edge && deep}`.
- `WatchInbox`:
  - Hàng tab: tab `RELEASE_TAB` (nhãn `t("Release")`, icon `Megaphone`, số chưa đọc) đứng đầu, không có thùng rác; tab đang chọn mặc định là tab người đầu tiên, không có tab người thì là Release.
  - Tab Release: danh sách `releaseRows` mới nhất ở trên (không cụm, không mục con), Chưa đọc / Đã đọc, lọc nhóm; trống: `Empty` giải thích từ khóa + nút "Thêm tab lắng nghe" khi chưa có tab người.
  - Tab người: `clustersOf`; mục Chưa đọc: Tag bạn → `t("Có trả lời")` (cụm có câu trả lời hoặc đầu cụm có `reply_to_id`) → Đã sửa / xóa → Mới; cụm xếp theo `last` (Chưa đọc: cũ nhất trên; Đã đọc: mới nhất trên). Tìm / lọc người / nhóm áp trên đầu cụm và câu trả lời.
  - "Đọc hết": mọi hàng không phải tag trong các cụm đang hiện, kể cả câu trả lời.
  - `useListShortcuts(heads, onReply, false, { onDeep })`: `b` mở Đối chiếu cho cụm của dòng đang chọn (như nút trên dòng); dải phím tắt thêm `<Kbd>b</Kbd> {t("đối chiếu")}`.
  - Đã lọc một nhóm và có ≥1 cụm có câu trả lời / tin gốc: `DeepBulkAction chatId={group} title={tên nhóm} items={cụm → { text: head.text, message_ids: [head id, ...answers ids] hoặc [reply_to_id, head id] }} label={t("Đối chiếu code {n} cặp", { n })}`.
- Tách sao cho `watch-inbox.tsx` và `watch-pairs.tsx` đều ≤ 600 dòng.

- [ ] **Step 1: Viết** các thay đổi trên + chuỗi en cho mọi key mới.
- [ ] **Step 2: Chạy** `npm run typecheck && npm run lint` → sạch.

---

### Task 6: Guide + e2e + kiểm cuối

**Files:**
- Modify: `web/src/shared/lib/guide/vi/telegram-navigation.json`, `web/src/shared/lib/guide/en/telegram-navigation.json` (mục "Thanh bên › Lắng nghe": tab Release, cặp có trả lời lồng, Đối chiếu cạnh ✓, phím `b`, Đối chiếu hàng loạt khi lọc một nhóm; bỏ câu "Đối chiếu BE… mới trượt ra")
- Modify: `web/tests/fixture_server.py` (`seed`: thêm một tin release của người ngoài và một câu trả lời của người ngoài cho tin của `po`, qua `watch_store(..., release=True)` / `answer_of=`)
- Create: `web/tests/watch.spec.ts`

- [ ] **Step 1: Viết e2e** `watch.spec.ts`:
  - `Release tab lists release messages from any group`: mở `/?chat=__watch__`, bấm tab "Release" → thấy tin release seed; ✓ → sang Đã đọc.
  - `an outsider's answer nests under the question`: tạo tab qua `POST /api/watch/tabs` với `po`, mở tab → câu trả lời nằm trong cùng thẻ với câu hỏi, mục "Có trả lời"; tin gốc hiện sẵn (không cần bấm).
  - `b opens Đối chiếu for the selected pair`: `j` rồi `b` → dialog Đối chiếu mở.
- [ ] **Step 2: Chạy e2e trên bản copy scratchpad** (theo `AGENTS.md`, không `:8765`, không `web/out`): `npx playwright test web/tests/watch.spec.ts` → PASS. Đo tâm `AiFetching` so với vùng chờ khi đang cuộn (luật repo) ở tab Release.
- [ ] **Step 3: Kiểm toàn bộ**: `uv run pytest -q` ; `uv run ruff check .` ; `uv run pytest -q tests/test_repo_guards.py` ; `npm run typecheck && npm run lint` → đều sạch.
- [ ] **Step 4:** `codegraph sync` ở root; cập nhật `WORKING-CONTEXT.md` nếu có.
