import { Prisma } from "@prisma/client";

/** What the delivery claim needs of `prisma.idempotencyRecord`, kept in memory. */
export function deliveryRecords() {
  type Row = Record<string, any>;
  const rows: Row[] = [];
  const fits = (value: any, wanted: any): boolean =>
    wanted && typeof wanted === "object" && !(wanted instanceof Date)
      ? (wanted.gte === undefined || value >= wanted.gte) &&
        (wanted.startsWith === undefined || String(value).startsWith(wanted.startsWith))
      : String(value) === String(wanted);
  const matches = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([key, value]) =>
      key === "OR" ? value.some((either: Row) => matches(row, either)) : fits(row[key], value));
  let made = 0;
  const table = {
    rows,
    findFirst: async ({ where }: { where: Row }) => {
      const row = rows.find((r) => matches(r, where));
      return row ? { ...row } : null;
    },
    findUnique: async ({ where }: { where: Row }) => {
      const row = rows.find((r) => matches(r, where));
      return row ? { ...row } : null;
    },
    create: async ({ data }: { data: Row }) => {
      if (rows.some((r) => r.cacheKey === data.cacheKey)) {
        throw new Prisma.PrismaClientKnownRequestError("taken", { code: "P2002", clientVersion: "test" });
      }
      const row = { id: `d${++made}`, status: "PENDING", responseBody: null, createdAt: new Date(), updatedAt: new Date(), ...data };
      rows.push(row);
      return row;
    },
    upsert: async ({ where, create, update }: { where: Row; create: Row; update: Row }) => {
      const row = rows.find((r) => matches(r, where));
      return row ? Object.assign(row, update) : table.create({ data: create });
    },
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      const found = rows.filter((r) => matches(r, where));
      for (const row of found) Object.assign(row, data);
      return { count: found.length };
    },
    deleteMany: async ({ where }: { where: Row }) => {
      const found = rows.filter((r) => matches(r, where));
      for (const row of found) rows.splice(rows.indexOf(row), 1);
      return { count: found.length };
    },
  };
  /** `prisma.$transaction`: all of it is saved, or none. */
  const $transaction = async (work: (tx: any) => Promise<unknown>) => {
    const before = rows.map((row) => ({ ...row }));
    try {
      return await work({ idempotencyRecord: table });
    } catch (error) {
      rows.splice(0, rows.length, ...before);
      throw error;
    }
  };
  return Object.assign(table, { $transaction });
}
