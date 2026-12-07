/**
 * RA-8962: an invitation token is a bearer credential that lives in the URL
 * path. apiError() writes the request path to the refusal log and to
 * reportError, so it must never write a token. One owner (routeFromRequest)
 * redacts, so every route that uses apiError is covered, present and future.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const reportError = vi.fn();
vi.mock("@/lib/observability", () => ({
  reportError: (...a: unknown[]) => reportError(...a),
}));

import { apiError } from "@/lib/api-errors";

const INVITE_TOKEN = "0123456789abcdef".repeat(3); // 48 hex characters
const PORTAL_TOKEN = "c" + "k3j4h5g6f7d8s9a0q1w2e3r4"; // cuid shape
const OPAQUE_TOKEN = "Zk3-J4h5_G6f7D8s9A0q1W2e3R4t5Y6u7";

function req(path: string) {
  return new NextRequest(`http://localhost${path}`, { method: "POST" });
}

afterEach(() => {
  vi.restoreAllMocks();
  reportError.mockReset();
});

describe("apiError never writes a bearer token from the URL path", () => {
  it.each([
    ["invite token", `/api/invites/${INVITE_TOKEN}/check-password`, INVITE_TOKEN],
    ["portal token", `/api/portal/${PORTAL_TOKEN}`, PORTAL_TOKEN],
    ["opaque token", `/api/share/${OPAQUE_TOKEN}`, OPAQUE_TOKEN],
  ])("redacts a %s from the refusal log (4xx)", (_n, path, token) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    apiError(req(path), { code: "VALIDATION", message: "no", status: 400 });
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain(token);
    expect(logged).toContain("[api-refusal]");
  });

  it.each([
    ["one escaped character", `/api/invites/%61${INVITE_TOKEN.slice(1)}/check-password`],
    ["fully escaped", `/api/invites/${[...INVITE_TOKEN].map((c) => "%" + c.charCodeAt(0).toString(16)).join("")}`],
    ["upper-case hex", `/api/invites/${INVITE_TOKEN.toUpperCase()}`],
    ["unknown long shape", `/api/share/tok_9f8e7d6c5b4a3c2b1a0f9e8d7`],
  ])("keeps only plain route words, so an encoded or odd segment is hidden (%s)", (_n, path) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    apiError(req(path), { code: "VALIDATION", message: "no", status: 400 });
    const logged = decodeURIComponent(JSON.stringify(warn.mock.calls));
    expect(logged).not.toContain(INVITE_TOKEN);
    expect(logged).not.toContain(INVITE_TOKEN.toUpperCase());
    expect(logged).not.toContain("9f8e7d6c5b4a3c2b1a0f9e8d7");
    expect(logged).toContain(":param");
  });

  it("redacts the token from the error report (5xx)", () => {
    apiError(req(`/api/invites/${INVITE_TOKEN}`), {
      code: "INTERNAL",
      message: "boom",
      status: 500,
    });
    expect(JSON.stringify(reportError.mock.calls)).not.toContain(INVITE_TOKEN);
  });

  it("keeps the readable part of the route so logs still group by endpoint", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    apiError(req(`/api/invites/${INVITE_TOKEN}/check-password`), {
      code: "VALIDATION",
      message: "no",
      status: 400,
    });
    expect(JSON.stringify(warn.mock.calls)).toContain(
      "/api/invites/:param/check-password",
    );
  });

  it("leaves ordinary routes untouched", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    apiError(req("/api/technician-seat-enforcement/list"), {
      code: "VALIDATION",
      message: "no",
      status: 400,
    });
    expect(JSON.stringify(warn.mock.calls)).toContain(
      "/api/technician-seat-enforcement/list",
    );
  });
});
