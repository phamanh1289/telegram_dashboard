# Lắng nghe: cặp hỏi–đáp + tab Release

## Vì sao

Tab Lắng nghe (Telegram) dùng cho 3 việc, hôm nay đều thiếu hoặc khó:

1. PO confirm một tin → cần thấy ngay tin được reply để chạy Đối chiếu (BE / Android).
   Hôm nay: tin gốc nằm sau chữ nhỏ "↳ tin gốc" (gập), nút Đối chiếu nấp sau ✓.
2. Thông báo release / go-live → hôm nay không có gì nhận diện.
3. Vài người đặc biệt (người trong tab) hỏi, **người ngoài tab** trả lời → cần thấy cặp hỏi–đáp để tự đối chiếu
   với Android. Hôm nay câu trả lời của người ngoài tab không được lưu (`watched` chỉ giữ tin người trong tab).

## Mục tiêu / không làm / tránh

- Mục tiêu: mỗi dòng là một **cặp** (tin gốc ↔ tin, hoặc câu hỏi ↔ câu trả lời) nhìn được ngay, Đối chiếu một bấm;
  tab **Release** gom tin release / go-live mọi nhóm, có thông báo desktop.
- Không làm: AI lọc tin release (bản đầu dùng từ khóa); ô sửa từ khóa trong Cài đặt; lấy lại câu trả lời cũ
  (trước lúc app chạy) của người ngoài tab.
- Tránh (thất bại dù chạy được): đọc Telegram riêng từng dòng / poll mỗi dòng; thêm lối vào thứ hai cho Đối chiếu;
  quét toàn bộ tin từng nhóm (FloodWait).

## Cách làm đã chọn (A)

| Cách | Đánh đổi | Chọn |
|---|---|---|
| **A. Mở rộng bảng `watched`** (cột mới) | Dùng lại seen / edited / deleted / rev / SSE; câu trả lời cũ không có | ✅ người dùng chọn |
| B. Bảng mới riêng | Viết lại toàn bộ đọc / sửa / xóa, không lợi gì | loại |
| C. Đọc live khi mở dòng | Có câu trả lời cũ, nhưng đọc Telegram từng dòng, không có Chưa đọc / thông báo | loại |

## Backend

### Schema (`storage/schema.py`, migration mới `_watched_kinds` cuối `MIGRATIONS`, qua `_add_cols`)
- `answer_of INTEGER NULL`: id tin (cùng chat) mà tin này trả lời, khi tin là câu trả lời của **người ngoài tab**
  cho một tin đang lưu của người trong tab.
- `release INTEGER NOT NULL DEFAULT 0`: tin khớp từ khóa release.
- Một tin có thể vừa của người trong tab vừa `release=1` (hiện ở cả tab người đó lẫn tab Release, chung trạng thái đọc).

### Nhận diện release (`telegram/release.py`, hàm thuần `is_release(text) -> bool`)
- Bỏ dấu + thường hóa (dùng `fold` có sẵn cho `text_fold`), regex có ranh giới từ:
  `release`, `go live` / `go-live` / `golive`, `deploy`, `len prod` / `production`, `hotfix`, `rollout`,
  `v\d+\.\d+(\.\d+)?`. Hằng số `RELEASE_WORDS` một chỗ.
- Có một test nhỏ `tests/test_release.py` (khớp / không khớp vài câu tiếng Việt thật).

### Live (`telegram/transport.py` `_on_new`)
Tin không phải của mình, trong nhóm, được lưu khi **một trong các điều sau** đúng, với cờ gộp lại:
1. Người gửi trong một tab bất kỳ → lưu (như cũ).
2. `reply_to` trỏ tới tin đang có trong `watched` của người trong tab, người gửi **khác** người hỏi (người dùng
   chốt: **mọi người trả lời đều lồng**, kể cả người cùng tab hay tab khác) → gắn `answer_of=reply_to`.
3. `is_release(text)` → gắn `release=1`.
4. Tin sửa (`edit`) mà đã có trong `watched` → lưu lại (sửa / Chưa đọc lại như tin người trong tab).
- Một tin có `answer_of` hiện **lồng dưới câu hỏi** ở tab của người hỏi; nếu người trả lời cũng ở một tab thì ở tab
  của họ nó vẫn là dòng thường kèm tin gốc. Cùng một hàng `watched` → chung trạng thái đọc. Người trả lời cùng tab
  với người hỏi: chỉ lồng, không thành dòng riêng.
- Tin của chính mình (`out`) không lưu vào Lắng nghe (giữ như cũ).
- `watch_store` nhận thêm cờ cho từng tin; trả về số tin **mới chèn có `release=1`** để bridge thông báo.

### Thông báo
- `bridge.on_watch`: tin release mới (chèn lần đầu) và `self.notify` bật → `notify_mac("Release · {title}", sender, body)`
  (body theo `NOTIFY_PREVIEW` như tag). Không thông báo khi backfill.

### Backfill release (cùng lượt `backfill` hiện có, sau `fetch_mentions`)
- `transport.fetch_release(cutoff)`: mỗi từ khóa chính một lần tìm toàn cục (`iter_messages(None, search=word)`),
  dừng khi `date < cutoff`, chỉ nhóm, lọc lại bằng `is_release`. FloodWait → `PartialBackfill` như hiện có.
- Không backfill câu trả lời của người ngoài tab (chỉ live).

### API `/api/watch`
- `list_watched` giữ: sender trong rule `watch` **hoặc** `release=1` **hoặc** `answer_of` trỏ tới tin còn được giữ của
  người trong tab. Giới hạn 300 / sender như cũ.
- (Quyết định của Claude) Câu trả lời nằm trong khung ngày mà câu hỏi nằm ngoài khung / ngoài giới hạn 300: API
  **kéo thêm câu hỏi** về (một truy vấn theo danh sách `answer_of`), để cụm không mồ côi.
- `WatchItem` thêm `answer_of: str | None`, `release: bool`. Sinh lại `api.generated.d.ts` (`npm run api:types`).

## Frontend (`features/telegram`)

### Tab
- Hàng tab Lắng nghe: tab cố định **"Release"** (icon loa) đứng đầu, không xóa được, khóa nội bộ `__release__`
  (không đụng tên tab người dùng). Số chưa đọc như các tab khác; nằm trong số ở thanh bên.
- Tab Release: Chưa đọc / Đã đọc, một danh sách, mới nhất ở trên, lọc nhóm như cũ; trống thì giải thích từ khóa.

### Dòng = cặp
- Tin có `reply_to_id`: tin gốc **hiện sẵn** (Fold mở mặc định ở trang này, `MessageItem` thêm prop mở sẵn), đọc
  live qua `Evidence` / `readOrigin` đã gom request; tin gốc có trong danh sách thì lấy từ danh sách.
- Câu hỏi có câu trả lời (`answer_of`): câu trả lời xếp lồng ngay dưới câu hỏi (thụt, gọn); cả cụm là một mục.
  Cụm chưa đọc khi có bất kỳ tin nào chưa đọc; ✓ đánh dấu cả cụm.
- Nút **Đối chiếu** (`DeepPick` có sẵn) đứng ngoài, cạnh ✓, cho dòng có tin gốc hoặc có câu trả lời
  (cụm: câu hỏi = tin hỏi, xác nhận = câu trả lời mới nhất, qua `open({ m, q })`). Không thêm lối vào mới: đây là
  nút có sẵn được đưa ra khỏi chỗ nấp.

- (Quyết định của Claude) Cụm xếp theo **tin mới nhất trong cụm**: câu trả lời mới đẩy cụm lên như một tin mới.
- (Quyết định của Claude) Q&A: tin thuộc trang Q&A vẫn chỉ ở Q&A. Câu hỏi thuộc Q&A → ẩn cả cụm; chỉ một câu trả
  lời thuộc Q&A → bỏ riêng câu trả lời đó.

### Mục trong Chưa đọc (tab người)
Tag bạn → **Có trả lời** (dòng có tin gốc hoặc có câu trả lời; không gọi "Hỏi–đáp" để khỏi lẫn trang Q&A) → Đã sửa /
xóa → Mới.

### Thêm (bonus)
- Phím `b`: Đối chiếu dòng đang chọn (cạnh j / k / Enter đã có, ghi ở dải phím tắt).
- Khi đã lọc theo **một nhóm**: nút "Đối chiếu code N cặp" dùng lại `DeepBulkAction` (đối chiếu hàng loạt theo nhóm
  đã có ở Briefing; nó cần một `chatId` nên chỉ hiện khi lọc một nhóm).

### Bắt buộc theo repo
- Chuỗi mới vi + en (`useT`, `i18n/en/inbox.ts`); `Fold` / animation cho mọi gập mở; `Hint` cho icon; guide
  `guide/{vi,en}/telegram-navigation.json` mục Lắng nghe cập nhật theo nhãn UI.
- File ≤ 600 dòng: `watch-inbox.tsx` (224) có thể tách phần cụm hỏi–đáp ra `watch-pairs.tsx`.

## Kiểm
- `uv run pytest -q tests/test_repo_guards.py tests/test_release.py` + test watch storage liên quan, Ruff.
- `npm run typecheck && npm run lint`.
- Chạy app copy ở scratchpad (không đụng `:8765`, không build đè `web/out`) xem tab Release, cặp hỏi–đáp, đo
  `AiFetching` vẫn ở giữa.

## Để builder tự quyết
- Tên file / hàm cụ thể, cách thụt câu trả lời, thứ tự kiểm trong `_on_new` miễn đúng 4 luật trên.
- Danh sách từ khóa có thể tinh chỉnh khi test với tin thật.
