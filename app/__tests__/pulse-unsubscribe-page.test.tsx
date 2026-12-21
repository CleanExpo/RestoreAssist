import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const findUnique = vi.hoisted(() => vi.fn());
const update = vi.hoisted(() => vi.fn());
const updateMany = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  prisma: { organization: { findUnique }, client: { update, updateMany } },
}));

import { generatePulseUnsubscribeToken } from "@/lib/pulse/pulse-unsubscribe-token";
import PulseUnsubscribePage, { metadata } from "../pulse/unsubscribe/page";

const render = async (params: { token?: string; done?: string }) =>
  renderToStaticMarkup(
    await PulseUnsubscribePage({ searchParams: Promise.resolve(params) }),
  );

beforeEach(() => {
  vi.clearAllMocks();
  process.env.PORTAL_SECRET = "test-secret";
});

describe("/pulse/unsubscribe", () => {
  it("asks first and writes nothing when opened", async () => {
    const token = generatePulseUnsubscribeToken("client_a");

    const html = await render({ token });

    expect(html).toContain("Stop automatic progress emails from this business?");
    expect(html).toContain('method="post"');
    expect(html).toContain(
      `action="/api/pulse/unsubscribe?token=${encodeURIComponent(token)}"`,
    );
    expect(html).toContain('name="source"');
    expect(update).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("names the business and still offers unsubscribe if lookup fails", async () => {
    const token = generatePulseUnsubscribeToken("client_a", "a@example.com", "org_a");
    findUnique.mockResolvedValueOnce({ name: "Acme", phone: "07 5555 1234" });
    const html = await render({ token });
    expect(html).toContain("Stop automatic progress emails from Acme?");
    expect(html).toContain('href="tel:0755551234"');
    expect(html).toContain("review requests");
    findUnique.mockRejectedValueOnce(new Error("offline"));
    expect(await render({ token })).toContain("from this business?");
  });

  it("offers no button on a forged token", async () => {
    const html = await render({ token: "forged" });

    expect(html).toContain("Link not valid");
    expect(html).not.toContain("<form");
  });

  it("offers no button when the secret is unset, rather than crashing", async () => {
    const token = generatePulseUnsubscribeToken("client_a");
    delete process.env.PORTAL_SECRET;
    delete process.env.CLIENT_PORTAL_JWT_SECRET;

    const html = await render({ token });

    expect(html).toContain("Link not valid");
  });

  it("confirms once done", async () => {
    const html = await render({ done: "1" });
    expect(html).toContain("You are unsubscribed");
    expect(html).toContain("review requests");
    expect(html).toContain("job page link will keep working");
  });

  it("serves noindex", () => {
    expect(metadata.robots).toEqual({ index: false, follow: false });
  });
});
