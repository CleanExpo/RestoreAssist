// @vitest-environment jsdom
// RA-8899 PR2 (Phill's ruling, 05/12/2026): a saved job's claim type is fixed.
// This page offered a Water / Fire / Mould / Biohazard menu, so a Biohazard job
// could be switched to Water and reach the water writers. It now shows the
// claim type and never sends it.
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("react-hot-toast", () => ({ default: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/components/ScopingEngine", () => ({ default: () => null }));
vi.mock("@/components/EstimationEngine", () => ({ default: () => null }));
import EditReportPage from "../page";

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  const stored = {
    id: "synthetic-report", title: "Synthetic Report", reportNumber: "BIO-0001",
    clientName: "Synthetic Client", propertyAddress: "1 Test Street", hazardType: "Biohazard",
    waterCategory: "Category 1", waterClass: "Class 1", inspectionDate: null, insuranceType: "",
  };
  fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
    if (options?.method === "PUT") return Response.json(stored);
    if (url === "/api/reports/synthetic-report") return Response.json(stored);
    if (url === "/api/clients") return Response.json({ clients: [] });
    if (url.startsWith("/api/scopes?") || url.startsWith("/api/estimates?")) return Response.json({});
    throw new Error(`Unexpected synthetic request: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("report edit page keeps the saved claim type", () => {
  it("shows the claim type with no control to change it", async () => {
    render(<EditReportPage params={Promise.resolve({ id: "synthetic-report" })} />);
    await screen.findByRole("button", { name: "Save Inspection" });
    expect(screen.getByText("Claim type")).toBeInTheDocument();
    expect(screen.getByText("Biohazard")).toBeInTheDocument();
    expect(screen.queryByText("Hazard Type")).not.toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "Water" })).not.toBeInTheDocument();
  });

  it("saves without sending hazardType", async () => {
    render(<EditReportPage params={Promise.resolve({ id: "synthetic-report" })} />);
    fireEvent.click(await screen.findByRole("button", { name: "Save Inspection" }));
    const puts = () => fetchMock.mock.calls.filter(([, o]) => o?.method === "PUT");
    await waitFor(() => expect(puts()).toHaveLength(1));
    const body = JSON.parse(String(puts()[0][1].body)) as Record<string, unknown>;
    expect(body).not.toHaveProperty("hazardType");
    expect(body.clientName).toBe("Synthetic Client");
  });
});
