// Real-browser check of the deployed service with the real model (final gate, plan §18.2).
// Runs only with E2E_BASE_URL set, e.g.
//   E2E_BASE_URL=https://shift-handover.wingman.web.id npx playwright test live-url
// The sample mornings are usually cached on the server; a cold run takes about a minute each.
import { expect, test, type Page } from "@playwright/test";

test.skip(!process.env.E2E_BASE_URL, "needs E2E_BASE_URL (live deployment)");
test.describe.configure({ mode: "serial", timeout: 240_000 });

const shots = "docs/screenshots";

async function generate(page: Page, morning: string) {
  await page.goto("/");
  await page.getByTestId("morning-select").selectOption(morning);
  await page.getByTestId("generate").click();
  await expect(page.getByTestId("summary")).toBeVisible({ timeout: 200_000 });
}

for (const morning of ["2026-05-29", "2026-05-30"]) {
  test(`live handover for ${morning}`, async ({ page }) => {
    await generate(page, morning);
    await expect(page.getByTestId("footer")).toContainText(/claude-/);
    const act = page.getByTestId("section-act").getByTestId("item");
    expect(await act.count()).toBeGreaterThan(0);
    const toggle = act.first().getByTestId("evidence-toggle");
    await toggle.click();
    const panel = act.first().getByTestId("evidence-panel");
    await expect(panel).toBeVisible();
    await expect(panel.locator("mark").first()).toBeVisible();
    await expect(page.locator("body")).not.toContainText(/everything is (fine|clear)/i);
    if (morning === "2026-05-30") {
      await expect(page.getByTestId("warnings")).toContainText("evt_0026");
      await page.screenshot({ path: `${shots}/handover-desktop.png`, fullPage: true });
    } else {
      await page.screenshot({ path: `${shots}/handover-29-may.png`, fullPage: true });
    }
  });
}

test("live failure panel and Retry", async ({ page }) => {
  await page.goto("/");
  let failed = false;
  await page.route("**/handover", async (route) => {
    if (!failed) {
      failed = true;
      await route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: "generation_failed", message: "The handover could not be generated. Retry, or read the source entries directly.", requestId: "forced-failure-demo" }) });
    } else {
      await route.continue();
    }
  });
  await page.getByTestId("generate").click();
  await expect(page.getByTestId("error-panel")).toBeVisible();
  await expect(page.getByTestId("error-panel")).toBeFocused();
  await page.screenshot({ path: `${shots}/failure.png` });
  await page.getByTestId("retry").click();
  await expect(page.getByTestId("summary")).toBeVisible({ timeout: 200_000 });
});

test("live loading state", async ({ page }) => {
  await page.goto("/");
  await page.route("**/handover", async (route) => {
    await new Promise((r) => setTimeout(r, 2500));
    await route.continue();
  });
  await page.getByTestId("generate").click();
  await expect(page.getByTestId("loading")).toContainText(/Generating handover… [1-9]\d* s/, { timeout: 5000 });
  await page.screenshot({ path: `${shots}/loading.png` });
  await expect(page.getByTestId("summary")).toBeVisible({ timeout: 200_000 });
});

test("live mobile width", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await generate(page, "2026-05-30");
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await page.screenshot({ path: `${shots}/handover-mobile.png`, fullPage: true });
});
