import { expect, it, vi } from "vitest";
import { buildRecoveryEmailHtml } from "../recovery-email";

vi.mock("@/lib/app-url", () => ({ getAppUrl: () => "https://app.test" }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/email/send-transactional", async (importOriginal) => ({ ...(await importOriginal<object>()), sendTransactionalEmail: vi.fn() }));

it("escapes the business and provides a way to request another link", () => {
  const input = { clientName: "Sam", recoveryUrl: "https://app.test/portal/signup" };
  const html = buildRecoveryEmailHtml({
    ...input,
    businessName: "A & B",
    businessPhone: "07 5555 1234",
  });
  expect(html).toContain("This portal account is with A &amp; B. Questions? Call 07 5555 1234.");
  expect(html).toContain('href="https://app.test/portal/recovery"');
  expect(buildRecoveryEmailHtml(input)).not.toContain("This portal account is with");
});
