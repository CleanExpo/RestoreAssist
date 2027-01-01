type Json = Record<string, unknown>;
/** As SQL has it: a comparison with nothing is neither true nor false. */
type Answer = boolean | null;

const list = (value: unknown) => [value].flat() as Json[];
const every = (answers: Answer[]): Answer => (answers.includes(false) ? false : answers.includes(null) ? null : true);
const some = (answers: Answer[]): Answer => (answers.includes(true) ? true : answers.includes(null) ? null : false);
const not = (answer: Answer): Answer => (answer === null ? null : !answer);

const order = (value: unknown) => (value instanceof Date ? value.getTime() : (value as number | string));
const same = (a: unknown, b: unknown) => order(a) === order(b);

/** One column against what the query asks of it. */
function compare(key: string, value: unknown, test: unknown): Answer {
  const nothing = value === null || value === undefined;
  if (test === null) return nothing;
  if (typeof test !== "object" || test instanceof Date) return nothing ? null : same(value, test);
  const asked = test as Json;
  const fold = (text: unknown) => (asked.mode === "insensitive" ? String(text).toLowerCase() : String(text));
  return every(
    Object.entries(asked).map(([op, wanted]): Answer => {
      if (wanted === undefined || op === "mode") return true;
      // "not null" is the one thing nothing has an answer to.
      if (op === "not" && wanted === null) return !nothing;
      if (nothing) return null;
      if (op === "equals") return same(value, wanted);
      if (op === "not") return not(compare(key, value, wanted));
      if (op === "in") return (wanted as unknown[]).some((one) => same(value, one));
      if (op === "notIn") return !(wanted as unknown[]).some((one) => same(value, one));
      if (op === "startsWith") return fold(value).startsWith(fold(wanted));
      if (op === "contains") return fold(value).includes(fold(wanted));
      if (op === "gte") return order(value) >= order(wanted);
      if (op === "lte") return order(value) <= order(wanted);
      if (op === "gt") return order(value) > order(wanted);
      if (op === "lt") return order(value) < order(wanted);
      throw new Error(`matches: ${key}.${op} is not supported`);
    }),
  );
}

/** One place inside a JSON column. */
function inside(value: unknown, test: Json): Answer {
  const found = (test.path as string[]).reduce<unknown>(
    (at, name) => (at !== null && typeof at === "object" ? (at as Json)[name] : undefined),
    value,
  );
  if (found === undefined) return null;
  if ("equals" in test) return found === test.equals;
  if ("string_contains" in test) return typeof found === "string" && found.includes(String(test.string_contains));
  throw new Error(`matches: ${Object.keys(test).join()} is not supported inside JSON`);
}

function answer(row: Json, where: Json): Answer {
  return every(
    Object.entries(where).map(([key, test]): Answer => {
      if (test === undefined) return true;
      if (key === "AND") return every(list(test).map((part) => answer(row, part)));
      if (key === "OR") return some(list(test).map((part) => answer(row, part)));
      // NOT with a list leaves out a row that matches any of them.
      if (key === "NOT") return every(list(test).map((part) => not(answer(row, part))));
      const value = row[key];
      if (test !== null && typeof test === "object" && !(test instanceof Date)) {
        const asked = test as Json;
        if ("path" in asked) return inside(value, asked);
        if (Array.isArray(value)) {
          const any = (part: unknown) => value.some((one) => answer(one as Json, part as Json) === true);
          if ("some" in asked) return any(asked.some);
          if ("none" in asked) return !any(asked.none);
        }
        if (value !== null && typeof value === "object" && !(value instanceof Date)) return answer(value as Json, asked);
      }
      return compare(key, value, test);
    }),
  );
}

/** A Prisma where, applied to a row as the database would: only what is true of it matches. */
export const matches = (row: Json, where: Json = {}): boolean => answer(row, where) === true;
