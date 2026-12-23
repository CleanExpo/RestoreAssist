/**
 * Stand-in for `@/lib/auth/own-records` in route tests whose database double
 * has no User row to read: the caller never left a business, so everything they
 * created is theirs. The rule itself is tested in own-records.test.ts.
 *
 *   vi.mock("@/lib/auth/own-records", () =>
 *     import("@/lib/auth/__tests__/helpers/own-records-current-member"));
 */
export const ownRecords = async (userId: string) => ({ userId });

export const ownsRecord = async (
  userId: string,
  record: { userId: string },
) => record.userId === userId;

export const isOwnRecord = (
  own: { userId: string },
  record: { userId: string },
) => record.userId === own.userId;
