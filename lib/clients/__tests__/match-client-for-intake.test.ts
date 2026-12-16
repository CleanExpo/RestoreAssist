import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { matchClientForIntake, phoneKey } from "../match-client-for-intake";

type Row = {
  id: string;
  userId: string;
  name: string;
  email: string;
  phone: string | null;
  isSample: boolean;
};

let rows: Row[];
const digits9 = (p: string) => p.replace(/[^0-9]/g, "").slice(-9);

// A fake transaction over an in-memory Client table. $queryRaw receives the
// tagged-template values [userId, phoneKey], as Prisma passes them.
function fakeTx() {
  return {
    $executeRaw: vi.fn(async () => 0),
    $queryRaw: vi.fn(async (_s: TemplateStringsArray, userId: string, key: string) =>
      rows
        .filter((r) => r.userId === userId && !r.isSample && r.phone && digits9(r.phone) === key)
        .slice(0, 2)
        .map((r) => ({ id: r.id, email: r.email })),
    ),
    client: {
      findFirst: vi.fn(
        async ({ where }: { where: { userId: string; email: { equals: string } } }) =>
          rows.find(
            (r) =>
              r.userId === where.userId &&
              !r.isSample &&
              r.email.toLowerCase() === where.email.equals.toLowerCase(),
          ) ?? null,
      ),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: { phone: string } }) => {
        const row = rows.find((r) => r.id === where.id)!;
        row.phone = data.phone;
        return row;
      }),
      create: vi.fn(async ({ data }: { data: Omit<Row, "id" | "isSample"> }) => {
        const row = { ...data, id: `c${rows.length + 1}`, isSample: false };
        rows.push(row);
        return { id: row.id };
      }),
    },
  };
}

const ADDR = "12 Smith St, Parramatta NSW 2150";
const match = (tx: ReturnType<typeof fakeTx>, input: { name?: string | null; email?: string | null; phone?: string | null }) =>
  matchClientForIntake(tx as unknown as Prisma.TransactionClient, "u1", {
    name: input.name ?? null,
    email: input.email ?? null,
    phone: input.phone ?? null,
    address: ADDR,
  });

beforeEach(() => {
  rows = [
    { id: "a", userId: "u1", name: "Aroha Ngata", email: "aroha@example.com", phone: "0412 345 678", isSample: false },
    { id: "b", userId: "u1", name: "Ben Lee", email: "ben@example.com", phone: null, isSample: false },
    { id: "z", userId: "u2", name: "Other owner", email: "zed@example.com", phone: "0499 000 111", isSample: false },
  ];
});

describe("phoneKey", () => {
  it("treats the usual ways of writing one Australian mobile as the same number", () => {
    expect(phoneKey("0412 345 678")).toBe("412345678");
    expect(phoneKey("+61 412 345 678")).toBe("412345678");
    expect(phoneKey("(04) 1234-5678")).toBe("412345678");
  });
  it("ignores numbers too short to identify anyone", () => {
    expect(phoneKey("1234")).toBeNull();
    expect(phoneKey(null)).toBeNull();
  });
});

describe("matchClientForIntake", () => {
  it("links when email and phone both belong to the same client", async () => {
    const tx = fakeTx();
    const res = await match(tx, { name: "Aroha", email: "AROHA@example.com", phone: "+61 412 345 678" });
    expect(res).toEqual({ status: "linked", clientId: "a", matchedBy: "email_and_phone" });
    expect(tx.$executeRaw).toHaveBeenCalled(); // serialised per owner
    expect(tx.client.create).not.toHaveBeenCalled();
  });

  it("links on email and fills in a blank phone, nothing else", async () => {
    const tx = fakeTx();
    const res = await match(tx, { name: "Benjamin", email: "ben@example.com", phone: "0400 111 222" });
    expect(res).toMatchObject({ status: "linked", clientId: "b", matchedBy: "email" });
    expect(rows.find((r) => r.id === "b")).toMatchObject({ phone: "0400 111 222", name: "Ben Lee" });
  });

  it("links on phone alone when no email is given", async () => {
    const res = await match(fakeTx(), { name: "Aroha", phone: "0412345678" });
    expect(res).toEqual({ status: "linked", clientId: "a", matchedBy: "phone" });
  });

  it("does not link when the phone is on file under a different email", async () => {
    const tx = fakeTx();
    const res = await match(tx, { name: "Tama", email: "tama@example.com", phone: "0412 345 678" });
    expect(res.status).toBe("none");
    expect(tx.client.create).not.toHaveBeenCalled();
  });

  it("does not link when email and phone point at two different clients", async () => {
    rows.find((r) => r.id === "b")!.phone = "0477 000 999";
    const res = await match(fakeTx(), { name: "Ben", email: "ben@example.com", phone: "0412 345 678" });
    expect(res.status).toBe("none");
    expect(res.status === "none" && res.warning).toMatch(/two different clients/);
  });

  it("does not link when several clients share the phone", async () => {
    rows.push({ id: "c", userId: "u1", name: "Aroha's partner", email: "p@example.com", phone: "0412-345-678", isSample: false });
    const res = await match(fakeTx(), { name: "Someone", phone: "0412 345 678" });
    expect(res.status).toBe("none");
  });

  it("creates one client for a new customer with a name and email", async () => {
    const tx = fakeTx();
    const res = await match(tx, { name: "Mia Wong", email: "mia@example.com", phone: "0433 222 111" });
    expect(res).toEqual({ status: "created", clientId: "c4" });
    expect(tx.client.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ name: "Mia Wong", email: "mia@example.com", userId: "u1", address: ADDR }),
      select: { id: true },
    });
    // The same customer logged again links rather than duplicating.
    expect(await match(fakeTx(), { name: "Mia", email: "mia@example.com", phone: "0433222111" })).toMatchObject({
      status: "linked",
      clientId: "c4",
      matchedBy: "email_and_phone",
    });
  });

  it("never matches another owner's client", async () => {
    const tx = fakeTx();
    const res = await match(tx, { name: "Zed", email: "zed@example.com", phone: "0499 000 111" });
    expect(res.status).toBe("created");
  });

  it("saves without a client, and says why, when there is nothing to match on", async () => {
    const tx = fakeTx();
    expect(await match(tx, { name: "No contact" })).toMatchObject({ status: "none", clientId: null });
    expect(await match(tx, { email: "new@example.com" })).toMatchObject({
      status: "none",
      warning: expect.stringMatching(/name/),
    });
    expect(tx.client.create).not.toHaveBeenCalled();
  });
});
