// @vitest-environment jsdom
/**
 * RA-8899 PR2: the reports list offers "Generate AI summary", whose synopsis
 * writer refuses a claim type with no AI writers. A Trauma / Biohazard row gets
 * no such control (mobile card or table row); a Water row keeps it.
 */
import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const useFetch = vi.fn();
vi.mock("@/lib/hooks/useFetch", () => ({ useFetch: (...a: unknown[]) => useFetch(...a) }));
vi.mock("react-hot-toast", () => ({
  default: { error: vi.fn(), success: vi.fn(), loading: vi.fn(() => "t"), dismiss: vi.fn() },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/lib/capacitor", () => ({ isCapacitorIOS: () => false }));
vi.mock("@/components/SessionMetadataCard", () => ({
  EvaluatorScoreBadge: () => null,
  PhaseProgressBar: () => null,
}));
vi.mock("@/components/DeleteConfirmationDialog", () => ({
  DeleteConfirmationDialog: () => null,
}));

import ReportsPage from "../page";

function row(hazardType: string | null) {
  return {
    id: "rep-1",
    reportNumber: "RPT-0001",
    clientName: "Alpha Restorations",
    propertyAddress: "1 Alpha St, Brisbane",
    status: "DRAFT",
    createdAt: "2026-01-01T00:00:00.000Z",
    waterCategory: null,
    aiSynopsis: null,
    hazardType,
  };
}

function showRows(hazardType: string | null) {
  useFetch.mockReturnValue({
    data: { reports: [row(hazardType)] },
    loading: false,
    error: null,
    refetch: vi.fn(),
    refresh: vi.fn(),
  });
}

beforeEach(() => useFetch.mockReset());

describe("reports list AI summary follows the claim profile", () => {
  it("offers Generate AI summary on a Water row (positive control)", async () => {
    showRows("Water");
    render(<ReportsPage />);
    expect(await screen.findAllByRole("button", { name: /Generate AI summary/ })).not.toHaveLength(0);
  });

  it("offers no Generate AI summary on a Biohazard row", async () => {
    showRows("Biohazard");
    render(<ReportsPage />);
    await screen.findAllByText("RPT-0001");
    expect(screen.queryAllByRole("button", { name: /Generate AI summary/ })).toHaveLength(0);
  });

  it("keeps it on a legacy row with no claim type, which resolves to Water", async () => {
    showRows(null);
    render(<ReportsPage />);
    expect(await screen.findAllByRole("button", { name: /Generate AI summary/ })).not.toHaveLength(0);
  });
});
