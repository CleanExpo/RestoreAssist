// @vitest-environment jsdom
/**
 * RA-8968: the integrations page shows its own wording for the codes the OAuth
 * callback sends, and nothing at all for any other value in the address.
 */
import "@testing-library/jest-dom/vitest";
import { render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import toast from "react-hot-toast";

const nav = vi.hoisted(() => ({ query: "", replace: vi.fn() }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: nav.replace }),
  useSearchParams: () => new URLSearchParams(nav.query),
}));
vi.mock("next/image", () => ({
  default: ({ src, alt }: { src: string; alt: string }) => <img src={src} alt={alt} />,
}));
vi.mock("react-hot-toast", () => ({ default: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/components/ConfirmDialog", () => ({
  useConfirmDialog: () => ({ ask: vi.fn(), Mount: () => null }),
}));
vi.mock("@/components/capacitor/BillingGate", () => ({
  default: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@/components/integrations/ImportModal", () => ({ default: () => null }));
vi.mock("@/lib/capacitor", () => ({ isCapacitorIOS: () => false }));
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: null, status: "loading" }),
}));

import IntegrationsPage from "../page";

async function visit(query: string) {
  nav.query = query;
  render(<IntegrationsPage />);
  await waitFor(() => expect(nav.replace).toHaveBeenCalled());
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("integrations page OAuth messages", () => {
  it("shows fixed wording for a known error code", async () => {
    await visit("error=multiple_organisations&provider=xero");
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/exactly one organisation/));
  });

  it.each([
    "error=Call+this+number+now",
    "error=constructor",
    "success=Anything+at+all&provider=xero",
    "success=connected&provider=nobody",
  ])("shows nothing for %s", async (query) => {
    await visit(query);
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("names the provider on success from its own list", async () => {
    await visit("success=connected&provider=xero");
    expect(toast.success).toHaveBeenCalledWith("Xero connected successfully");
  });
});
