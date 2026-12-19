// @vitest-environment jsdom
/**
 * RA-7711 (A) — Quick Fill fills the FORM only.
 *
 * Observed live 2026-09-23: Quick Fill left the claim type and the water
 * category/class empty, so the job it produced was unclassified. The form also
 * formerly auto-created an inspection (POST /api/inspections, which can also
 * create a shell DRAFT report) 1.5 s after claim type + address + postcode
 * were filled. Quick Fill and subsequent edits must leave creation to an
 * explicit Save Draft, upload or submit action.
 *
 * This control fails when Quick Fill leaves the classification empty, and
 * fails when Quick Fill on its own causes any request that creates an
 * inspection, a report or a client.
 */
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("next-auth/react", () => ({ useSession: () => ({ data: { user: { id: "synthetic-owner" } } }) }));

vi.mock("react-hot-toast", () => ({
  default: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    loading: vi.fn(),
    dismiss: vi.fn(),
  }),
}));

vi.mock("@/lib/capacitor", () => ({
  isCapacitorIOS: () => false,
  getCurrentLocation: vi.fn(),
  fireHaptic: vi.fn(),
  scheduleFollowUpReminder: vi.fn(),
}));

import NIRTechnicianInputForm from "@/components/NIRTechnicianInputForm";

type Call = { url: string; method: string; body?: BodyInit | null };
const calls: Call[] = [];

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const CREATING = /\/api\/(inspections|reports|clients)(\/|\?|$)/;

beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ url, method, body: init?.body });
      if (url.includes("/api/user/quick-fill-credits")) {
        return jsonResponse({ hasUnlimited: true, creditsRemaining: 0 });
      }
      if (url.includes("/api/inspections") && method === "POST") {
        return jsonResponse({ inspection: { id: "insp-created" } }, 201);
      }
      return jsonResponse({});
    }),
  );
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function quickFill(templateName: string) {
  render(<NIRTechnicianInputForm />);
  const button = await screen.findByRole("button", { name: /^Quick Fill$/ });
  await act(async () => {
    fireEvent.click(button);
  });
  const template = await screen.findByRole("button", {
    name: new RegExp(templateName),
  });
  await act(async () => {
    fireEvent.click(template);
  });
}

describe("RA-7711 Quick Fill fills the form only", () => {
  it("sets the claim type and the water category/class from the template", async () => {
    await quickFill("Residential Burst Pipe");

    expect(
      screen.getByRole("radio", { name: "Water Damage" }),
    ).toHaveAttribute("aria-checked", "true");

    const category = document.querySelector<HTMLInputElement>(
      'input[name="waterCategory"][value="1"]',
    );
    const waterClass = document.querySelector<HTMLInputElement>(
      'input[name="waterClass"][value="2"]',
    );
    expect(category, "water category radio not rendered").not.toBeNull();
    expect(waterClass, "water class radio not rendered").not.toBeNull();
    expect(category!.checked).toBe(true);
    expect(waterClass!.checked).toBe(true);
  });

  it("makes no request that creates an inspection, report or client", async () => {
    await quickFill("Residential Burst Pipe");

    // Outlast the former 1.5 s auto-create debounce.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 2000));
    });

    const writes = calls.filter(
      (c) => c.method !== "GET" && CREATING.test(c.url),
    );
    expect(writes).toEqual([]);
  });

  it("creates the job only when the technician saves an edited quick-filled draft", async () => {
    await quickFill("Residential Burst Pipe");

    await act(async () => {
      fireEvent.change(screen.getByPlaceholderText("0000"), {
        target: { value: "2001" },
      });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 2000));
    });

    expect(
      calls.filter((c) => c.method === "POST" && c.url === "/api/inspections"),
    ).toHaveLength(0);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save Draft" }));
    });

    expect(
      calls.filter((c) => c.method === "POST" && c.url === "/api/inspections"),
    ).toHaveLength(1);
  });
});

describe("RA-9195 Water claim start", () => {
  it("shows evidence, scope and estimate guidance before property details", async () => {
    render(<NIRTechnicianInputForm initialData={{ claimType: "WATER" }} />);
    const start = await screen.findByRole("region", { name: "Start the water claim" });
    const property = screen.getByRole("heading", { name: "Property Information" });
    expect(start.compareDocumentPosition(property) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(start).getByRole("textbox", { name: "Incident and first attendance" })).toHaveValue("");
    expect(within(start).getByText("Restoration scope")).toBeVisible();
    expect(within(start).getByText("Office estimate review")).toBeVisible();
    expect(within(start).getByRole("link", { name: "Report evidence" })).toHaveAttribute("href", "#nir-affected-areas");
    expect(document.getElementById("nir-affected-areas")).toContainElement(screen.getByRole("heading", { name: /Affected Areas/ }));
    expect(calls.some(({ url, method }) => method !== "GET" && CREATING.test(url))).toBe(false);
  });

  it("saves only the technician's incident notes on the explicit draft save", async () => {
    const incident = "Occupant reported a leak. Source and concealed extent unconfirmed.";
    render(<NIRTechnicianInputForm initialData={{ claimType: "WATER", propertyAddress: "1 Synthetic Street", propertyPostcode: "4000" }} />);
    const input = await screen.findByRole("textbox", { name: "Incident and first attendance" });
    fireEvent.change(input, { target: { value: incident } });
    expect(calls.filter(({ url, method }) => url === "/api/inspections" && method === "POST")).toHaveLength(0);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save Draft" })));
    const creates = calls.filter(({ url, method }) => url === "/api/inspections" && method === "POST");
    expect(creates).toHaveLength(1);
    expect(JSON.parse(String(creates[0]?.body))).toMatchObject({ claimType: "WATER", lossDescription: incident });
  });

  it("does not show water claim guidance for a different loss", async () => {
    render(<NIRTechnicianInputForm initialData={{ claimType: "MOULD" }} />);
    const mould = await screen.findByRole("radio", { name: /Mould Remediation/ });
    expect(mould).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByRole("region", { name: "Start the water claim" })).not.toBeInTheDocument();
  });
});
