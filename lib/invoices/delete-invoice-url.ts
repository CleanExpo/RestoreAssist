/** Deletes the version on the page, and no newer one. */
export const deleteInvoiceUrl = ({ id, updatedAt }: { id: string; updatedAt?: string }) =>
  `/api/invoices/${id}?${new URLSearchParams({ expectedUpdatedAt: updatedAt ?? "" })}`;
