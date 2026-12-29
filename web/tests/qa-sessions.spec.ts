import { expect, type Page, test } from "@playwright/test";

// Q&A threads asked from one AI Agent session ("#REF-…" in the ask): one entry in the list, a whole-session summary,
// and the session's ask buttons telling sent from answered. Q&A, outbox and the session log are mocked per test.
const A = "-1001";
const TASK = "20260101-000000-e2e001"; // fixture_server.py's AI Agent session
const NOW = Date.now();
const msg = (id: string, text: string, sender: "me" | "be", reply: string | null, ago: number) => ({
  chat_id: A, message_id: id, sender_id: sender === "me" ? "1" : "8", sender_name: sender === "me" ? "Anh" : "Minh",
  sender_username: sender === "me" ? null : "minh_be", text, date: new Date(NOW - ago).toISOString(), edit_date: null,
  reply_to_id: reply, topic_id: null, outgoing: sender === "me", media_kind: null, deleted: false, links: [],
});
const item = (code: string, question: object, answers: object[]) =>
  ({ code, chat_title: "Nhóm Dự án", question, answers, done: false, holding: [], accepted: null });
const qa = (page: Page, items: object[]) =>
  page.route(/\/api\/qa\?/, (r) => r.fulfill({ json: { items, truncated: false } }));

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("ytMode", "dev"));
});

test("one session's threads: one entry, answered counted against the ask, the whole session summed up", async ({ page }) => {
  await qa(page, [
    item("#QA_BE_1", msg("10", "@minh_be API login trả 500?\n#REF-abc123\n#QA_BE_1", "me", null, 3e6), [msg("11", "Thiếu district", "be", "10", 2e6)]),
    // posted as a reply to Minh's message: his message leads the thread, the ask is a reply nobody answered yet
    item("#QA_BE_2", msg("20", "Màn đơn hàng trắng", "be", null, 2.9e6), [msg("21", "@minh_be Lỗi từ API nào?\n#REF-abc123\n#QA_BE_2", "me", "20", 2.8e6)]),
    item("#QA99", msg("30", "@minh_be Deploy staging lúc nào?\n#QA99", "me", null, 5e5), []),
  ]);
  let body: { message_ids: string[]; starts: string[]; accepted_id: string | null } | null = null;
  await page.route("**/api/qa/summary", (r) => {
    body = r.request().postDataJSON();
    return r.fulfill({ contentType: "application/x-ndjson", body: `${JSON.stringify({ done: { text: "**API login:** thiếu district" } })}\n` });
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/?qa=${A}`);

  const head = page.getByRole("button", { name: /^REF-abc123/ }); // the entry, not its rows (their text names the code too)
  await expect(head).toContainText("2 câu hỏi");
  await expect(head).toContainText("1/2 đã trả lời"); // the reply-ask is not its own answer
  await expect(head).toHaveAttribute("aria-expanded", "true"); // one still waits: open
  await expect(page.locator('button[data-qa="#QA99"]')).toBeVisible(); // not of the session: its own row

  await page.locator('button[data-qa="#QA_BE_1"]').click();
  await page.getByRole("button", { name: "Cả phiên 2" }).click();
  await page.getByRole("button", { name: "AI tóm tắt kết luận cả phiên" }).click();
  await expect(page.getByText("Kết luận cả phiên (AI)")).toBeVisible();
  expect(body).toEqual(expect.objectContaining({ message_ids: ["10", "11", "20", "21"], starts: ["10", "20"], accepted_id: null }));

  await head.click(); // folds even while it holds the open thread
  await expect(head).toHaveAttribute("aria-expanded", "false");
});

test("a session's sent ask: ✓ while unanswered, ✓✓ once answered, a click opens its Q&A", async ({ page }) => {
  await page.route(/\/api\/tasks(\?|$)/, async (r) => {
    const tasks: { id: string }[] = await (await r.fetch()).json();
    await r.fulfill({ json: tasks.map((t) => (t.id === TASK ? { ...t, chat_id: A, message_id: "111" } : t)) });
  });
  await page.route(new RegExp(`/api/tasks/${TASK}/events`), (r) => r.fulfill({ json: {
    items: [{ kind: "result", text: "**Cần hỏi lại**\n**BE:**\n> @minh_be\n> 1. API login trả gì?" }], next: 1, total: 1, running: false } }));
  await page.route(/\/api\/outbox\//, (r) => r.fulfill({ json: {
    request_id: r.request().url().split("/").pop(), code: null, chat_id: A, reply_to_message_id: "111", status: "sent", message_id: "40" } }));
  const ask = msg("40", "@minh_be\n1. API login trả gì?\n\n#REF-e2e001\n#QA_BE_5", "me", null, 1e6);
  await qa(page, [item("#QA_BE_5", ask, [])]);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/?task=${TASK}`);

  const btn = page.getByRole("button", { name: "Mở Q&A #QA_BE_5" });
  await expect(btn).toBeEnabled();
  await expect(btn.locator("svg.lucide-check")).toBeVisible();

  await page.unroute(/\/api\/qa\?/);
  await qa(page, [item("#QA_BE_5", ask, [msg("41", "Trả token + hạn", "be", "40", 5e5)])]);
  await page.reload();
  await expect(btn.locator("svg.lucide-check-check")).toBeVisible();

  await btn.click();
  await expect(page.locator('button[data-qa="#QA_BE_5"]')).toHaveAttribute("aria-current", "true");
});

test("posting an ask shows its Q&A code on the answer at once, not after the next poll", async ({ page }) => {
  let sent: { qa: boolean; qa_role: string } | null = null;
  await page.route(/\/api\/tasks(\?|$)/, async (r) => {
    const tasks: { id: string }[] = await (await r.fetch()).json();
    await r.fulfill({ json: tasks.map((t) => (t.id === TASK ? { ...t, chat_id: A, message_id: "111" } : t)) });
  });
  await page.route(new RegExp(`/api/tasks/${TASK}/events`), (r) => r.fulfill({ json: {
    items: [{ kind: "result", text: "**Cần hỏi lại**\n\n**BE:**\n> @minh_be\n> 1. API login trả gì?\n\n**Trạng thái**\n- `chờ trả lời`\n- Chờ BE confirm" }],
    next: 1, total: 1, running: false } }));
  await page.route(/\/api\/outbox\//, (r) => r.fulfill({ status: 404, json: { error: { code: "not_found" } } }));
  await page.route("**/api/messages/reply", (r) => {
    const body = r.request().postDataJSON();
    sent = body;
    return r.fulfill({ json: { request_id: body.request_id, code: null, chat_id: A, reply_to_message_id: "111", status: "sent", message_id: "40" } });
  });
  const ask = msg("40", "@minh_be\n1. API login trả gì?\n\n#REF-e2e001\n#QA_BE_5", "me", null, 0);
  await page.route(/\/api\/qa\?/, (r) => r.fulfill({ json: { items: sent ? [item("#QA_BE_5", ask, [])] : [], truncated: false } }));
  await page.setViewportSize({ width: 1440, height: 900 });
  const read = page.waitForResponse(/\/api\/qa\?/); // the list is read (empty) before the click
  await page.goto(`/?task=${TASK}`);
  await read;

  await page.getByRole("button", { name: "Gửi ý này vào nhóm" }).click();
  await expect(page.getByRole("region", { name: "Trạng thái" }).getByRole("button", { name: "Mở Q&A #QA_BE_5" })).toBeVisible();
  expect(sent).toEqual(expect.objectContaining({ qa: true, qa_role: "BE" }));
});
