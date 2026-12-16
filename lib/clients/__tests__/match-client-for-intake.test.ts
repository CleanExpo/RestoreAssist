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
const tail8 = (p: string) => p.replace(/[^0-9]/g, "").slice(-8);

// The hook simulates an edit from another screen just before a conditional fill.
function fakeTx(beforeFill?: (row: Row) => void) {
  return {
    $executeRaw: vi.fn(
      async (strings: TemplateStringsArray, phone: string, id: string, userId: string, email: string, condition: Prisma.Sql) => {
        const sql = strings.join("?");
        if (sql.includes("pg_advisory_xact_lock")) return 0;
        expect(sql).toContain('UPDATE "Client"');
        expect(sql).toContain('AND "isSample" = false');
        expect(sql).toContain('lower("email") = lower(?)');
        const row = rows.find((r) => r.id === id && r.userId === userId);
        if (!row) return 0;
        beforeFill?.(row);
        const readPhone = condition.sql === '"phone" IS NULL' ? null : condition.values[0];
        if (row.isSample || row.email.toLowerCase() !== email.toLowerCase() || row.phone !== readPhone) return 0;
        row.phone = phone;
        return 1;
      },
    ),
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, userId: string, key: string, limit: number) => {
      const candidates = rows.filter((r) => r.userId === userId && !r.isSample);
      if (strings.join("?").includes('lower("email") = lower(?)')) {
        return candidates
          .filter((r) => r.email.toLowerCase() === key.toLowerCase())
          .slice(0, limit)
          .map(({ id, phone }) => ({ id, phone }));
      }
      expect(strings.join("?")).toContain("regexp_replace");
      return candidates
        .filter((r) => r.phone && tail8(r.phone) === key)
        .slice(0, limit)
        .map((r) => ({ id: r.id, name: r.name, email: r.email, phone: r.phone }));
    }),
    client: {
      // Exact email lookup after createMany.
      findFirst: vi.fn(
        async ({ where }: { where: Record<string, string> }) =>
          rows.find((r) => Object.entries(where).every(([k, v]) => (r as Record<string, unknown>)[k] === v)) ?? null,
      ),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => {
        rows = rows.filter((r) => r.id !== where.id);
        return {};
      }),
      // ON CONFLICT DO NOTHING on (userId, email), as Postgres would.
      createMany: vi.fn(async ({ data }: { data: Array<Omit<Row, "id" | "isSample">> }) => {
        let count = 0;
        for (const d of data) {
          if (rows.some((r) => r.userId === d.userId && r.email === d.email)) continue;
          rows.push({ ...d, id: `c${rows.length + 1}`, isSample: false });
          count++;
        }
        return { count };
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
    expect(phoneKey("0412 345 678")).toBe("61412345678");
    expect(phoneKey("+61 412 345 678")).toBe("61412345678");
    expect(phoneKey("(04) 1234-5678")).toBe("61412345678");
    expect(phoneKey("0061 412 345 678")).toBe("61412345678");
  });
  it("keeps the whole number, so other countries never collide on the last digits", () => {
    expect(phoneKey("+44 7412 345 678")).toBe("447412345678");
    expect(phoneKey("021 234 5678", "NZ")).toBe("64212345678");
    expect(phoneKey("021 234 5678", "AU")).not.toBe(phoneKey("021 234 5678", "NZ"));
  });
  it("ignores numbers too short to identify anyone", () => {
    expect(phoneKey("1234")).toBeNull();
    expect(phoneKey("9876 5432")).toBeNull(); // 8 digits: no area code
    expect(phoneKey(null)).toBeNull();
  });
});

describe("matchClientForIntake", () => {
  it("links when email and phone both belong to the same client", async () => {
    const tx = fakeTx();
    const res = await match(tx, { name: "Aroha", email: "AROHA@example.com", phone: "+61 412 345 678" });
    expect(res).toEqual({ status: "linked", clientId: "a", matchedBy: "email_and_phone" });
    expect(tx.$executeRaw).toHaveBeenCalled(); // serialised per owner
    expect(tx.client.createMany).not.toHaveBeenCalled();
  });

  it("links on email and fills in a blank phone, nothing else", async () => {
    const tx = fakeTx();
    const res = await match(tx, { name: "Benjamin", email: "ben@example.com", phone: "0400 111 222" });
    expect(res).toMatchObject({ status: "linked", clientId: "b", matchedBy: "email", phoneFilled: true });
    expect(rows.find((r) => r.id === "b")).toMatchObject({ phone: "0400 111 222", name: "Ben Lee" });
  });

  it("never overwrites a phone on file, even one too short to compare", async () => {
    rows.find((r) => r.id === "b")!.phone = "9876 5432";
    const res = await match(fakeTx(), { name: "Ben", email: "ben@example.com", phone: "0400 111 222" });
    expect(res.status).toBe("none");
    expect(rows.find((r) => r.id === "b")!.phone).toBe("9876 5432");
  });

  it.each(["a_b@example.com", "a%b@example.com"])("treats %s as a literal email address", async (email) => {
    rows[1].email = "axb@example.com";
    const res = await match(fakeTx(), { name: "New customer", email });
    expect(res).toEqual({ status: "created", clientId: "c4" });
    expect(rows[1].email).toBe("axb@example.com");
  });

  it("leaves the phone blank and skips linking when the email changes mid-save", async () => {
    const tx = fakeTx((row) => {
      row.email = "other@example.com";
    });
    const res = await match(tx, { email: "ben@example.com", phone: "0400 111 222" });
    expect(res).toMatchObject({ status: "none", clientId: null });
    expect(rows[1].phone).toBeNull();
    expect(tx.client.findFirst).toHaveBeenCalledOnce();
  });

  it("does not fill or link a client marked as a sample mid-save", async () => {
    const tx = fakeTx((row) => {
      row.isSample = true;
    });
    const res = await match(tx, { email: "ben@example.com", phone: "0400 111 222" });
    expect(res).toMatchObject({ status: "none", clientId: null });
    expect(rows[1].phone).toBeNull();
    expect(tx.client.findFirst).toHaveBeenCalledOnce();
  });

  it("skips linking if the email changes during the retry", async () => {
    const tx = fakeTx((row) => {
      if (row.phone === null) row.phone = " ";
      else row.email = "other@example.com";
    });
    const res = await match(tx, { email: "ben@example.com", phone: "0400 111 222" });
    expect(res).toMatchObject({ status: "none", clientId: null });
    expect(rows[1]).toMatchObject({ email: "other@example.com", phone: " " });
  });

  it("fills an unchanged whitespace-only phone when the email differs only in case", async () => {
    rows[1].phone = "  ";
    const res = await match(fakeTx(), { email: "BEN@example.com", phone: "0400 111 222" });
    expect(res).toMatchObject({ status: "linked", clientId: "b", phoneFilled: true });
    expect(rows[1].phone).toBe("0400 111 222");
  });

  it("does not fill a phone that was saved between the read and the write", async () => {
    const tx = fakeTx((row) => {
      row.phone = "0411 000 000";
    });
    const res = await match(tx, { name: "Ben", email: "ben@example.com", phone: "0400 111 222" });
    // The client now has a different number: not certain, so nothing is linked.
    expect(res.status).toBe("none");
    expect(rows.find((r) => r.id === "b")!.phone).toBe("0411 000 000");
  });

  it("links after a mid-save phone change only when the new phone is the one given", async () => {
    const tx = fakeTx((row) => {
      row.phone = "+61 400 111 222";
    });
    expect(await match(tx, { name: "Ben", email: "ben@example.com", phone: "0400 111 222" })).toEqual({
      status: "linked",
      clientId: "b",
      matchedBy: "email_and_phone",
    });
  });

  it("a given phone that can't be compared never links past a different one on file", async () => {
    const res = await match(fakeTx(), { name: "Aroha", email: "aroha@example.com", phone: "9876 5432" });
    expect(res.status).toBe("none");
  });

  it("links on email when the given phone can't be compared and none is on file, without saving it", async () => {
    const res = await match(fakeTx(), { name: "Ben", email: "ben@example.com", phone: "9876 5432" });
    expect(res).toEqual({ status: "linked", clientId: "b", matchedBy: "email" });
    expect(rows.find((r) => r.id === "b")!.phone).toBeNull();
  });

  it("links nothing when too many numbers share the last digits to be sure", async () => {
    for (let i = 0; i < 51; i++) {
      rows.push({ id: `x${i}`, userId: "u1", name: `X ${i}`, email: `x${i}@example.com`, phone: `+${i + 10} 9 1234 5678`, isSample: false });
    }
    const res = await match(fakeTx(), { name: "New", email: "new@example.com", phone: "0412 345 678" });
    expect(res.status).toBe("none");
    expect(res.status === "none" && res.warning).toMatch(/similar phone numbers/);
  });

  it("a case-variant client saved meanwhile is used, and the new duplicate is dropped", async () => {
    const tx = fakeTx();
    tx.client.createMany.mockImplementationOnce(async ({ data }: { data: Array<Omit<Row, "id" | "isSample">> }) => {
      rows.push({ id: "other", userId: "u1", name: "Mia", email: "MIA@example.com", phone: null, isSample: false });
      rows.push({ ...data[0], id: "mine", isSample: false });
      return { count: 1 };
    });
    const res = await match(tx, { name: "Mia Wong", email: "mia@example.com", phone: "0433 222 111" });
    expect(res).toMatchObject({ status: "linked", clientId: "other" });
    expect(rows.some((r) => r.id === "mine")).toBe(false);
  });

  it("an overseas number sharing the last digits is not the same phone", async () => {
    const res = await match(fakeTx(), { name: "Aroha Ngata", phone: "+44 7412 345 678" });
    expect(res.status).toBe("none");
  });

  it("reads national numbers in the business's country", async () => {
    rows.push({ id: "nz", userId: "u1", name: "Hemi Parata", email: "hemi@example.co.nz", phone: "+64 21 234 5678", isSample: false });
    const res = await matchClientForIntake(fakeTx() as unknown as Prisma.TransactionClient, "u1", {
      name: "Hemi Parata",
      email: null,
      phone: "021 234 5678",
      address: ADDR,
      country: "NZ",
    });
    expect(res).toEqual({ status: "linked", clientId: "nz", matchedBy: "phone" });
  });

  it("never links a sample client that holds the email", async () => {
    rows.push({ id: "s", userId: "u1", name: "Sample", email: "demo@example.com", phone: null, isSample: true });
    const res = await match(fakeTx(), { name: "Demo Person", email: "demo@example.com", phone: "0400 222 333" });
    expect(res.status).toBe("none");
  });

  it("re-checks a client saved elsewhere during intake before linking it", async () => {
    const tx = fakeTx();
    // Another screen saves this email (with a different phone) after the lookup.
    tx.client.createMany.mockImplementationOnce(async () => {
      rows.push({ id: "r", userId: "u1", name: "Rua", email: "rua@example.com", phone: "0411 999 999", isSample: false });
      return { count: 0 };
    });
    const res = await match(tx, { name: "Rua", email: "rua@example.com", phone: "0400 222 333" });
    expect(res.status).toBe("none");

    const tx2 = fakeTx();
    tx2.client.createMany.mockImplementationOnce(async () => {
      rows.push({ id: "q", userId: "u1", name: "Quinn", email: "quinn@example.com", phone: "0400 222 444", isSample: false });
      return { count: 0 };
    });
    expect(await match(tx2, { name: "Quinn", email: "quinn@example.com", phone: "0400 222 444" })).toMatchObject({
      status: "linked",
      clientId: "q",
    });
  });

  it("links on phone alone only when the name matches too", async () => {
    const res = await match(fakeTx(), { name: "  aroha  NGATA ", phone: "0412345678" });
    expect(res).toEqual({ status: "linked", clientId: "a", matchedBy: "phone" });
    expect((await match(fakeTx(), { name: "Aroha", phone: "0412345678" })).status).toBe("none");
    expect((await match(fakeTx(), { phone: "0412345678" })).status).toBe("none");
  });

  it("does not link when the email's client has a different phone on file", async () => {
    const res = await match(fakeTx(), { name: "Aroha", email: "aroha@example.com", phone: "0400 999 888" });
    expect(res.status).toBe("none");
    expect(res.status === "none" && res.warning).toMatch(/different phone/);
  });

  it("does not link when the email matches two clients (case variants)", async () => {
    rows.push({ id: "a2", userId: "u1", name: "Aroha N", email: "Aroha@Example.com", phone: null, isSample: false });
    const res = await match(fakeTx(), { name: "Aroha", email: "aroha@example.com" });
    expect(res.status).toBe("none");
  });

  it("does not link when the phone is on file under a different email", async () => {
    const tx = fakeTx();
    const res = await match(tx, { name: "Tama", email: "tama@example.com", phone: "0412 345 678" });
    expect(res.status).toBe("none");
    expect(tx.client.createMany).not.toHaveBeenCalled();
  });

  it("does not link when email and phone point at two different clients", async () => {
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
    expect(tx.client.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ name: "Mia Wong", email: "mia@example.com", userId: "u1", address: ADDR })],
      skipDuplicates: true,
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
    expect(tx.client.createMany).not.toHaveBeenCalled();
  });
});
