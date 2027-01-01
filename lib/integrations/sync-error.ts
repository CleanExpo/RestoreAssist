export const INVOICE_SYNC_FAILURE_MESSAGE =
  "Invoice sync failed. Check the integration connection and try again.";
export const INTEGRATION_IMPORT_FAILURE_MESSAGE = "Import failed";

/** What was ticked belongs to a company that is no longer the connected one. */
export const COMPANY_CHANGED =
  "The connection is for another company now, so it was not imported. Load the page again";

/**
 * An invoice that was not sent, with the reason in words for the person. Thrown
 * before anything is changed in the accounting system.
 */
export class SyncRefusedError extends Error {}

/** It was sent and no answer came, so it may be there. Trying again finds it. */
export class SyncUnknownError extends Error {
  constructor(system: string, options?: ErrorOptions) {
    super(
      `${system} gave no clear answer, so this invoice may or may not be there. Sync it again: if it is there, it is found and not made twice.`,
      options,
    );
  }
}

/** It is there, but which one it is could not be saved here. */
export class SyncNotSavedError extends SyncUnknownError {
  constructor(system: string, options?: ErrorOptions) {
    super(system, options);
    this.message = `The invoice is in ${system}, but that could not be saved here. Sync it again: it is found there and not made twice.`;
  }
}

/** Its number is already on an invoice there that this one did not make. */
export const numberTaken = (system: string, number: string) =>
  new SyncRefusedError(
    `${system} already has another invoice numbered ${number}, so nothing was sent or changed. Check that one in ${system}. If it is for this same work, it is there already and doesn't need sending.`,
  );

/** One record this import will not bring in, with the reason to show for it. */
export class ImportRefusedError extends Error {}

export function getSyncErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }
  return "Unknown sync error";
}

/**
 * One error for each selected record that has no synced copy to import, so the
 * count the person sees adds up to what they picked.
 */
export function missingFromSync(
  selectedIds: unknown[],
  found: Array<{ externalId: string }>,
): Array<{ id: string; error: string }> {
  const known = new Set(found.map((record) => record.externalId));
  return [...new Set(selectedIds.map(String))]
    .filter((id) => !known.has(id))
    .map((id) => ({ id, error: "Not found. Sync again, then retry" }));
}
