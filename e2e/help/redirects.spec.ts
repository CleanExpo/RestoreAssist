import { test, expect } from "@playwright/test";

test("/faq is the public FAQ", async ({ page }) => {
  const response = await page.goto("/faq");
  expect(response?.status()).toBe(200);
  expect(page.url()).toContain("/faq");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
});
