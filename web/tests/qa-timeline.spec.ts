import { expect, type Page, test } from "@playwright/test";

// The Q&A thread timeline: opens at the newest message, question bar, jump down, "Tiếp nhận",
// long text clamp, and the attach popup listing only others' unsent replies (one left: straight to the session).
const A = "-1001";
const TASK = "20260101-000000-e2e001";
const NOW = Date.now();
const msg = (id: string, text: string, me: boolean, ago: number) => ({
  chat_id: A, message_id: id, sender_id: me ? "1" : "8", sender_name: me ? "Anh" : "Minh", sender_username: me ? null : "minh_be",
  text, date: new Date(NOW - ago).toISOString(), edit_date: null, reply_to_id: id === "10" ? null : "10", topic_id: null,
  outgoing: me, media_kind: null, deleted: false, links: [],
});
const LONG = Array.from({ length: 40 }, (_, k) => `Dòng giải thích số ${k + 1} của BE về field address`).join("\n");
const answers = [
  msg("11", "Đã ghi nhận, BE đang xem, có kết quả mình báo lại", false, 9e6),
  msg("12", "@minh_be cập nhật giúp mình nhé", true, 8e6),
  msg("13", LONG, false, 7e6),
  ...Array.from({ length: 8 }, (_, k) => msg(String(20 + k), `Trả lời ngắn số ${k + 1}`, false, 6e6 - k * 1e5)),
  msg("30", "Tin cuối cùng của chuỗi", false, 1e5),
];
const item = { code: "#QA_BE_7", chat_title: "Nhóm Dự án", question: msg("10", "@minh_be address ghi đè cả nhóm?\n#REF-e2e001\n#QA_BE_7", true, 1e7),
  answers, done: false, holding: ["11"], accepted: null };

async function setup(page: Page, sent: Record<string, string[]>) {
  await page.addInitScript(() => localStorage.setItem("ytMode", "dev"));
  await page.route(/\/api\/qa\?/, (r) => r.fulfill({ json: { items: [item], truncated: false } }));
  await page.route(/\/api\/tasks\/sent/, (r) => r.fulfill({ json: sent }));
  await page.route(/\/api\/chats\/-1001\/messages\/10$/, (r) => r.fulfill({ json: item.question })); // the chain's #REF
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/?qa=${A}`);
  await page.locator('button[data-qa="#QA_BE_7"]').click();
}
const feed = (page: Page) => page.locator('ol[aria-label="Chuỗi #QA_BE_7"]').locator("xpath=..");
const gap = (page: Page) => feed(page).evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);

test("thread opens at its newest message; question bar, jump down, Tiếp nhận, Xem thêm", async ({ page }) => {
  await setup(page, {});
  await expect(page.locator('[data-testid="message"][data-id="30"]')).toBeInViewport();
  await expect.poll(() => gap(page)).toBeLessThan(2);

  // the question scrolled away: the bar recalls it; a click brings the question back and the bar folds
  const bar = page.getByRole("button", { name: /Hỏi · Bạn:/ });
  await expect(bar).toBeInViewport();
  await bar.click();
  await expect(page.locator('[data-testid="message"][data-id="10"]')).toBeInViewport();
  await expect(bar).toBeHidden(); // the fold shut once the question is back in view

  // far up: the jump button; it brings the end back
  const jump = page.getByRole("button", { name: "Xuống tin mới nhất" });
  await expect(jump).toBeVisible();
  await jump.click();
  await expect.poll(() => gap(page)).toBeLessThan(2);
  await expect(jump).toBeHidden();

  await expect(page.locator('[data-id="11"]').getByText("Tiếp nhận")).toBeVisible();
  await expect(page.locator('[data-id="20"]').getByText("Tiếp nhận")).toHaveCount(0);

  const long = page.locator('[data-id="13"]');
  const more = long.getByRole("button", { name: "Xem thêm" });
  const h = () => long.locator("p").first().evaluate((p) => p.clientHeight);
  const shut = await h();
  await more.scrollIntoViewIfNeeded();
  await more.click();
  await expect(long.getByRole("button", { name: "Thu gọn" })).toHaveAttribute("aria-expanded", "true");
  await expect.poll(h).toBeGreaterThan(shut * 2);
  await expect(page.locator('[data-id="20"]').getByRole("button", { name: "Xem thêm" })).toHaveCount(0); // short: no toggle
});

test("attach popup: only others' unsent replies; one left goes straight to the session", async ({ page }) => {
  const sent = Object.fromEntries(["11", "13", ...Array.from({ length: 8 }, (_, k) => String(20 + k))].map((id) => [`${A}:${id}`, [TASK]]));
  await setup(page, { ...sent, [`${A}:30`]: [TASK] }); // every reply sent: nothing left to list
  const clip = page.locator('[data-testid="message"][data-id="30"]').getByRole("button", { name: /Đính kèm vào phiên/ });
  await clip.focus();
  await clip.press("Enter");
  await expect(page.getByText("Không còn tin trả lời nào của người khác chưa gửi vào phiên")).toBeVisible();
  await page.keyboard.press("Escape");

  // two unsent (13, 30): the menu lists just those, not yours (12) nor the sent ones
  const rest = Object.fromEntries(Object.entries(sent).filter(([k]) => k !== `${A}:13`));
  await page.unroute(/\/api\/tasks\/sent/);
  await page.route(/\/api\/tasks\/sent/, (r) => r.fulfill({ json: rest }));
  await page.reload();
  await page.locator('button[data-qa="#QA_BE_7"]').click();
  await clip.focus();
  await clip.press("Enter");
  const items = page.getByRole("menuitemcheckbox");
  await expect(items).toHaveCount(3); // "Mọi tin trả lời chưa gửi (2 tin)" + 2
  await expect(page.getByText("Mọi tin trả lời chưa gửi (2 tin)")).toBeVisible();
  await page.keyboard.press("Escape");

  // one unsent (30): straight to the session, no menu
  await page.unroute(/\/api\/tasks\/sent/);
  await page.route(/\/api\/tasks\/sent/, (r) => r.fulfill({ json: sent }));
  await page.reload();
  await page.locator('button[data-qa="#QA_BE_7"]').click();
  await clip.focus();
  await clip.press("Enter");
  await expect(page.getByText(/Đã đính kèm #30 vào phiên/)).toBeVisible();
  await expect(page.getByRole("menu")).toHaveCount(0);
});
