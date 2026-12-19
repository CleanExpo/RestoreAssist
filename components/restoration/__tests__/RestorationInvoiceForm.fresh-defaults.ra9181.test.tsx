// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * RA-9181 — opening "new invoice" for report A and then report B in one
 * browser session showed A's claim number (and insurer, affected area) on B.
 *
 * Cause: `defaultFormData` is a module-level object. The form's initial state
 * was `{ ...defaultFormData }`, a shallow copy, so `base.client` was the
 * module's own `client` object, and the seed step wrote report A's values into
 * it. Report B, whose seed had no claim number, then fell back to
 * `base.client.claimNum` and read A's value. It lasted until the page reloaded.
 *
 * Each case below opens the real new-invoice page, as the browser does: the
 * page fetches the seed for the report in the URL and renders the form. All
 * opens happen in one test file, so they share the module state of one browser
 * session.
 *
 * Sabotage (checked red on the old code): restore `{ ...defaultFormData }` in
 * RestorationInvoiceForm's initial state; the "second report" and "fresh
 * defaults" cases go red with report A's values on report B.
 */

vi.mock("react-hot-toast", () => ({ default: { error: vi.fn(), success: vi.fn() } }));

let currentReportId: string | null = null;
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () =>
    new URLSearchParams(currentReportId ? { reportId: currentReportId } : {}),
}));

import NewRestorationInvoicePage from "@/app/dashboard/restoration-documents/invoice/new/page";

type Seed = {
  profile?: Record<string, string>;
  report?: Record<string, string>;
};

const SEEDS: Record<string, Seed> = {
  "report-A": {
    profile: { companyName: "Acme Restoration" },
    report: {
      clientName: "Client A",
      propertyAddress: "1 A Street",
      insurerName: "Insurer A",
      claimReferenceNumber: "CLM-A-1111",
      affectedArea: "Kitchen A",
    },
  },
  // Report B has a client but no claim number, insurer or affected area, so
  // those fields can only come from the form's own defaults.
  "report-B": {
    profile: { companyName: "Acme Restoration" },
    report: { clientName: "Client B", propertyAddress: "2 B Street" },
  },
  "report-C": {
    profile: { companyName: "Acme Restoration" },
    report: {
      clientName: "Client C",
      propertyAddress: "3 C Street",
      claimReferenceNumber: "CLM-C-3333",
    },
  },
  none: {},
};

function seedFor(url: string): Seed {
  const id = new URL(url, "http://localhost").searchParams.get("reportId");
  return SEEDS[id ?? "none"] ?? {};
}

/** The text input that sits beside a client-block label such as "Claim #:". */
function inputBesideLabel(label: string): HTMLInputElement {
  const span = Array.from(document.querySelectorAll("span")).find(
    (s) => s.textContent?.trim() === label,
  );
  if (!span) throw new Error(`label ${label} not found`);
  return span.parentElement!.querySelector("input")!;
}

/** Open the new-invoice page for a report and wait for the form to appear. */
async function openNewInvoice(reportId: string | null) {
  currentReportId = reportId;
  render(<NewRestorationInvoicePage />);
  await waitFor(() => expect(screen.getByText("Claim #:")).toBeInTheDocument());
}

describe("RA-9181 new restoration invoice — fresh defaults on every open", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => ({ json: async () => seedFor(url) })),
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    currentReportId = null;
  });

  it("shows each report's own claim number across opens in one session", async () => {
    await openNewInvoice("report-A");
    expect(inputBesideLabel("Claim #:").value).toBe("CLM-A-1111");
    cleanup();

    await openNewInvoice("report-B");
    expect(inputBesideLabel("Claim #:").value).toBe("");
    cleanup();

    await openNewInvoice("report-C");
    expect(inputBesideLabel("Claim #:").value).toBe("CLM-C-3333");
  });

  it("does not carry report A's insurer or affected area onto report B", async () => {
    await openNewInvoice("report-A");
    expect(inputBesideLabel("Insurer:").value).toBe("Insurer A");
    cleanup();

    await openNewInvoice("report-B");
    expect(inputBesideLabel("Name:").value).toBe("Client B");
    expect(inputBesideLabel("Insurer:").value).toBe("");
    // B has no affected area, so the form's own placeholder text shows.
    expect(screen.queryByDisplayValue("Kitchen A")).not.toBeInTheDocument();
  });

  it("a report-less open after a report open is back to blank defaults", async () => {
    await openNewInvoice("report-A");
    expect(inputBesideLabel("Claim #:").value).toBe("CLM-A-1111");
    cleanup();

    await openNewInvoice(null);
    expect(inputBesideLabel("Claim #:").value).toBe("");
    expect(inputBesideLabel("Insurer:").value).toBe("");
    expect(inputBesideLabel("Name:").value).toBe("");
    expect(screen.queryByDisplayValue("Acme Restoration")).not.toBeInTheDocument();
  });
});
