// Browser flows against the real server with the fake generator (deterministic, no API credit).
import { expect, test, type Page } from "@playwright/test";

// Fake-generator screenshots stay out of the repo; docs/screenshots comes from live-url.spec.ts.
const shots = "test-results/screenshots";

test.skip(!!process.env.E2E_BASE_URL, "fake-generator flows run against the local server only");

async function open(page: Page) {
  await page.goto("/");
  await expect(page.getByTestId("morning-select")).toHaveValue("2026-05-30");
}

async function generate(page: Page) {
  await page.getByTestId("generate").click();
  await expect(page.getByTestId("summary")).toBeVisible();
}

async function setInput(page: Page, mutate: (body: Record<string, unknown>) => void) {
  const box = page.getByTestId("input-json");
  if (!(await box.isVisible())) await page.locator("#input-panel > summary").click();
  const body = JSON.parse(await box.inputValue()) as Record<string, unknown>;
  mutate(body);
  await box.fill(JSON.stringify(body, null, 2));
}

test("select a morning, see loading, then an action-first handover", async ({ page }) => {
  await open(page);
  await page.getByTestId("morning-select").selectOption("2026-05-29");
  await expect(page.getByTestId("window-text")).toContainText("Fri 29 May");
  await page.getByTestId("morning-select").selectOption("2026-05-30");
  await expect(page.getByTestId("window-text")).toContainText("Sat 30 May");

  // Hold the response briefly so the loading state is observable.
  await page.route("**/handover", async (route) => {
    await new Promise((r) => setTimeout(r, 1500));
    await route.continue();
  });
  await page.getByTestId("generate").click();
  await expect(page.getByTestId("loading")).toBeVisible();
  await expect(page.getByTestId("generate")).toBeDisabled();
  await expect(page.getByTestId("loading")).toContainText(/Generating handover… \d+ s/);
  await page.screenshot({ path: `${shots}/loading.png` });
  await expect(page.getByTestId("summary")).toBeVisible();
  await page.unroute("**/handover");

  await expect(page.getByTestId("summary")).toContainText(/act now/i);
  await expect(page.getByTestId("section-act").getByTestId("item").first()).toBeVisible();
  await expect(page.getByTestId("section-pending")).toBeVisible();
  await expect(page.getByTestId("section-fyi")).toBeVisible();
  await expect(page.getByTestId("footer")).toContainText(/fake/);
  await page.screenshot({ path: `${shots}/handover-desktop.png`, fullPage: true });
});

test("warnings come first and name the suspicious entry", async ({ page }) => {
  await open(page);
  await generate(page);
  const warnings = page.getByTestId("warnings");
  await expect(warnings).toContainText("evt_0026");
  const w = await warnings.boundingBox();
  const s = await page.getByTestId("summary").boundingBox();
  expect(w!.y).toBeLessThan(s!.y);
});

test("evidence panel shows the source with the quote highlighted, and Esc returns focus", async ({ page }) => {
  await open(page);
  await generate(page);
  const item = page.getByTestId("section-act").getByTestId("item").first();
  const toggle = item.getByTestId("evidence-toggle");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  const panel = item.getByTestId("evidence-panel");
  await expect(panel).toBeVisible();
  await expect(panel.locator("mark").first()).toBeVisible();
  await panel.locator("mark").first().click();
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(toggle).toBeFocused();

  // A translated source carries the machine-translation label.
  const translated = page.getByTestId("item").filter({ hasText: "Translated" }).first();
  await translated.getByTestId("evidence-toggle").click();
  await expect(translated.getByTestId("evidence-panel")).toContainText(/machine translation/i);
});

test("empty feed shows the warning, never a success state", async ({ page }) => {
  await open(page);
  await setInput(page, (b) => {
    b.events = [];
    b.proseText = "";
  });
  await page.getByTestId("generate").click();
  await expect(page.getByTestId("warnings")).toContainText("No input received; verify the feed.");
  await expect(page.locator("body")).not.toContainText(/all clear/i);
  await expect(page.getByTestId("item")).toHaveCount(0);
});

test("a failed generation shows the error panel and Retry recovers", async ({ page }) => {
  await open(page);
  let failed = false;
  await page.route("**/handover", async (route) => {
    if (!failed) {
      failed = true;
      await route.fulfill({
        status: 502,
        contentType: "application/json",
        headers: { "X-Request-Id": "req-e2e-502" },
        body: JSON.stringify({ error: "generation_failed", message: "The handover could not be generated.", requestId: "req-e2e-502" }),
      });
    } else {
      await route.continue();
    }
  });
  await page.getByTestId("generate").click();
  const panel = page.getByTestId("error-panel");
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("502");
  await expect(panel).toContainText("req-e2e-502");
  await expect(panel).toBeFocused();
  await expect(page.getByTestId("item")).toHaveCount(0);
  await page.screenshot({ path: `${shots}/failure.png` });
  await page.getByTestId("retry").click();
  await expect(page.getByTestId("summary")).toBeVisible();
  await expect(panel).toBeHidden();
});

test("HTML in source text is rendered as text", async ({ page }) => {
  let dialog = false;
  page.on("dialog", async (d) => {
    dialog = true;
    await d.dismiss();
  });
  await open(page);
  const payload = "<img src=x onerror=alert(1)> Guest note at desk";
  await setInput(page, (b) => {
    (b.events as Record<string, unknown>[]).push({
      id: "evt_html",
      timestamp: "2026-05-30T03:00:00+08:00",
      type: "note",
      room: "101",
      guest: null,
      description: payload,
      status: "pending",
    });
  });
  await generate(page);
  const item = page.getByTestId("item").filter({ hasText: "evt_html" }).or(page.getByTestId("item").filter({ hasText: "<img" })).first();
  await item.getByTestId("evidence-toggle").click();
  await expect(item.getByTestId("evidence-panel")).toContainText(payload);
  expect(await page.locator("img").count()).toBe(0);
  expect(dialog).toBe(false);
});

test("keyboard reaches the controls and every evidence toggle", async ({ page }) => {
  await open(page);
  await generate(page);
  const toggles = await page.getByTestId("evidence-toggle").count();
  const reached = new Set<string>();
  for (let i = 0; i < 200 && reached.size < toggles + 2; i++) {
    await page.keyboard.press("Tab");
    const id = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el) return "";
      const t = el.getAttribute("data-testid");
      if (t === "evidence-toggle") return `toggle:${el.getAttribute("aria-controls")}`;
      return t ?? "";
    });
    if (id === "morning-select" || id === "generate" || id.startsWith("toggle:")) reached.add(id);
  }
  expect(reached.has("morning-select")).toBe(true);
  expect(reached.has("generate")).toBe(true);
  expect([...reached].filter((r) => r.startsWith("toggle:")).length).toBe(toggles);
});

test("mobile width is a single column without horizontal scroll", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  await generate(page);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await page.screenshot({ path: `${shots}/handover-mobile.png`, fullPage: true });
});
