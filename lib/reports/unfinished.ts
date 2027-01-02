/** A report that is still being written, so its details can be brought up to date. */
export const isUnfinished = (status: string) => status === "DRAFT" || status === "PENDING";
