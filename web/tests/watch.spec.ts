import { expect, type Page, test } from "@playwright/test";

// Lắng nghe: one list of the people listened to (the header's list adds / removes them) and a card that nests the
// answers to a message of theirs (fixture_server.py: B 1-5 by sender 8, kept for Lắng nghe; /group plays bridge.on_group live).
const CONTROL = `http://127.0.0.1:${process.env.E2E_CONTROL ?? "8799"}`;
const A = "-1001";

const ctl = (path: string, body: object) =>
  fetch(`${CONTROL}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("ytMode", "dev")); // signed in with no role: Telegram asks first
});

async function openWatch(page: Page) {
  await page.goto("/?chat=__watch__");
  await expect(page.getByRole("button", { name: /^Người lắng nghe/ })).toBeVisible();
}

test("an outsider's answer nests under the question, and b opens Đối chiếu", async ({ page }) => {
  await page.goto("/");
  const headers = { origin: new URL(page.url()).origin };
  const r = await page.request.post("/api/rules", { data: { kind: "watch", value: "8", label: "Bình PO" }, headers });
  expect(r.status()).toBe(200);
  await ctl("/group", { chat: A, id: 950, text: "status null thì app hiện gì?", sender: "8" }); // theirs, not a tag
  await ctl("/group", { chat: A, id: 951, text: "Đã fix: null thì ẩn badge", sender: "9", reply_to: 950 });
  await openWatch(page);
  await page.getByRole("button", { name: /^Người lắng nghe/ }).click();
  await expect(page.getByRole("button", { name: "Xóa Bình PO" })).toBeVisible(); // the people list folds open in place
  const pairs = page.locator("section", { has: page.getByText("Có trả lời", { exact: true }) });
  const card = pairs.locator("li", { has: page.locator(`[data-key="${A}:950"]`) }).filter({ has: page.locator(`[data-key="${A}:951"]`) });
  await expect(card.first()).toBeVisible(); // the answer sits in the question's card, under Có trả lời
  await page.locator(`[data-testid=message][data-key="${A}:950"]`).focus();
  await page.keyboard.press("b");
  await expect(page.getByRole("dialog")).toBeVisible();
});
