import { expect, it, vi } from "vitest";
import { buildRecoveryEmailHtml } from "../recovery-email";

vi.mock("@/lib/app-url", () => ({ getAppUrl: () => "https://app.test" }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/email/send-transactional", async (importOriginal) => ({ ...(await importOriginal<object>()), sendTransactionalEmail: vi.fn() }));

it("provides a way to request another link without business details", () => {
  const html = buildRecoveryEmailHtml({
    clientName: "Sam & Jo",
    recoveryUrl: "https://app.test/portal/signup",
  });
  expect(html).toContain("Hi Sam &amp; Jo,");
  expect(html).toContain('request another at <a href="https://app.test/portal/recovery"');
  expect(html).not.toContain("This portal account is with");
  expect(html).not.toContain("Questions? Call");
});
