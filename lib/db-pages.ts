/** Rows read at a time by `eachPage`. */
export const PAGE_ROWS = 1_000;

/**
 * Every row of a query, a page at a time, so a total is never the total of the
 * first page. `read` gets the position to start from and must order by id:
 *
 *   for await (const rows of eachPage((page) =>
 *     prisma.thing.findMany({ where, select: { id: true }, ...page }))) { … }
 */
export async function* eachPage<Row extends { id: string }>(
  read: (page: {
    orderBy: { id: "asc" };
    take: number;
    cursor?: { id: string };
    skip?: number;
  }) => Promise<Row[]>,
): AsyncGenerator<Row[]> {
  let last: string | undefined;
  for (;;) {
    const rows = await read({
      orderBy: { id: "asc" },
      take: PAGE_ROWS,
      ...(last === undefined ? {} : { cursor: { id: last }, skip: 1 }),
    });
    if (rows.length > 0) yield rows;
    if (rows.length < PAGE_ROWS) return;
    last = rows[rows.length - 1].id;
  }
}
