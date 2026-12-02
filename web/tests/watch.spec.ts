import { expect, type Page, test } from "@playwright/test";

// Lắng nghe: tab Release (release words in any group, anyone) and a card that nests the answers to a message of the
// tab's people (fixture_server.py: B 1-5 by sender 8, kept for Lắng nghe; /group plays bridge.on_group live).
const CONTROL = `http://127.0.0.1:${process.env.E2E_CONTROL ?? "8799"}`;
const A = "-1001";

const ctl = (path: string, body: object) =>
  fetch(`${CONTROL}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("ytMode", "dev")); // signed in with no role: Telegram asks first
});

async function openWatch(page: Page) {
  await page.goto("/?chat=__watch__");
  await expect(page.getByRole("group", { name: "Tab lắng nghe" })).toBeVisible();
}

test("Release tab lists release messages from any group", async ({ page }) => {
  await ctl("/group", { chat: A, id: 900, text: "Mai golive bản 2.3 lúc 9h", sender: "7" });
  await ctl("/group", { chat: A, id: 901, text: "trưa nay ăn gì", sender: "7" }); // chatter: not kept
  await openWatch(page);
  await page.getByRole("group", { name: "Tab lắng nghe" }).getByRole("button", { name: /Release/ }).click();
  const rel = page.locator(`[data-testid=message][data-key="${A}:900"]`);
  await expect(rel).toBeVisible();
  await expect(page.locator(`[data-testid=message][data-key="${A}:901"]`)).toHaveCount(0);
  await rel.hover();
  await rel.getByRole("button", { name: "Đánh dấu đã đọc" }).click();
  await expect(rel).toHaveCount(0); // moved to Đã đọc
});

test("an outsider's answer nests under the question, and b opens Đối chiếu", async ({ page }) => {
  await page.goto("/");
  const headers = { origin: new URL(page.url()).origin };
  const r = await page.request.post("/api/watch/tabs", { data: { name: "PO", people: [{ user_id: "8", name: "Bình PO" }] }, headers });
  expect([204, 409]).toContain(r.status());
  await ctl("/group", { chat: A, id: 950, text: "status null thì app hiện gì?", sender: "8" }); // theirs, not a tag
  await ctl("/group", { chat: A, id: 951, text: "Đã fix: null thì ẩn badge", sender: "9", reply_to: 950 });
  await openWatch(page);
  await page.getByRole("group", { name: "Tab lắng nghe" }).getByRole("button", { name: /^PO/ }).click();
  const pairs = page.locator("section", { has: page.getByText("Có trả lời", { exact: true }) });
  const card = pairs.locator("li", { has: page.locator(`[data-key="${A}:950"]`) }).filter({ has: page.locator(`[data-key="${A}:951"]`) });
  await expect(card.first()).toBeVisible(); // the answer sits in the question's card, under Có trả lời
  await page.locator(`[data-testid=message][data-key="${A}:950"]`).focus();
  await page.keyboard.press("b");
  await expect(page.getByRole("dialog")).toBeVisible();
});
