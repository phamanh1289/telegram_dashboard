import type { Dict } from "..";

const msgs = (n: number | string) => (Number(n) === 1 ? "1 message" : `${n} messages`);

// English for the Lắng nghe tab (watch-inbox, lib/watch, its Settings card and loading scene); keys: the Vietnamese source.
export default {
  "tin chưa đọc": "unread",
  "Đã đọc": "Read",
  "Chưa đọc": "Unread",
  "đọc lại phần thay đổi": "read what changed",
  "cũ nhất ở trên": "oldest first",
  "Mới": "New",
  "Tag bạn": "Tagging you",
  "xử lý ở đây, Xong là đã đọc": "handle them here, Done marks them read",
  "Chưa đọc hoặc đã đọc": "Unread or read",
  "Tin bạn đã đánh dấu đọc": "Messages you marked read",
  "Đang gom tin…": "Gathering messages…",
  "Chưa đọc tin nào": "Nothing read yet",
  "Đã đọc hết": "All read",
  "{n} tin đã đọc": "{n} read",
  "{n} tin chưa đọc": "{n} unread",
  "Lọc theo người": "Filter by person",
  "Mọi nhóm ({n} tin)": (v) => `All groups (${msgs(v.n)})`,
  "{name} ({n} tin)": (v) => `${v.name} (${msgs(v.n)})`,
  "Đánh dấu đã đọc mọi tin đang hiện": "Mark every message shown as read",
  "Đọc hết": "Read all",
  "Tin bạn đánh dấu đã đọc nằm ở đây.": "Messages you mark read are kept here.",
  "Đã đọc hết!": "All read!",
  "Chuyển lại sang Chưa đọc": "Move back to Unread",
  "Đánh dấu đã đọc": "Mark read",
  "Đánh dấu chưa đọc": "Mark unread",
  "Không lưu được trạng thái đọc, thử lại": "Couldn't save the read state, try again",
  "Đang nhặt tin của họ, kể cả không tag bạn": "Picking up their messages, tagged or not",
  "Đang dò tin họ đã sửa hay xóa": "Looking for messages they edited or deleted",
  "Không cần trả lời / đã xử lý nơi khác; không thả reaction trên Telegram. Muốn thả reaction: Shift+bấm hoặc menu ⋯.":
    "No reply needed / handled elsewhere; leaves no reaction on Telegram. To add one: Shift+click or the ⋯ menu.",
  "Xong, thả reaction": "Done, with a reaction",
  "Lắng nghe": "Listening",
  "Mọi tin những người bạn lắng nghe gửi trong nhóm, kể cả không tag bạn, để đọc lại và theo dõi tin họ sửa.":
    "Everything the people you listen to write in the groups, tagged or not, to read back and follow their edits.",
  "Đang lắng nghe những người bạn chọn trong các nhóm": "Listening to the people you picked in the groups",
  "Tải lại danh sách tin lắng nghe": "Reload the messages",
  "Có trả lời": "Answered",
  "tin gốc ↔ trả lời, Đối chiếu ngay": "original ↔ reply, check right away",
  "Đối chiếu code {n} cặp": "Check {n} pairs against the code",
  "AI soi code dự án với từng cặp tin gốc ↔ trả lời của nhóm này và trả về một bảng: đã làm đúng, lệch, chưa làm.":
    "AI checks each original ↔ reply pair of this group against the project code and returns a table: done right, off, not done.",
  "đối chiếu": "check",
  "Thêm người cần lắng nghe": "Add someone to listen to",
  "Mọi người ({n} tin)": (v) => `Everyone (${msgs(v.n)})`,
  "{n} nhóm": (v) => (Number(v.n) === 1 ? "1 group" : `${v.n} groups`),
  "Đã sửa": "Edited",
  "Tin mới và tin họ đã sửa sau khi bạn đọc": "New messages, and ones they edited after you read them",
  "Người lắng nghe": "People listened to",
  "Thêm / bớt người lắng nghe: mọi tin họ gửi trong các nhóm về đây": "Add / remove people to listen to: everything they write in the groups lands here",
  "Chưa lắng nghe ai": "Not listening to anyone yet",
  "Muốn nghe mọi tin của PO / PM, Mobile…: thêm người, mọi tin họ gửi trong các nhóm (kể cả không tag bạn) về đây.":
    "To hear everything PO / PM, Mobile… write: add them, and everything they write in the groups (tagged or not) lands here.",
  "Tin mới của những người bạn lắng nghe, câu trả lời cho tin của họ, và tin họ sửa sau khi bạn đọc, sẽ tự hiện ở đây.":
    "New messages from the people you listen to, the answers to them, and ones they edit after you read them, show up here by themselves.",
  "Mọi tin họ gửi trong nhóm về trang Lắng nghe, kể cả không tag bạn.": "Everything they write in the groups goes to the Listening page, tagged or not.",
  "Những người bạn lắng nghe: mọi tin họ gửi trong các nhóm (kể cả không tag bạn) về trang Lắng nghe để đọc lại; tin họ sửa sau khi bạn đọc quay lại Chưa đọc. Thêm người: lấy cả tin cũ trong cùng khoảng ngày với Việc cần xử lý. Cũng thêm / bớt được ngay ở trang Lắng nghe (nút Người lắng nghe).":
    "The people you listen to: everything they write in the groups (tagged or not) goes to the Listening page to read back; a message they edit after you read it returns to Unread. Adding someone also fetches their older messages over the same days as To do. You can also add / remove them right on the Listening page (the People listened to button).",
  "người": "people",
} satisfies Dict;
