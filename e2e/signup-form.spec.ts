/**
 * The sign-up form is in the first HTML, Google leads, and an unticked
 * terms box explains itself instead of disabling Create Account.
 */
import { test, expect } from "@playwright/test";

test.describe("@smoke sign-up form", () => {
  test("ships the offer and the form in the first response", async ({ request }) => {
    const response = await request.get("/signup");
    expect(response.status()).toBe(200);
    const html = await response.text();
    expect(html).toContain("Basic reports work without an API key");
    expect(html).toContain("Continue with Google");
    expect(html).toContain("or use email");
    expect(html).toContain('id="email"');
    expect(html).toContain('id="password"');
    expect(html).toContain('id="name"');
    expect(html).toContain('id="terms"');
    expect(html).not.toContain("confirmPassword");
    expect(html.indexOf("Continue with Google")).toBeLessThan(html.indexOf('id="email"'));
  });

  test("moves focus to the terms box instead of disabling Create Account", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/signup");
    const submit = page.getByRole("button", { name: "Create Account" });
    await expect(submit).toBeEnabled();
    await page.locator("#name").fill("Trial Owner");
    await page.locator("#email").fill("trial-owner@example.com");
    await page.locator("#password").fill("correct-horse-battery");
    await submit.click();
    await expect(page.locator("#terms")).toBeFocused();
    await expect(
      page.getByText("Tick to accept the Terms of Service and Privacy Policy."),
    ).toBeVisible();
  });
});
