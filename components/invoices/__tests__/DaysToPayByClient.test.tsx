// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";

vi.mock("@/hooks/use-organization-gst", () => ({
  useOrganizationGst: () => ({ treatment: { country: "AU" }, ready: true, failed: false }),
}));

import { DaysToPayByClient } from "../DaysToPayByClient";

beforeEach(() => {
  global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      clients: [
        { clientId: "c1", client: "Insurer Co", clientType: "INSURER", paidInvoices: 3, averageDaysToPay: 60, medianDaysToPay: 60, outstandingCents: 110000, overdueCents: 110000, openInvoices: 1, oldestOverdueDays: 47 },
      ],
      clientTypes: [
        { clientType: "INSURER", clients: 1, paidInvoices: 3, averageDaysToPay: 60, medianDaysToPay: 60, outstandingCents: 110000, overdueCents: 110000, openInvoices: 1, oldestOverdueDays: 47 },
      ],
      truncated: false,
    }),
  }) as unknown as typeof fetch;
});

describe("DaysToPayByClient", () => {
  it("shows each client type and the clients owing the most", async () => {
    render(<DaysToPayByClient />);
    await waitFor(() => expect(screen.getByText("Insurer Co")).toBeTruthy());
    expect(screen.getAllByText("Insurer you have an agreement with").length).toBeGreaterThan(0);
    expect(screen.getAllByText("60 days").length).toBeGreaterThan(0);
    expect(screen.getByText("47 days")).toBeTruthy();
    expect(screen.getAllByText(/1,100\.00/).length).toBeGreaterThan(0);
  });
});
