import { Prisma } from "@prisma/client";

/** What the delivery claim needs of `prisma.idempotencyRecord`, kept in memory. */
export function deliveryRecords() {
  type Row = Record<string, any>;
  const rows: Row[] = [];
  const matches = (row: Row, where: Row) =>
    Object.entries(where).every(([key, value]) => String(row[key]) === String(value));
  let made = 0;
  return {
    rows,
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
}
