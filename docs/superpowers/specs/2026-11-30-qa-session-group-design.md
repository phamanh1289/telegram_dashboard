# Q&A gom theo phiên AI (#REF)

## Vì sao
Một phiên AI Agent (`#REF-xxxxxx`) gửi nhiều câu hỏi cho BE / PO / QC; mỗi câu thành một Q&A riêng (`#QA_BE_…`), rải rác trong danh sách, không biết thuộc phiên nào, phải mở từng chuỗi để biết phiên đã được trả lời tới đâu.

## Mục tiêu
- Danh sách Q&A (nhóm và "Câu hỏi của tôi"): từ 2 chuỗi cùng `#REF` → một cụm (mở/gập có animation, tiến độ "n/m đã trả lời").
- Khung đọc chuỗi: nút "AI tóm tắt kết luận" có phạm vi `Câu này | Cả phiên (n)`.
- Màn phiên AI Agent: ý đã gửi hiện "đã trả lời" và bấm mở đúng Q&A.

## Không làm
- Không gộp các câu vào một mã `#QA` (mất trạng thái từng ý, câu trả lời trộn chuỗi).
- Không thêm nút gửi hàng loạt câu trả lời về phiên (đã có "Tự chuyển trả lời vào phiên AI" + "Gửi AI n/total").
- Không thêm endpoint, không thêm lượt đọc Telegram.

## Cách làm (đã chọn: gom ở client)
| Cách | Kết luận |
|---|---|
| A. Client đọc `#REF` có sẵn trong text câu hỏi (hoặc tin của mình trong chuỗi), gom từ cache `qaQuery` | Chọn: 0 lượt đọc mới, 0 endpoint |
| B. Backend thêm `ref` + endpoint quét theo REF | Bỏ: thêm lượt đọc live qua `LIVE_READS` |
| C. Cả phiên dùng chung một mã `#QA` | Bỏ: mất "đã trả lời / Chốt" từng ý |

- `refOf` / `byRef` trong `features/telegram/lib/qa.ts`, tính một lần theo danh sách (memo).
- Phiên AI Agent đọc `qaQuery(chat, 7)`: cùng key với poll của inbox (7 ngày mặc định), chỉ ý đã gửi mới bật query, không timer từng dòng.
- `/qa/summary` thêm `starts` (tùy chọn): id tin mở đầu từng chuỗi; có `starts` thì giữ mọi câu hỏi khi cắt và dùng prompt "nhiều chuỗi cùng phiên" (kết luận từng câu).

## Giới hạn
- "Cả phiên" chỉ trong một nhóm (endpoint nhận một `chat_id`).
- Chuỗi ngoài khoảng ngày đang xem không vào cụm; ở phiên AI Agent, chuỗi cũ hơn 7 ngày không hiện "đã trả lời".
- Cụm chỉ gom phần "theo ngày"; câu quá hạn nhắc vẫn đứng ở mục "Chưa ai trả lời".
