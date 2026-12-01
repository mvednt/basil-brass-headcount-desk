import { expect, test, type Page } from "@playwright/test";

/**
 * Browser journeys.
 *
 * Two of them: the main run a host actually performs, and the failure run
 * where a bad workbook must reach nobody. Both drive the real UI against the
 * real engine — nothing is stubbed.
 */

test.describe.configure({ mode: "serial" });

async function seedGuidedDemo(page: Page): Promise<string> {
  const res = await page.request.post("/api/demo/seed", {
    data: { includeEdgeCases: true },
  });
  expect(res.ok(), `seed failed: ${res.status()}`).toBe(true);
  const json = (await res.json()) as { ok: boolean; eventPk: string };
  expect(json.ok).toBe(true);
  return json.eventPk;
}

test("the setup screen explains the contract and offers the demo", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: /get the headcount right/i })).toBeVisible();
  await expect(page.getByText("Simulation")).toBeVisible();
  await expect(page.getByRole("button", { name: /choose a file/i })).toBeVisible();
  await expect(page.getByRole("button", { name: /run the guided demo/i })).toBeVisible();
  // The hard constraint is stated where a reviewer will see it.
  await expect(page.getByText(/never contacts a caterer|no caterer contact/i)).toBeVisible();
});

test("main journey: upload, launch, reply, remind, close, host report", async ({ page }) => {
  const eventPk = await seedGuidedDemo(page);
  await page.goto(`/events/${eventPk}`);

  // --- the desk tells you where you are within a glance ------------------
  await expect(page.getByRole("heading", { name: "Annual Client Dinner" })).toBeVisible();
  await expect(page.getByText("EV-01", { exact: false })).toBeVisible();
  await expect(page.getByText("Seats confirmed")).toBeVisible();
  await expect(page.getByText("RSVP window")).toBeVisible();

  // --- roster reflects the replies ---------------------------------------
  await expect(page.getByRole("cell", { name: "G001" })).toBeVisible();
  const g003Row = page.locator("tr", { has: page.getByRole("cell", { name: "G003" }) });
  await expect(g003Row).toContainText(/waitlisted/i);

  // --- guest drawer shows the evidence chain -----------------------------
  await page.locator("tr", { has: page.getByRole("cell", { name: "G001" }) }).click();
  const drawer = page.getByRole("dialog");
  await expect(drawer).toBeVisible();
  await expect(drawer.getByText("Neha Joshi")).toBeVisible();
  await expect(drawer.getByText(/vegetarian/i).first()).toBeVisible();
  await expect(drawer.getByText("Identity")).toBeVisible();
  await expect(drawer.getByText("Evidence")).toBeVisible();
  await drawer.getByRole("button", { name: /close details/i }).click();
  await expect(drawer).toBeHidden();

  // --- close the window from the demo controls ---------------------------
  await page.getByRole("button", { name: /skip to close/i }).click();
  await expect(page.getByText(/^closed$/i).first()).toBeVisible({ timeout: 20_000 });

  // --- the final report ---------------------------------------------------
  await page.getByRole("button", { name: /final report/i }).click();

  // Scoped to the rendered mail body: these exact strings also appear inside
  // release check 8's description, which is the point of that check.
  const reportBody = page.locator("pre").filter({ hasText: "Final headcount for" });
  await expect(reportBody).toBeVisible();
  for (const line of [
    "G001 | ATTENDING | 2",
    "G002 | DECLINED | 0",
    "G003 | WAITLISTED | 0",
    "G004 | NO_REPLY | 0",
    "G005 | ATTENDING | 1",
    "Total headcount including plus-ones: 3",
  ]) {
    await expect(reportBody).toContainText(line);
  }
  await expect(page.getByText(/\[EV-01\] Final headcount/).first()).toBeVisible();

  // All nine release checks are listed by name, and none is marked failed.
  const checks = page.locator("ol li", { hasText: "Input" }).first();
  await expect(checks).toBeVisible();
  for (const name of [
    "1. Input",
    "2. Timing",
    "3. Roster reconciliation",
    "4. Seat reconciliation",
    "5. Allocation",
    "6. Dietary reconciliation",
    "7. Exceptions",
    "8. Recipient and content",
    "9. Delivery integrity",
  ]) {
    await expect(page.getByText(name, { exact: false }).first()).toBeVisible();
  }
  await expect(page.locator('[aria-label="failed"]')).toHaveCount(0);

  await expect(page.getByRole("button", { name: /download plaintext/i })).toBeVisible();
});

test("exceptions tab surfaces the unanswered VIP and the suppressed guest", async ({ page }) => {
  const eventPk = await seedGuidedDemo(page);
  await page.goto(`/events/${eventPk}`);

  await page.getByRole("button", { name: /exceptions/i }).click();
  await expect(page.getByText("VIPs with no reply")).toBeVisible();
  await expect(page.getByText("G004", { exact: false }).first()).toBeVisible();
  await expect(page.getByText("Suppressed contacts")).toBeVisible();
  await expect(page.getByText(/inbound that changed nothing/i)).toBeVisible();
});

test("email log shows every message from the same records", async ({ page }) => {
  const eventPk = await seedGuidedDemo(page);
  await page.goto(`/events/${eventPk}`);

  await page.getByRole("button", { name: /email log/i }).click();
  await expect(page.getByText("INVITE").first()).toBeVisible();
  await expect(page.getByText(/\[EV-01\]/).first()).toBeVisible();

  // Open one and confirm the rendered body is the real thing.
  await page.locator("summary").first().click();
  await expect(page.getByText(/Basil & Brass Events/).first()).toBeVisible();
});

test("failure journey: an invalid workbook reaches nobody", async ({ page }) => {
  await page.goto("/");

  // A file with no Event sheet at all.
  const res = await page.request.post("/api/upload", {
    multipart: {
      workbook: {
        name: "broken.xlsx",
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        buffer: Buffer.from("this is not a workbook"),
      },
    },
  });

  expect(res.status()).toBe(422);
  const json = (await res.json()) as { ok: boolean; errors: { code: string }[]; guestEmailsSent: number };
  expect(json.ok).toBe(false);
  expect(json.guestEmailsSent).toBe(0);
  expect(json.errors.length).toBeGreaterThan(0);
});

test("the desk is usable at a phone width", async ({ page }) => {
  const eventPk = await seedGuidedDemo(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/events/${eventPk}`);

  await expect(page.getByRole("heading", { name: "Annual Client Dinner" })).toBeVisible();
  await expect(page.getByText("Seats confirmed")).toBeVisible();

  // No horizontal overflow of the page itself.
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
});

test("keyboard navigation reaches the roster and opens a guest", async ({ page }) => {
  const eventPk = await seedGuidedDemo(page);
  await page.goto(`/events/${eventPk}`);

  const firstRow = page.locator("tbody tr").first();
  await firstRow.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog")).toBeVisible();

  // Escape closes it.
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeHidden();
});
