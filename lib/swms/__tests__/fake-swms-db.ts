/**
 * RA-8798 test helper: one in-memory job with at most one SwmsDraft row.
 *
 * It honours the parts of a Prisma `where` the owner relies on: `signedAt`
 * (null or a date) and `contentJson`. Those are the compare-and-set checks,
 * so a test built on this fake fails when the owner drops one.
 */

export interface FakeSwmsRow {
  id: string;
  inspectionId: string;
  contentJson: string;
  signedAt: Date | null;
  signedByUserId: string | null;
  updatedAt: Date;
}

type Where = {
  id?: string;
  inspectionId?: string;
  contentJson?: string;
  signedAt?: Date | null;
};

export function fakeSwmsDb(inspectionId = "insp_1") {
  const state = {
    row: null as FakeSwmsRow | null,
    audit: [] as Array<Record<string, unknown>>,
    /** Every statement that changed the SwmsDraft table. */
    writes: 0,
  };

  const sameMoment = (a: Date | null, b: Date | null) =>
    a === null || b === null ? a === b : a.getTime() === b.getTime();

  const matches = (where: Where): boolean => {
    const row = state.row;
    if (!row) return false;
    if (where.id !== undefined && where.id !== row.id) return false;
    if (
      where.inspectionId !== undefined &&
      where.inspectionId !== row.inspectionId
    ) {
      return false;
    }
    if (
      where.contentJson !== undefined &&
      where.contentJson !== row.contentJson
    ) {
      return false;
    }
    if ("signedAt" in where && !sameMoment(where.signedAt ?? null, row.signedAt)) {
      return false;
    }
    return true;
  };

  const swmsDraft = {
    findFirst: async ({
      where,
      select,
    }: {
      where: Where;
      select?: Record<string, boolean>;
    }) => {
      if (!matches(where)) return null;
      const row = state.row as FakeSwmsRow;
      if (!select) return { ...row };
      return Object.fromEntries(
        Object.keys(select)
          .filter((key) => select[key])
          .map((key) => [key, row[key as keyof FakeSwmsRow]]),
      );
    },
    create: async ({
      data,
    }: {
      data: { inspectionId: string; contentJson: string };
    }) => {
      if (state.row) {
        throw Object.assign(new Error("Unique constraint failed"), {
          code: "P2002",
        });
      }
      state.writes += 1;
      state.row = {
        id: "swms_1",
        signedAt: null,
        signedByUserId: null,
        updatedAt: new Date(),
        ...data,
      };
      return { ...state.row };
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: Where;
      data: Partial<FakeSwmsRow>;
    }) => {
      if (!matches(where)) return { count: 0 };
      state.writes += 1;
      state.row = { ...(state.row as FakeSwmsRow), ...data, updatedAt: new Date() };
      return { count: 1 };
    },
  };

  const auditLog = {
    create: async ({ data }: { data: Record<string, unknown> }) => {
      state.audit.push(data);
      return data;
    },
  };

  return { state, inspectionId, swmsDraft, auditLog };
}
