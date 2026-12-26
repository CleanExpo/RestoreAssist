// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

// RA-9294: the jobs CSV is refused for someone who belonged to another
// business. The page said only "Failed to export inspections".

const h = vi.hoisted(() => ({ toast: { error: vi.fn(), success: vi.fn() } }));

vi.mock("react-hot-toast", () => ({ default: h.toast, toast: h.toast }));
vi.mock("@/lib/hooks/useFetch", () => ({
  useFetch: () => ({ data: { inspections: [] }, loading: false, error: null, refetch: () => {} }),
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: { user: { id: "u-1", role: "ADMIN" } }, status: "authenticated" }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

import InspectionsPage from "@/app/dashboard/inspections/page";

const answer = vi.fn();

beforeEach(() => {
  h.toast.error.mockReset();
  answer.mockReset();
  vi.stubGlobal("fetch", answer);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const clickExport = () => {
  render(<InspectionsPage />);
  fireEvent.click(screen.getByRole("button", { name: /export/i }));
};

describe("jobs page, CSV refused (RA-9294)", () => {
  it("shows the reason the server gave", async () => {
    answer.mockResolvedValue(
      new Response(JSON.stringify({ error: { code: "FORBIDDEN", message: "Ask the owner." } }), { status: 403 }),
    );
    clickExport();
    await waitFor(() => expect(h.toast.error).toHaveBeenCalledWith("Ask the owner."));
  });

  it("still says it failed when the answer has no reason", async () => {
    answer.mockResolvedValue(new Response("<html>", { status: 502 }));
    clickExport();
    await waitFor(() => expect(h.toast.error).toHaveBeenCalledWith("Failed to export inspections"));
  });
});
