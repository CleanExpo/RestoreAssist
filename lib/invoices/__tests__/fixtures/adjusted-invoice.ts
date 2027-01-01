/** A taxed line and a GST-free one, 20 dollars off, 50 dollars shipping. */
export const ADJUSTED_INVOICE = {
  lineItems: [
    { description: "Drying", category: "Labour", quantity: 1, unitPrice: 10000, subtotal: 10000, gstRate: 10, gstAmount: 1000, total: 11000 },
    { description: "Medical supplies", category: "Labour", quantity: 1, unitPrice: 10000, subtotal: 10000, gstRate: 0, gstAmount: 0, total: 10000 },
  ],
  discountAmount: 2000,
  discountPercentage: null,
  shippingAmount: 5000,
  subtotalExGST: 23000,
  gstAmount: 1400,
  totalIncGST: 24400,
};
/** The same 20 dollars off, saved as a percentage. */
export const PERCENT_ADJUSTED_INVOICE = {
  ...ADJUSTED_INVOICE,
  discountAmount: 0,
  discountPercentage: 10,
};
