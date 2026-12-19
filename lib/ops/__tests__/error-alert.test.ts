import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ErrorAlertCollector,
  ERROR_DIGEST_MAX_FINGERPRINTS,
  __resetErrorAlertsForTests,
  fingerprintOf,
  normaliseMessage,
  startErrorAlerts,
  type ErrorAlertDeps,
} from "@/lib/ops/error-alert";
import { reportError } from "@/lib/observability";

function deps(over: Partial<ErrorAlertDeps> = {}) {
  const sendEmail = vi.fn(async () => "msg-1" as string | null);
  const post = vi.fn(async () => new Response("ok", { status: 200 }));
  const d: ErrorAlertDeps = {
    sendEmail,
    recipient: () => "ops@example.com",
    webhookUrl: () => undefined,
    post: post as unknown as typeof fetch,
    now: () => new Date("2026-12-17T12:00:00Z"),
    log: () => {},
    ...over,
  };
  return { d, sendEmail, post };
}

afterEach(() => {
  __resetErrorAlertsForTests();
  vi.restoreAllMocks();
});

describe("grouping", () => {
  it("one fault with different ids and numbers is one fingerprint", () => {
    const a = fingerprintOf({ name: "Error", route: "/api/x", message: "Invoice 1234 cmabcdefghijklmnopqrstu failed" });
    const b = fingerprintOf({ name: "Error", route: "/api/x", message: "Invoice 99 cmzzzzzzzzzzzzzzzzzzzzz failed" });
    expect(a).toBe(b);
    expect(normaliseMessage("took 3500ms")).toBe("took #ms");
  });

  it("different routes stay separate", () => {
    expect(fingerprintOf({ route: "/api/a", message: "x" })).not.toBe(
      fingerprintOf({ route: "/api/b", message: "x" }),
    );
  });
});

describe("digest", () => {
  it("sends nothing when nothing failed", async () => {
    const { d, sendEmail } = deps();
    const c = new ErrorAlertCollector(d);
    expect(await c.flush()).toBe("empty");
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("500 copies of one fault are one line with a count, in one email", async () => {
    const { d, sendEmail } = deps();
    const c = new ErrorAlertCollector(d);
    for (let i = 0; i < 500; i++) c.record({ name: "Error", route: "/api/jobs", stage: "create", message: `row ${i} failed` });
    c.record({ name: "TypeError", route: "/api/invoices", message: "boom" });
    expect(await c.flush()).toBe("sent");
    expect(sendEmail).toHaveBeenCalledTimes(1);
    const mail = sendEmail.mock.calls[0][0] as { to: string; subject: string; html: string };
    expect(mail.to).toBe("ops@example.com");
    expect(mail.subject).toMatch(/501 errors/);
    expect(mail.html).toContain("500 × Error on /api/jobs (create)");
    expect(mail.html).toContain("1 × TypeError on /api/invoices");
    // Cleared: the next window starts empty.
    expect(await c.flush()).toBe("empty");
  });

  it("escapes HTML in error text", async () => {
    const { d, sendEmail } = deps();
    const c = new ErrorAlertCollector(d);
    c.record({ message: "<script>x</script>" });
    await c.flush();
    expect((sendEmail.mock.calls[0][0] as { html: string }).html).not.toContain("<script>");
  });

  it("caps distinct faults and still counts the rest", async () => {
    const { d, sendEmail } = deps();
    const c = new ErrorAlertCollector(d);
    for (let i = 0; i < ERROR_DIGEST_MAX_FINGERPRINTS + 7; i++) c.record({ route: `/api/r-${i}`, message: "m" });
    expect(c.pendingCount()).toBe(ERROR_DIGEST_MAX_FINGERPRINTS + 7);
    await c.flush();
    expect((sendEmail.mock.calls[0][0] as { subject: string }).subject).toMatch(
      new RegExp(`${ERROR_DIGEST_MAX_FINGERPRINTS + 7} errors`),
    );
  });

  it("posts to the webhook when one is set", async () => {
    const { d, post } = deps({ webhookUrl: () => "https://hooks.example.com/x" });
    const c = new ErrorAlertCollector(d);
    c.record({ name: "Error", message: "boom" });
    expect(await c.flush()).toBe("sent");
    expect(post).toHaveBeenCalledTimes(1);
    const body = JSON.parse((post.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body.text).toMatch(/1 error in the last 15 minutes/);
  });

  it("tells the log when nobody is set to receive it", async () => {
    const log = vi.fn();
    const { d, sendEmail } = deps({ recipient: () => undefined, log });
    const c = new ErrorAlertCollector(d);
    c.record({ message: "boom" });
    expect(await c.flush()).toBe("no-recipient");
    expect(sendEmail).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalled();
  });

  it("a failing email provider neither throws nor feeds its own digest", async () => {
    const c = new ErrorAlertCollector(
      deps({
        sendEmail: async () => {
          // What sendEmail does when unconfigured: it reports an error.
          c.record({ name: "Error", stage: "email-send-config", message: "not configured" });
          return null;
        },
      }).d,
    );
    c.record({ message: "boom" });
    expect(await c.flush()).toBe("send-failed");
    expect(c.pendingCount()).toBe(0);
  });
});

describe("wiring into reportError", () => {
  it("records nothing until started, then every reported error, scrubbed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const sendEmail = vi.fn(async () => "id" as string | null);
    reportError(new Error("before start"), { route: "/api/a" });
    const c = startErrorAlerts({ sendEmail, recipient: () => "ops@example.com" });
    expect(c.pendingCount()).toBe(0);
    reportError(new Error("failed at /portal/abcdefghijklmnopqrstuvwxyz0123456789"), { route: "/api/b" });
    expect(c.pendingCount()).toBe(1);
    await c.flush();
    const html = (sendEmail.mock.calls[0][0] as { html: string }).html;
    expect(html).toContain("/portal/[token]");
    expect(html).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
  });
});
