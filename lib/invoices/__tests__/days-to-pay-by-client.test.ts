import { describe, expect, it } from "vitest";
import {
  clientLabel,
  daysToPay,
  daysToPayByClient,
  type ClientInvoiceInput,
} from "../days-to-pay-by-client";

const NOW = new Date("2026-12-17T00:00:00Z");
const d = (s: string) => new Date(`${s}T00:00:00Z`);

function inv(p: Partial<ClientInvoiceInput>): ClientInvoiceInput {
  return {
    status: "PAID",
    invoiceDate: d("2026-10-01"),
    sentDate: null,
    dueDate: d("2026-10-31"),
    paidDate: null,
    amountDue: 0,
    clientId: null,
    clientName: null,
    clientCompany: null,
    clientNameSnapshot: null,
    clientType: null,
    ...p,
  };
}

describe("clientLabel and daysToPay", () => {
  it("names the client by company, then person, then the invoice's frozen name", () => {
    expect(clientLabel(inv({ clientCompany: "Acme", clientName: "Jo" }))).toBe("Acme");
    expect(clientLabel(inv({ clientNameSnapshot: "Old" }))).toBe("Old");
    expect(clientLabel(inv({}))).toBe("Unnamed client");
  });
  it("counts from the sent date, else the invoice date; only fully paid counts", () => {
    expect(daysToPay(inv({ sentDate: d("2026-10-05"), paidDate: d("2026-12-04") }))).toBe(60);
    expect(daysToPay(inv({ paidDate: d("2026-10-31") }))).toBe(30);
    expect(daysToPay(inv({ status: "PARTIALLY_PAID", paidDate: d("2026-11-01") }))).toBeNull();
  });
});

describe("daysToPayByClient", () => {
  const { clients, clientTypes } = daysToPayByClient(
    [
      // An insurer the restorer bills under an agreement: 30, 60, 90 days.
      inv({ clientId: "c_ins", clientCompany: "Insurer Co", clientType: "INSURER", paidDate: d("2026-10-31") }),
      inv({ clientId: "c_ins", clientCompany: "Insurer Co", clientType: "INSURER", paidDate: d("2026-11-30") }),
      inv({ clientId: "c_ins", clientCompany: "Insurer Co", clientType: "INSURER", paidDate: d("2026-12-30") }),
      inv({ clientId: "c_ins", clientCompany: "Insurer Co", clientType: "INSURER", status: "SENT", dueDate: d("2026-10-31"), amountDue: 110_000 }),
      // Two homeowners on deposit terms: 0 and 2 days, one owes $550 not yet due.
      inv({ clientId: "c_h1", clientName: "Homeowner 1", clientType: "PRIVATE", paidDate: d("2026-10-01") }),
      inv({ clientId: "c_h2", clientName: "Homeowner 2", clientType: "PRIVATE", paidDate: d("2026-10-03") }),
      inv({ clientId: "c_h2", clientName: "Homeowner 2", clientType: "PRIVATE", status: "VIEWED", dueDate: d("2027-01-10"), amountDue: 55_000 }),
      // A renamed client stays one client.
      inv({ clientId: "c_h1", clientName: "Homeowner One (renamed)", clientType: "PRIVATE", status: "CANCELLED", amountDue: 9_999 }),
      // No type set.
      inv({ clientName: "Walk-in", paidDate: d("2026-10-11") }),
    ],
    NOW,
  );

  it("puts the client owing the most first", () => {
    expect(clients[0]).toMatchObject({
      client: "Insurer Co",
      clientType: "INSURER",
      paidInvoices: 3,
      averageDaysToPay: 60,
      medianDaysToPay: 60,
      outstandingCents: 110_000,
      overdueCents: 110_000,
      oldestOverdueDays: 47,
    });
  });

  it("keeps a renamed client as one row, and cancelled invoices are not owed", () => {
    expect(clients.filter((c) => c.clientId === "c_h1")).toHaveLength(1);
    expect(clients.find((c) => c.clientId === "c_h1")?.outstandingCents).toBe(0);
  });

  it("rolls up by client type", () => {
    const priv = clientTypes.find((t) => t.clientType === "PRIVATE")!;
    expect(priv).toMatchObject({ clients: 2, paidInvoices: 2, averageDaysToPay: 1, outstandingCents: 55_000, overdueCents: 0 });
    expect(clientTypes.find((t) => t.clientType === "UNSET")).toMatchObject({ clients: 1, averageDaysToPay: 10 });
    expect(clientTypes[0].clientType).toBe("INSURER");
  });
});
