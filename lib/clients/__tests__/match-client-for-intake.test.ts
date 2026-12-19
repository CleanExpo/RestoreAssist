import { beforeEach, describe, expect, it, vi } from "vitest";
import type { JobClientType, Prisma } from "@prisma/client";
import { clientsHoldingEmail, matchClientForIntake } from "../match-client-for-intake";

type Row = {
  id: string;
  userId: string;
  name: string;
  email: string;
  phone: string | null;
  isSample: boolean;
  createdAt?: Date;
};

let rows: Row[];

// Simulate a Clients-screen edit committed just before the locking read.
function fakeTx(beforeLock?: (row: Row) => void) {
  return {
    $executeRaw: vi.fn(async (strings: TemplateStringsArray) => {
      expect(strings.join("?")).toContain("pg_advisory_xact_lock");
      return 0;
    }),
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, first: string, second: string | string[], third: number | string[]) => {
      const sql = strings.join("?");
      expect(sql).toContain('"isSample" = false');
      expect(sql).toContain(`AND lower(btrim("email", ' \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff')) = ANY(?)`);
      const matches = (row: Row, spellings: unknown) =>
        (spellings as string[]).includes(row.email.trim().toLowerCase());
      if (sql.includes("FOR UPDATE")) {
        expect(sql).toContain('WHERE "id" = ? AND "userId" = ?');
        const row = rows.find((r) => r.id === first);
        if (!row) return [];
        beforeLock?.(row);
        return row.userId === second && !row.isSample && matches(row, third)
          ? [{ id: row.id, email: row.email }]
          : [];
      }
      expect(sql).toContain('WHERE "userId" = ?');
      return rows
        .filter((r) => r.userId === first && !r.isSample && matches(r, second))
        .map(({ id, createdAt }) => ({ id, createdAt: createdAt ?? new Date() }));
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
const match = (tx: ReturnType<typeof fakeTx>, input: { name?: string | null; email?: string | null; phone?: string | null; clientType?: JobClientType }) =>
  matchClientForIntake(tx as unknown as Prisma.TransactionClient, "u1", {
    clientType: input.clientType ?? "CLIENT",
    name: input.name ?? null,
    email: input.email ?? null,
    phone: input.phone ?? null,
    address: ADDR,
  }, { workspaceId: null });

beforeEach(() => {
  rows = [
    { id: "a", userId: "u1", name: "Aroha Ngata", email: "aroha@example.com", phone: "0412 345 678", isSample: false },
    { id: "b", userId: "u1", name: "Ben Lee", email: "ben@example.com", phone: null, isSample: false },
    { id: "z", userId: "u2", name: "Other owner", email: "zed@example.com", phone: "0499 000 111", isSample: false },
  ];
});

describe("matchClientForIntake", () => {
  it("links on case-insensitive email without needing a name", async () => {
    const tx = fakeTx();
    expect(await match(tx, { email: "AROHA@example.com" })).toEqual({
      status: "linked",
      clientId: "a",
      matchedBy: "email",
    });
    expect(tx.$executeRaw).toHaveBeenCalled();
    expect(tx.client.createMany).not.toHaveBeenCalled();
  });

  it("links an address stored with spaces around it", async () => {
    rows[0].email = " aroha@example.com\u00a0";
    expect(await match(fakeTx(), { email: "aroha@example.com" })).toMatchObject({ status: "linked", clientId: "a" });
  });

  it("does not link a list of addresses to a client that holds the same list", async () => {
    rows[0].email = "aroha@example.com,pat@example.com";
    expect(await match(fakeTx(), { email: rows[0].email })).toMatchObject({ status: "none", clientId: null });
  });

  it("links an address with an apostrophe stored as typed", async () => {
    rows[0].email = "o'brien@example.com";
    expect(await match(fakeTx(), { email: "o'brien@example.com" })).toMatchObject({ status: "linked", clientId: "a" });
  });

  it.each([
    ["o'brien@example.com", "o&#x27;brien@example.com"],
    ["o'brien@example.com", "O&#039;Brien@example.com"],
    ["o'brien@example.com", "o&#39;brien@example.com"],
  ])("neither links nor duplicates %s when it is stored as %s", async (email, stored) => {
    rows[0].email = stored;
    const tx = fakeTx();
    expect(await match(tx, { name: "Pat", email })).toMatchObject({
      status: "none",
      warning: expect.stringContaining("stored incorrectly"),
    });
    expect(tx.client.createMany).not.toHaveBeenCalled();
  });

  it.each(["BUILDER", "LOSS_ADJUSTER", "INSURANCE_COMPANY", "OTHER"] as const)(
    "never makes the insured the invoice client on a %s job",
    async (clientType) => {
      const tx = fakeTx();
      expect(await match(tx, { clientType, name: "Aroha", email: "aroha@example.com" })).toMatchObject({
        status: "none",
        clientId: null,
        warning: expect.stringContaining("may not be who you invoice"),
      });
      expect(tx.client.createMany).not.toHaveBeenCalled();
    },
  );

  it("counts a case-variant encoded address and a plain address as two matches", async () => {
    rows[0].email = "o'brien@example.com";
    rows[1].email = "O&#x27;Brien@Example.com";
    expect(await match(fakeTx(), { email: rows[0].email })).toMatchObject({
      status: "none",
      warning: expect.stringContaining("More than one client has this email."),
    });
  });

  it.each(["a_b@example.com"])("treats %s as a literal email address", async (email) => {
    rows[1].email = "axb@example.com";
    const res = await match(fakeTx(), { name: "New customer", email });
    expect(res).toEqual({ status: "created", clientId: "c4" });
    expect(rows[1].email).toBe("axb@example.com");
  });

  it("leaves the job unlinked when two clients share the email", async () => {
    rows[1].email = "Aroha@Example.com";
    const tx = fakeTx();
    expect(await match(tx, { name: "Aroha", email: "aroha@example.com" })).toMatchObject({
      status: "none",
      clientId: null,
      warning: expect.stringContaining("More than one client has this email."),
    });
    expect(tx.client.createMany).not.toHaveBeenCalled();
  });

  const changed = {
    status: "none",
    clientId: null,
    warning: expect.stringContaining("The client record changed while saving. Job saved without a client."),
  };

  it.each([
    ["email", { email: "other@example.com" }],
    ["sample flag", { isSample: true }],
  ] as const)("rejects an email match if the %s changes before the lock", async (_, edit) => {
    const tx = fakeTx((row) => Object.assign(row, edit));
    expect(await match(tx, { email: "aroha@example.com" })).toMatchObject(changed);
  });

  it("leaves the job unlinked when a second match is saved while waiting for the lock", async () => {
    const tx = fakeTx((row) => {
      rows.push({ ...row, id: "late", email: "Aroha@Example.com" });
    });
    expect(await match(tx, { email: "aroha@example.com" })).toMatchObject({
      status: "none",
      clientId: null,
      warning: expect.stringContaining("More than one client has this email."),
    });
  });

  it("ignores a different phone even if it belongs to another client and leaves both records unchanged", async () => {
    rows[1].phone = "0400 111 222";
    const res = await match(fakeTx(), { email: "ben@example.com", phone: rows[0].phone });
    expect(res).toEqual({ status: "linked", clientId: "b", matchedBy: "email" });
    expect(rows[1].phone).toBe("0400 111 222");
    expect(rows[0].phone).toBe("0412 345 678");
  });

  it("requires an email even when the name and phone match", async () => {
    const tx = fakeTx();
    expect(await match(tx, { name: rows[0].name, phone: rows[0].phone })).toEqual({
      status: "none",
      clientId: null,
      warning:
        "Job saved without a client: an email is needed to match or create one. Add the customer in Clients; " +
        "RestoreAssist support can link this job once the client record is right.",
    });
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(tx.client.createMany).not.toHaveBeenCalled();
  });

  it("does not create a client from an address the shared check refuses", async () => {
    const tx = fakeTx();
    expect(await match(tx, { name: "Jane", email: "jane..smith@example.com" })).toMatchObject({
      status: "none",
      warning: expect.stringContaining("check the email address"),
    });
    expect(tx.client.createMany).not.toHaveBeenCalled();
  });

  it("requires a name to create a client for an unmatched email", async () => {
    const tx = fakeTx();
    expect(await match(tx, { email: "new@example.com" })).toMatchObject({
      status: "none",
      warning: expect.stringContaining("a name is needed"),
    });
    expect(tx.client.createMany).not.toHaveBeenCalled();
  });

  it("creates a client with the supplied phone stored verbatim", async () => {
    const tx = fakeTx();
    const phone = "(04) 1234-5678 ext. 9";
    const res = await match(tx, { name: "Mia Wong", email: "mia@example.com", phone });
    expect(res).toEqual({ status: "created", clientId: "c4" });
    expect(tx.client.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ name: "Mia Wong", email: "mia@example.com", phone, userId: "u1", address: ADDR })],
      skipDuplicates: true,
    });
  });

  it("a case-variant client saved meanwhile is used, and the new duplicate is dropped", async () => {
    const beforeLock = vi.fn();
    const tx = fakeTx(beforeLock);
    tx.client.createMany.mockImplementationOnce(async ({ data }) => {
      rows.push({ id: "other", userId: "u1", name: "Mia", email: "MIA@example.com", phone: null, isSample: false });
      rows.push({ ...data[0], id: "mine", isSample: false });
      return { count: 1 };
    });
    const res = await match(tx, { name: "Mia Wong", email: "mia@example.com", phone: "0433 222 111" });
    expect(res).toEqual({ status: "linked", clientId: "other", matchedBy: "email" });
    expect(beforeLock).toHaveBeenCalledWith(expect.objectContaining({ id: "other" }));
    expect(rows.some((r) => r.id === "mine")).toBe(false);
  });

  it.each([0, 1])("rechecks encoded addresses after createMany returns count %i", async (count) => {
    const tx = fakeTx();
    tx.client.createMany.mockImplementationOnce(async ({ data }) => {
      rows.push({ ...data[0], id: "other", email: "O&#x27;Brien@example.com", isSample: false });
      rows.push({ ...data[0], id: count ? "mine" : "existing", isSample: false });
      return { count };
    });
    const result = await match(tx, { name: "Pat", email: "o'brien@example.com" });
    if (count) {
      expect(result).toMatchObject({ status: "none", warning: expect.stringContaining("stored incorrectly") });
      expect(tx.client.delete).toHaveBeenCalledWith({ where: { id: "mine" } });
    } else {
      expect(result).toMatchObject({ status: "none", warning: expect.stringContaining("More than one client") });
      expect(tx.client.delete).not.toHaveBeenCalled();
    }
  });

  it("never links a sample client that holds the email", async () => {
    rows.push({ id: "s", userId: "u1", name: "Sample", email: "demo@example.com", phone: null, isSample: true });
    const tx = fakeTx();
    const res = await match(tx, { name: "Demo Person", email: "demo@example.com" });
    expect(tx.client.createMany).toHaveBeenCalled();
    expect(res.status).toBe("none");
  });

  it("locks an existing client after an insert conflict and rejects a changed email", async () => {
    const tx = fakeTx((row) => {
      row.email = "other@example.com";
    });
    tx.client.createMany.mockImplementationOnce(async ({ data }) => {
      rows.push({ ...data[0], id: "other", isSample: false });
      return { count: 0 };
    });
    expect(await match(tx, { name: "Mia", email: "mia@example.com" })).toMatchObject(changed);
  });

  it("never matches another owner's client", async () => {
    const tx = fakeTx();
    const res = await match(tx, { name: "Zed", email: "zed@example.com", phone: "0499 000 111" });
    expect(res.status).toBe("created");
  });
});

describe("a client made for a business the person has left", () => {
  const scope = {
    workspaceId: null,
    leftWindow: { from: new Date("2026-01-01"), until: new Date("2026-06-01") },
  };
  const client = (id: string, email: string, createdAt: string): Row => ({
    id, userId: "u1", name: "Jo", email, phone: null, isSample: false, createdAt: new Date(createdAt),
  });
  const intake = () =>
    matchClientForIntake(
      fakeTx() as unknown as Prisma.TransactionClient,
      "u1",
      { clientType: "CLIENT", name: "Jo", email: "jo@example.test", phone: null, address: ADDR },
      scope,
    );

  it("is never linked to a new job", async () => {
    rows = [client("old", "jo@example.test", "2026-03-01")];
    expect(await intake()).toMatchObject({ status: "none", clientId: null });
    expect(rows).toHaveLength(1);
  });

  it("is not copied into a second client when only the capitals differ", async () => {
    rows = [client("old", "Jo@Example.test", "2026-03-01")];
    expect(await intake()).toMatchObject({ status: "none", clientId: null });
    expect(rows).toHaveLength(1);
  });

  it("does not hide the person's own client with the same email", async () => {
    rows = [client("old", "Jo@example.test", "2026-03-01"), client("own", "jo@example.test", "2026-07-01")];
    expect(await intake()).toEqual({ status: "linked", clientId: "own", matchedBy: "email" });
  });
});

describe("clientsHoldingEmail", () => {
  it.each(["o'brien@example.test", "o&#x27;brien@example.test", "o&amp;#x27;brien@example.test"])(
    "looks for the plain and the encoded spellings when given %s",
    async (email) => {
      const $queryRaw = vi.fn().mockResolvedValue([]);
      await clientsHoldingEmail({ $queryRaw } as never, "u1", email);
      expect($queryRaw.mock.calls[0][2]).toEqual(
        expect.arrayContaining([
          "o'brien@example.test",
          "o&#x27;brien@example.test",
          "o&#39;brien@example.test",
          "o&amp;#x27;brien@example.test",
          "o&amp;amp;#x27;brien@example.test",
        ]),
      );
    },
  );
});
