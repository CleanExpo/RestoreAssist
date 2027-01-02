// @vitest-environment jsdom
// RA-8758: every save on this page used to send description: "Initial
// Inspection Report", so the report's stored description was replaced with a
// fixed string. The page has no description field; it must leave the key out
// so the PUT route (absent key -> undefined -> Prisma skips it) keeps the
// stored value.
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: state.push }) }));
vi.mock("react-hot-toast", () => ({ default: { success: state.success, error: state.error } }));
vi.mock("@/components/ScopingEngine", () => ({ default: () => null }));
vi.mock("@/components/EstimationEngine", () => ({ default: () => null }));
import EditReportPage from "../page";

const STORED_DESCRIPTION = "Synthetic technician summary: ceiling cavity wet above kitchen";

let stored: Record<string, unknown>;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.clearAllMocks();
  stored = {
    id: "synthetic-report", title: "Synthetic Report", reportNumber: "RPT-0001",
    clientName: "Synthetic Client", propertyAddress: "1 Test Street", hazardType: "Water",
    waterCategory: "Category 1", waterClass: "Class 1", inspectionDate: null, insuranceType: "",
    description: STORED_DESCRIPTION,
  };
  fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
    if (options?.method === "PUT") {
      // Same rule as the route: a key the body does not carry is left as stored.
      const body = JSON.parse(String(options.body)) as Record<string, unknown>;
      for (const [k, v] of Object.entries(body)) if (v !== undefined) stored[k] = v;
      return Response.json(stored);
    }
    if (url === "/api/reports/synthetic-report") return Response.json(stored);
    if (url === "/api/clients") return Response.json({ clients: [] });
    if (url.startsWith("/api/scopes?") || url.startsWith("/api/estimates?")) return Response.json({});
    throw new Error(`Unexpected synthetic request: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("a report whose client has another name now", () => {
  const button = () => screen.queryByRole("button", { name: "Use New Name" });
  const open = async (report: object) => {
    Object.assign(stored, { clientId: "c", client: { name: "New Name" }, status: "DRAFT", ...report });
    render(<EditReportPage params={Promise.resolve({ id: "synthetic-report" })} />);
    await screen.findByRole("button", { name: "Save Inspection" });
  };

  it("takes the name on its own, and keeps what else was typed", async () => {
    await open({});
    fireEvent.change(screen.getByLabelText("Property Address *"), { target: { value: "2 Test Street" } });
    fireEvent.click(button()!);
    await waitFor(() => expect(button()).toBeNull());
    expect(JSON.parse(String(puts()[0][1].body))).toEqual({
      clientName: "New Name",
      customerShown: { clientId: "c", clientName: "Synthetic Client" },
    });
    expect(screen.getByLabelText("Property Address *")).toHaveValue("2 Test Street");
  });

  it.each([{ status: "COMPLETED" }, { clientId: null }, { clientName: "New Name" }])(
    "does not offer it on %o",
    async (report) => {
      await open(report);
      expect(button()).toBeNull();
    },
  );
});

function puts() { return fetchMock.mock.calls.filter(([, options]) => options?.method === "PUT"); }

describe("RA-8758 report edit keeps the stored description", () => {
  it("sends no description on save, so the stored description survives", async () => {
    render(<EditReportPage params={Promise.resolve({ id: "synthetic-report" })} />);
    const save = await screen.findByRole("button", { name: "Save Inspection" });
    fireEvent.change(screen.getByLabelText("Property Address *"), { target: { value: "2 Test Street" } });
    fireEvent.click(save);
    await waitFor(() => expect(puts()).toHaveLength(1));

    const body = JSON.parse(String(puts()[0][1].body)) as Record<string, unknown>;
    expect(body).not.toHaveProperty("description");
    expect(body.propertyAddress).toBe("2 Test Street");
    expect(stored.description).toBe(STORED_DESCRIPTION);
    await waitFor(() => expect(state.success).toHaveBeenCalledOnce());
  });

  it("keeps the description across repeated saves", async () => {
    render(<EditReportPage params={Promise.resolve({ id: "synthetic-report" })} />);
    const save = await screen.findByRole("button", { name: "Save Inspection" });
    fireEvent.click(save);
    await waitFor(() => expect(state.success).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Save Inspection" }));
    await waitFor(() => expect(puts()).toHaveLength(2));
    for (const [, options] of puts()) {
      expect(JSON.parse(String(options.body))).not.toHaveProperty("description");
    }
    expect(stored.description).toBe(STORED_DESCRIPTION);
  });
});
