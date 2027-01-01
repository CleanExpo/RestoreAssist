/** A job's invoice in Xero is a new one, on the right contact. */
import { beforeEach, expect, it, vi } from "vitest";
import { deliveryRecords } from "../../__tests__/helpers/delivery-records";

const records = deliveryRecords();
vi.mock("@/lib/prisma", () => ({
  prisma: {
    get idempotencyRecord() { return records; },
    integrationSyncLog: { create: vi.fn(async () => ({})) },
    externalClient: { findMany: async () => [] },
    client: { findUnique: async () => null },
  },
}));
vi.mock("../account-code-resolver", () => ({
  resolveAccountCodes: vi.fn(async () => new Map()), resolveAccountCodeForItemType: vi.fn(),
}));

import { syncNIRJobToXero, type NIRJobPayload } from "../nir-sync";
import { UnconfirmedCreateError } from "../../nir-delivery";

const job = {
  reportId: "r1", country: "AU", currency: "AUD", clientId: "cl-1", clientName: 'The "Inn"', clientEmail: "jo@example.com",
  propertyAddress: "1 Test St", reportNumber: "NIR-1", damageType: "WATER", scopeItems: [], priced: true, stage: "estimate",
  totalExGST: 0, gstAmount: 0, totalIncGST: 0, inspectionDate: new Date("2026-10-01"), reportDate: new Date("2026-10-01"),
} satisfies NIRJobPayload;
const send = () => syncNIRJobToXero("books", job, { accessToken: "token", company: "tenant" });

let contacts: unknown[];
let answer: () => Response;
const asked: Array<{ url: string; method: string; body?: any }> = [];
beforeEach(() => {
  records.rows.length = asked.length = 0;
  contacts = [];
  answer = () => Response.json({ Invoices: [{ InvoiceID: "i1", InvoiceNumber: "NIR-1", Status: "DRAFT", Contact: { ContactID: "made" } }] });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = decodeURIComponent(String(input));
    asked.push({ url, method: init?.method ?? "GET", body: init?.body && JSON.parse(String(init.body)).Invoices[0] });
    return url.includes("/Contacts") ? Response.json({ Contacts: contacts }) : answer();
  });
});

it("is made anew, never written over the one that has its number", async () => {
  await send();
  expect(asked.at(-1)!.method).toBe("PUT");
  answer = () => new Response("Invoice # must be unique.", { status: 400 });
  await expect(send()).rejects.toThrow("already has an invoice numbered NIR-1");
});

it("is put on the contact that is there, whose details stay as they are", async () => {
  contacts = [{ ContactID: "a", EmailAddress: "al@example.com" }, { ContactID: "b", EmailAddress: "jo@example.com" }];
  await send();
  expect(asked[0].url).toContain('Name=="The \\"Inn\\""');
  expect(asked.at(-1)!.body.Contact).toEqual({ ContactID: "b" });
});

it("goes to the contact made for the first one the next time", async () => {
  await send();
  expect(asked.at(-1)!.body.Contact).toMatchObject({ Name: 'The "Inn"', EmailAddress: "jo@example.com" });
  await send();
  expect(asked.at(-1)!.body.Contact).toEqual({ ContactID: "made" });
});

it("isn't called sent, or not sent, when Xero doesn't say which it is", async () => {
  answer = () => Response.json({ Invoices: [] });
  await expect(send()).rejects.toBeInstanceOf(UnconfirmedCreateError);
});
