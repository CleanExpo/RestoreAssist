/** A Prisma where, applied to a row as the database would. */
export function matches(row: Record<string, unknown>, where: Record<string, unknown> = {}): boolean {
  const all = (value: unknown) => [value].flat() as Array<Record<string, unknown>>;
  return Object.entries(where).every(([key, test]) => {
    if (test === undefined) return true;
    if (key === "AND") return all(test).every((w) => matches(row, w));
    if (key === "OR") return all(test).some((w) => matches(row, w));
    // NOT with a list leaves out a row that matches any of them.
    if (key === "NOT") return !all(test).some((w) => matches(row, w));
    const value = row[key];
    if (test === null || typeof test !== "object" || test instanceof Date) {
      return test instanceof Date ? value instanceof Date && +value === +test : value === test;
    }
    // One place inside a JSON column. A row with nothing there doesn't match.
    if ("path" in test && "equals" in test) {
      const found = (test.path as string[]).reduce<unknown>(
        (at, name) => (at !== null && typeof at === "object" ? (at as Record<string, unknown>)[name] : undefined),
        value,
      );
      return found !== undefined && found === test.equals;
    }
    if (Array.isArray(value) && "some" in test) {
      return value.some((v) => matches(v, test.some as Record<string, unknown>));
    }
    if (value !== null && typeof value === "object" && !(value instanceof Date)) {
      return matches(value as Record<string, unknown>, test as Record<string, unknown>);
    }
    return Object.entries(test).every(([op, wanted]) => {
      if (op === "in") return (wanted as unknown[]).includes(value);
      if (op === "notIn") return !(wanted as unknown[]).includes(value);
      if (op === "not") return value !== wanted;
      if (op === "mode") return true;
      if (value === null || value === undefined) return false;
      if (op === "startsWith") return String(value).toLowerCase().startsWith(String(wanted).toLowerCase());
      if (op === "gte") return (value as Date) >= (wanted as Date);
      if (op === "lte") return (value as Date) <= (wanted as Date);
      if (op === "gt") return (value as Date) > (wanted as Date);
      if (op === "lt") return (value as Date) < (wanted as Date);
      throw new Error(`matches: ${key}.${op} is not supported`);
    });
  });
}
