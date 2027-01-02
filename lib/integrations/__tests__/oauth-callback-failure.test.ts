import { describe, expect, it } from "vitest";
import { classifyOAuthCallbackFailure } from "@/lib/integrations/oauth-callback-failure";

describe("classifyOAuthCallbackFailure (RA-8968)", () => {
  it("names the multiple-organisation case in words the user can act on", () => {
    const r = classifyOAuthCallbackFailure(
      new Error(
        "Multiple Xero organisations are authorised. Connect Xero with one organisation or retain the existing authorised organisation.",
      ),
    );
    expect(r.kind).toBe("multiple_organisations");
    expect(r.message).toMatch(/one organisation/i);
  });

  it("names a provider rejection without copying any of the error text", () => {
    const r = classifyOAuthCallbackFailure(new Error("Xero token exchange failed (400)"));
    expect(r.kind).toBe("provider_rejected");
    expect(r.message).toMatch(/refused the sign-in/);
    expect(r.message).not.toContain("400");
  });

  it("names a network failure", () => {
    const err = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    expect(classifyOAuthCallbackFailure(err).kind).toBe("network");
  });

  it("names a failure to save the connection", () => {
    const r = classifyOAuthCallbackFailure(new Error("Xero connection binding changed; retry with the current connection"));
    expect(r.kind).toBe("connection_changed");
  });

  it.each([
    ["MYOB company file list had none for this sign-in", "connection_not_ready"],
    ["QuickBooks company was not named in the sign-in", "connection_not_ready"],
    ["The connection changed while this was running. Nothing more was saved. Try again", "connection_changed"],
  ])("names what %j means", (message, kind) => {
    expect(classifyOAuthCallbackFailure(new Error(message)).kind).toBe(kind);
  });

  it("falls back to unknown without leaking the raw message", () => {
    const r = classifyOAuthCallbackFailure(new Error("secret=abc123 exploded"));
    expect(r.kind).toBe("unknown");
    expect(r.message).not.toContain("abc123");
  });

  it("gives every kind a distinct message", () => {
    const msgs = [
      new Error("Multiple Xero organisations are authorised. x"),
      new Error("Xero token exchange failed (401)"),
      Object.assign(new Error("x"), { code: "ENOTFOUND" }),
      new Error("Xero connection binding changed; retry"),
      new Error("anything else"),
    ].map((e) => classifyOAuthCallbackFailure(e).message);
    expect(new Set(msgs).size).toBe(msgs.length);
  });
});
