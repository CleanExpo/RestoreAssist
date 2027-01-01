/**
 * Professional Invoice PDF Generator
 *
 * Generates premium PDF invoices with company branding, line items,
 * GST breakdown, and payment information.
 */

import {
  PDFDocument,
  rgb,
  StandardFonts,
  PDFFont,
  PDFPage,
  PDFImage,
} from "pdf-lib";
import { loadAndEmbedLogo } from "@/lib/documents/kit/logo";
import { shownDiscountCents } from "@/lib/invoices/calc";
import { USUAL_FOOTER } from "@/lib/invoices/usual-footer";
import { isOverdueByDate } from "@/lib/invoice-status";
import { writtenDay } from "@/lib/invoices/written-day";

interface BusinessInfo {
  businessName?: string | null;
  businessAddress?: string | null;
  businessLogo?: string | null;
  businessABN?: string | null;
  businessPhone?: string | null;
  businessEmail?: string | null;
}

interface InvoiceLineItem {
  description: string;
  category?: string | null;
  quantity: number;
  unitPrice: number;
  subtotal: number;
  gstRate: number;
  gstAmount: number;
  total: number;
}

interface InvoicePayment {
  paymentDate: Date;
  amount: number;
  paymentMethod: string;
  reference?: string | null;
}

interface InvoiceData {
  /** Today where the business is, such as 2027-01-31, to say what is overdue. */
  today?: string;
  invoice: {
    id: string;
    invoiceNumber: string;
    status: string;
    invoiceDate: Date;
    dueDate: Date;
    paidDate?: Date | null;

    // Customer details
    customerName: string;
    customerEmail: string;
    customerPhone?: string | null;
    customerAddress?: string | null;
    customerABN?: string | null;

    // Financial
    subtotalExGST: number;
    gstAmount: number;
    totalIncGST: number;
    amountPaid: number;
    amountDue: number;
    /** Credit taken off the balance. It is not a payment. */
    creditedCents?: number;

    // Optional
    // `notes` is internal (Prisma: `// Internal notes`, dashboard:
    // "Internal notes (not visible to customer)") and MUST NOT appear
    // on customer-facing invoices. The customer-facing PDF generator
    // therefore does not accept a `notes` field on the input contract;
    // callers (e.g. the public PDF route, the authed PDF route) must
    // not pass it. Only `terms` and `footer` are customer-facing.
    terms?: string | null;
    footer?: string | null;

    // Discounts
    discountAmount?: number | null;
    discountPercentage?: number | null;
    shippingAmount?: number | null;
  };
  lineItems: InvoiceLineItem[];
  payments?: InvoicePayment[];
  businessInfo?: BusinessInfo;
}

/**
 * Generate professional invoice PDF
 */
export async function generateInvoicePDF(
  input: InvoiceData,
): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();

  // A percentage discount is saved without its amount. Work it out once here,
  // so the page prints it and leaves room for its row.
  const data: InvoiceData = {
    ...input,
    // Made printable before anything is measured: measuring what these fonts
    // lack is an error, and would lose the whole document.
    businessInfo: input.businessInfo && {
      ...input.businessInfo,
      businessName: printable(input.businessInfo.businessName),
      businessABN: printable(input.businessInfo.businessABN),
      businessEmail: printable(input.businessInfo.businessEmail),
      businessPhone: printable(input.businessInfo.businessPhone),
    },
    invoice: {
      ...input.invoice,
      invoiceNumber: sanitizeTextForPDF(input.invoice.invoiceNumber),
      discountAmount: shownDiscountCents({
        ...input.invoice,
        lineItems: input.lineItems,
      }),
    },
  };

  // Load fonts
  const helvetica = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const helveticaBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  // Brand colors
  const primaryBlue = rgb(0.05, 0.65, 0.91); // #0EA5E9 - Cyan 500
  const darkBlue = rgb(0.0, 0.2, 0.4); // #003366
  const lightBlue = rgb(0.93, 0.97, 1.0); // #EFF6FF - Blue 50
  const green = rgb(0.13, 0.77, 0.47); // #22C55E - Green 500
  const red = rgb(0.94, 0.27, 0.27); // #EF4444 - Red 500
  const amber = rgb(0.98, 0.73, 0.15); // #F59E0B - Amber 500
  const black = rgb(0, 0, 0);
  const white = rgb(1, 1, 1);
  const lightGray = rgb(0.96, 0.96, 0.97); // #F5F5F7
  const darkGray = rgb(0.4, 0.4, 0.46); // #66666B
  const dividerGray = rgb(0.83, 0.83, 0.86); // #D4D4D8

  const colors = {
    primaryBlue,
    darkBlue,
    lightBlue,
    green,
    red,
    amber,
    black,
    white,
    lightGray,
    darkGray,
    dividerGray,
  };

  // Load business logo if available
  // RA-9025: businessLogo is tenant-controlled. The one logo loader applies
  // the SSRF guard, a deadline and a size cap; on failure the invoice is
  // drawn without the logo.
  const logoImage: PDFImage | null = await loadAndEmbedLogo(
    pdfDoc,
    data.businessInfo?.businessLogo,
  );

  // Create invoice page
  const page = pdfDoc.addPage([595.28, 841.89]); // A4
  await renderInvoicePage(page, {
    pdfDoc,
    helvetica,
    helveticaBold,
    colors,
    data,
    logoImage,
  });

  // Footer on every page, numbered once all pages exist (RA-7896: the line
  // table can now run over several pages).
  const pages = pdfDoc.getPages();
  for (let i = 0; i < pages.length; i++) {
    await renderFooter(pages[i], {
      helvetica,
      helveticaBold,
      colors,
      businessInfo: data.businessInfo,
      invoice: data.invoice,
      width: pages[i].getSize().width,
      margin: 50,
      pageNumber: i + 1,
      pageCount: pages.length,
    });
  }

  const pdfBytes = await pdfDoc.save();
  return pdfBytes;
}

/**
 * Render the main invoice page
 */
async function renderInvoicePage(
  page: PDFPage,
  options: {
    pdfDoc: PDFDocument;
    helvetica: PDFFont;
    helveticaBold: PDFFont;
    colors: any;
    data: InvoiceData;
    logoImage: PDFImage | null;
  },
) {
  const { helvetica, helveticaBold, colors, data, logoImage } = options;
  const { width, height } = page.getSize();
  const margin = 50;
  let yPosition = height - 50;

  // Header Section
  yPosition = await renderHeader(page, {
    helvetica,
    helveticaBold,
    colors,
    logoImage,
    businessInfo: data.businessInfo,
    yPosition,
    width,
    margin,
  });

  yPosition -= 40;

  // RA-1559 — ATO GSTR 2013/1 §22 requires the words "Tax Invoice"
  // on any invoice issuing GST for a taxable supply > $82.50. We always
  // issue GST-inclusive invoices, so the wording is unconditional.
  page.drawText("TAX INVOICE", {
    x: margin,
    y: yPosition,
    size: 28,
    font: helveticaBold,
    color: colors.primaryBlue,
  });

  page.drawText(data.invoice.invoiceNumber, {
    x:
      width -
      margin -
      helvetica.widthOfTextAtSize(data.invoice.invoiceNumber, 16),
    y: yPosition + 5,
    size: 16,
    font: helveticaBold,
    color: colors.darkGray,
  });

  yPosition -= 35;

  // Divider
  page.drawLine({
    start: { x: margin, y: yPosition },
    end: { x: width - margin, y: yPosition },
    thickness: 1,
    color: colors.dividerGray,
  });

  yPosition -= 25;

  // Two-column layout: Business Info & Customer Info
  yPosition = await renderInfoSection(page, {
    helvetica,
    helveticaBold,
    colors,
    businessInfo: data.businessInfo,
    invoice: data.invoice,
    yPosition,
    width,
    margin,
  });

  yPosition -= 30;

  // Invoice Details (Date, Due Date, Status)
  yPosition = await renderInvoiceDetails(page, {
    helvetica,
    helveticaBold,
    colors,
    invoice: data.invoice,
    today: data.today,
    yPosition,
    width,
    margin,
  });

  yPosition -= 35;

  // Line Items Table (continues onto further A4 pages when it is long)
  const addPage = () => options.pdfDoc.addPage([width, height]);
  const table = await renderLineItemsTable(page, {
    helvetica,
    helveticaBold,
    colors,
    lineItems: data.lineItems,
    yPosition,
    width,
    margin,
    addPage,
  });
  yPosition = table.yPosition - 30;

  // Everything after the table goes on the table's last page, or on a new
  // page when the totals would reach the footer. A list of payments that fits
  // on one page with them stays with them. The height is measured from what
  // will be drawn, not guessed (RA-7896 review).
  let lastPage = table.page;
  const totals = totalsHeight(data.invoice);
  const paymentCount = data.payments?.length ?? 0;
  // totals return -10, gap -30, heading -20, then 15 per further payment
  const both =
    paymentCount > 0 ? totals + 10 + 30 + 20 + 15 * (paymentCount - 1) : totals;
  const tailHeight = height - margin - both >= FOOTER_CLEARANCE ? both : totals;
  if (yPosition - tailHeight < FOOTER_CLEARANCE) {
    lastPage = addPage();
    yPosition = height - margin;
  }

  // Totals Section
  yPosition = await renderTotalsSection(lastPage, {
    helvetica,
    helveticaBold,
    colors,
    invoice: data.invoice,
    yPosition,
    width,
    margin,
  });

  yPosition -= 30;

  // Payments Section (if any)
  if (data.payments && data.payments.length > 0) {
    const payments = await renderPaymentsSection(lastPage, {
      helvetica,
      helveticaBold,
      colors,
      payments: data.payments,
      yPosition,
      width,
      margin,
      addPage,
    });
    lastPage = payments.page;
    yPosition = payments.yPosition - 20;
  }

  // Terms (no notes — see InvoiceData.invoice above)
  if (data.invoice.terms) {
    const terms = await renderTerms(lastPage, {
      helvetica,
      helveticaBold,
      colors,
      invoice: data.invoice,
      yPosition,
      width,
      margin,
      addPage,
    });
    lastPage = terms.page;
    yPosition = terms.yPosition - 20;
  }

  // A closing note too long for the strip at the foot of each page is given
  // here in full, once.
  const closing = closingLines(data.invoice.footer, width - 2 * margin, helvetica);
  if (closing.length > FOOTER_LINES) {
    for (const line of closing) {
      if (yPosition < FOOTER_CLEARANCE) {
        lastPage = addPage();
        yPosition = height - margin;
      }
      lastPage.drawText(line, {
        x: margin,
        y: yPosition,
        size: 8,
        font: helvetica,
        color: colors.darkGray,
      });
      yPosition -= 10;
    }
  }
}

/** Lines of the closing note that fit under the divider, above the page number. */
const FOOTER_LINES = 2;

function closingLines(footer: string | null | undefined, maxWidth: number, font: PDFFont) {
  return (footer ?? USUAL_FOOTER)
    .split(/\r?\n/)
    .flatMap((part) => wrapText(sanitizeTextForPDF(part), maxWidth, font, 8));
}

/**
 * Render header with logo and business info
 */
async function renderHeader(
  page: PDFPage,
  options: {
    helvetica: PDFFont;
    helveticaBold: PDFFont;
    colors: any;
    logoImage: PDFImage | null;
    businessInfo?: BusinessInfo;
    yPosition: number;
    width: number;
    margin: number;
  },
): Promise<number> {
  const {
    helvetica,
    helveticaBold,
    colors,
    logoImage,
    businessInfo,
    width,
    margin,
  } = options;
  let yPosition = options.yPosition;

  // Draw logo if available
  if (logoImage) {
    const logoHeight = 60;
    const logoScale = logoHeight / logoImage.height;
    const logoWidth = logoImage.width * logoScale;

    page.drawImage(logoImage, {
      x: margin,
      y: yPosition - logoHeight,
      width: logoWidth,
      height: logoHeight,
    });
  } else if (businessInfo?.businessName) {
    // Draw business name as text if no logo
    page.drawText(sanitizeTextForPDF(businessInfo.businessName), {
      x: margin,
      y: yPosition - 10,
      size: 18,
      font: helveticaBold,
      color: colors.primaryBlue,
    });
  }

  // Business contact info (right-aligned)
  const rightX = width - margin;
  let rightY = yPosition;

  if (businessInfo?.businessName) {
    const nameWidth = helveticaBold.widthOfTextAtSize(
      businessInfo.businessName,
      12,
    );
    page.drawText(sanitizeTextForPDF(businessInfo.businessName), {
      x: rightX - nameWidth,
      y: rightY,
      size: 12,
      font: helveticaBold,
      color: colors.darkGray,
    });
    rightY -= 15;
  }

  if (businessInfo?.businessABN) {
    const abnText = `ABN: ${businessInfo.businessABN}`;
    const abnWidth = helvetica.widthOfTextAtSize(abnText, 9);
    page.drawText(sanitizeTextForPDF(abnText), {
      x: rightX - abnWidth,
      y: rightY,
      size: 9,
      font: helvetica,
      color: colors.darkGray,
    });
    rightY -= 12;
  }

  if (businessInfo?.businessEmail) {
    const emailWidth = helvetica.widthOfTextAtSize(
      businessInfo.businessEmail,
      9,
    );
    page.drawText(sanitizeTextForPDF(businessInfo.businessEmail), {
      x: rightX - emailWidth,
      y: rightY,
      size: 9,
      font: helvetica,
      color: colors.darkGray,
    });
    rightY -= 12;
  }

  if (businessInfo?.businessPhone) {
    const phoneWidth = helvetica.widthOfTextAtSize(
      businessInfo.businessPhone,
      9,
    );
    page.drawText(sanitizeTextForPDF(businessInfo.businessPhone), {
      x: rightX - phoneWidth,
      y: rightY,
      size: 9,
      font: helvetica,
      color: colors.darkGray,
    });
    rightY -= 12;
  }

  if (businessInfo?.businessAddress) {
    const addressLines = wrapText(
      businessInfo.businessAddress,
      200,
      helvetica,
      9,
    );
    addressLines.forEach((line) => {
      const lineWidth = helvetica.widthOfTextAtSize(line, 9);
      page.drawText(sanitizeTextForPDF(line), {
        x: rightX - lineWidth,
        y: rightY,
        size: 9,
        font: helvetica,
        color: colors.darkGray,
      });
      rightY -= 12;
    });
  }

  return Math.min(yPosition - 70, rightY - 10);
}

/**
 * Render info section with business and customer details
 */
async function renderInfoSection(
  page: PDFPage,
  options: {
    helvetica: PDFFont;
    helveticaBold: PDFFont;
    colors: any;
    businessInfo?: BusinessInfo;
    invoice: InvoiceData["invoice"];
    yPosition: number;
    width: number;
    margin: number;
  },
): Promise<number> {
  const { helvetica, helveticaBold, colors, invoice, width, margin } = options;
  let yPosition = options.yPosition;

  const columnWidth = (width - 2 * margin - 30) / 2;

  // Left column: Bill To
  page.drawText("BILL TO", {
    x: margin,
    y: yPosition,
    size: 10,
    font: helveticaBold,
    color: colors.darkGray,
  });

  let leftY = yPosition - 15;

  page.drawText(sanitizeTextForPDF(invoice.customerName), {
    x: margin,
    y: leftY,
    size: 11,
    font: helveticaBold,
    color: colors.black,
  });
  leftY -= 15;

  if (invoice.customerEmail) {
    page.drawText(sanitizeTextForPDF(invoice.customerEmail), {
      x: margin,
      y: leftY,
      size: 9,
      font: helvetica,
      color: colors.darkGray,
    });
    leftY -= 12;
  }

  if (invoice.customerPhone) {
    page.drawText(sanitizeTextForPDF(invoice.customerPhone), {
      x: margin,
      y: leftY,
      size: 9,
      font: helvetica,
      color: colors.darkGray,
    });
    leftY -= 12;
  }

  if (invoice.customerAddress) {
    const addressLines = wrapText(
      invoice.customerAddress,
      columnWidth,
      helvetica,
      9,
    );
    addressLines.forEach((line) => {
      page.drawText(sanitizeTextForPDF(line), {
        x: margin,
        y: leftY,
        size: 9,
        font: helvetica,
        color: colors.darkGray,
      });
      leftY -= 12;
    });
  }

  if (invoice.customerABN) {
    page.drawText(sanitizeTextForPDF(`ABN: ${invoice.customerABN}`), {
      x: margin,
      y: leftY,
      size: 9,
      font: helvetica,
      color: colors.darkGray,
    });
    leftY -= 12;
  }

  return Math.min(leftY, yPosition - 80);
}

/**
 * Render invoice details (dates, status)
 */
async function renderInvoiceDetails(
  page: PDFPage,
  options: {
    helvetica: PDFFont;
    helveticaBold: PDFFont;
    colors: any;
    invoice: InvoiceData["invoice"];
    today?: string;
    yPosition: number;
    width: number;
    margin: number;
  },
): Promise<number> {
  const { helvetica, helveticaBold, colors, invoice, width, margin } = options;
  let yPosition = options.yPosition;

  // Background box
  const boxHeight = 80;
  page.drawRectangle({
    x: margin,
    y: yPosition - boxHeight,
    width: width - 2 * margin,
    height: boxHeight,
    color: colors.lightBlue,
  });

  const detailsX = margin + 15;
  let detailsY = yPosition - 20;

  // Invoice Date
  page.drawText("Invoice Date:", {
    x: detailsX,
    y: detailsY,
    size: 9,
    font: helveticaBold,
    color: colors.darkGray,
  });

  page.drawText(formatDate(invoice.invoiceDate), {
    x: detailsX + 80,
    y: detailsY,
    size: 9,
    font: helvetica,
    color: colors.black,
  });

  detailsY -= 18;

  // Due Date
  page.drawText("Due Date:", {
    x: detailsX,
    y: detailsY,
    size: 9,
    font: helveticaBold,
    color: colors.darkGray,
  });

  const dueDateColor = isOverdue(invoice, options.today) ? colors.red : colors.black;
  page.drawText(formatDate(invoice.dueDate), {
    x: detailsX + 80,
    y: detailsY,
    size: 9,
    font: helvetica,
    color: dueDateColor,
  });

  detailsY -= 18;

  // Status Badge
  page.drawText("Status:", {
    x: detailsX,
    y: detailsY,
    size: 9,
    font: helveticaBold,
    color: colors.darkGray,
  });

  const statusBadge = getStatusBadge(invoice.status);
  page.drawRectangle({
    x: detailsX + 80,
    y: detailsY - 3,
    width: statusBadge.width,
    height: 16,
    color: statusBadge.bgColor,
  });

  page.drawText(statusBadge.text, {
    x: detailsX + 85,
    y: detailsY,
    size: 9,
    font: helveticaBold,
    color: statusBadge.textColor,
  });

  return yPosition - boxHeight;
}

// Line-table column offsets, measured from the right margin (RA-7896).
const COL_QTY = 300;
const COL_RATE = 250;
const COL_EX_GST = 190;
const COL_GST = 130;
const COL_INC_GST = 70;
export const LINE_TABLE_COL_QTY = COL_QTY;
export const LINE_TABLE_COLUMN_GAP = 8;
/** Rows stop above the footer. */
export const LINE_TABLE_BOTTOM = 110;
/**
 * The lowest baseline totals, payments, and terms may use. The footer
 * divider is at y=60; this leaves room for descenders and a small gap.
 * (Notes are internal-only and not rendered in the customer PDF.)
 */
const FOOTER_CLEARANCE = 72;

/**
 * Distance from the first totals baseline ("Subtotal") down to the last
 * baseline the totals block prints ("Amount Due"). Mirrors
 * renderTotalsSection step for step. The totals block draws no other optional
 * rows.
 */
function totalsHeight(invoice: InvoiceData["invoice"]): number {
  let height = 18 + 18; // Subtotal, GST
  if (invoice.discountAmount && invoice.discountAmount > 0) height += 18;
  if (invoice.shippingAmount && invoice.shippingAmount > 0) height += 18;
  height += 5 + 20 + 35; // divider, TOTAL box, gap
  if (invoice.amountPaid > 0) height += 18; // Amount Paid
  if (invoice.creditedCents) height += 18; // Credit Applied
  return height;
}

/**
 * The description wraps to end a gap before the QTY column, so a long
 * description cannot run under the quantity on the same row.
 */
export function lineTableDescriptionWidth(
  pageWidth: number,
  margin: number,
): number {
  const descriptionX = margin + 10;
  const qtyX = pageWidth - margin - COL_QTY;
  return qtyX - descriptionX - LINE_TABLE_COLUMN_GAP;
}

/**
 * Render line items table
 */
async function renderLineItemsTable(
  firstPage: PDFPage,
  options: {
    helvetica: PDFFont;
    helveticaBold: PDFFont;
    colors: any;
    lineItems: InvoiceLineItem[];
    yPosition: number;
    width: number;
    margin: number;
    /** Starts a continuation page when the next row would not fit. */
    addPage: () => PDFPage;
  },
): Promise<{ page: PDFPage; yPosition: number }> {
  const { helvetica, helveticaBold, colors, lineItems, width, margin } =
    options;
  let page = firstPage;
  let yPosition = options.yPosition;

  // Table header
  const tableWidth = width - 2 * margin;
  const rowHeight = 25;

  const drawTableHeader = () => {

  // Header background
  page.drawRectangle({
    x: margin,
    y: yPosition - rowHeight,
    width: tableWidth,
    height: rowHeight,
    color: colors.darkBlue,
  });

  // Header text
  const headerY = yPosition - 17;
  page.drawText("DESCRIPTION", {
    x: margin + 10,
    y: headerY,
    size: 9,
    font: helveticaBold,
    color: colors.white,
  });

  // RA-7896: every line shows its price ex GST and inc GST (the stored
  // line subtotal and total), with the line's GST between them.
  const headers: Array<[string, number]> = [
    ["QTY", COL_QTY],
    ["RATE", COL_RATE],
    ["EX GST", COL_EX_GST],
    ["GST", COL_GST],
    ["INC GST", COL_INC_GST],
  ];
  for (const [label, offset] of headers) {
    page.drawText(label, {
      x: width - margin - offset,
      y: headerY,
      size: 9,
      font: helveticaBold,
      color: colors.white,
    });
  }

  yPosition -= rowHeight + 5;
  };

  drawTableHeader();

  // Line items
  const descriptionX = margin + 10;
  const LINE_HEIGHT = 11;
  // Row height for n description lines: 12 above the first baseline, 7 below
  // the last, never shorter than 30.
  const rowHeightFor = (n: number) => Math.max(30, 12 + n * LINE_HEIGHT + 7);
  // The most description lines that fit between yPosition and the table bottom.
  const linesThatFit = () =>
    Math.floor((yPosition - 19 - LINE_TABLE_BOTTOM) / LINE_HEIGHT);
  const newTablePage = () => {
    page = options.addPage();
    yPosition = page.getSize().height - margin;
    drawTableHeader();
  };

  lineItems.forEach((item, index) => {
    const isEven = index % 2 === 0;

    // Description: every wrapped line is printed, and the row grows to fit
    // (RA-7896 review: a narrower column must not drop the end of a line).
    let remaining = wrapText(
      item.description,
      lineTableDescriptionWidth(width, margin),
      helvetica,
      9,
    );

    // A row that would run into the footer starts a new page, with the
    // column headings repeated. A row taller than a whole page is split:
    // its description continues on the next page under repeated headings,
    // and its amounts print once, on the first part (RA-7896 review P1).
    if (yPosition - rowHeightFor(remaining.length) < LINE_TABLE_BOTTOM) {
      newTablePage();
    }

    let firstChunk = true;
    for (;;) {
      const fits = yPosition - rowHeightFor(remaining.length) >= LINE_TABLE_BOTTOM;
      const chunk = fits ? remaining : remaining.slice(0, linesThatFit());
      const chunkHeight = rowHeightFor(chunk.length);

      // Alternating row background
      if (isEven) {
        page.drawRectangle({
          x: margin,
          y: yPosition - chunkHeight,
          width: tableWidth,
          height: chunkHeight,
          color: colors.lightGray,
        });
      }

      const itemY = yPosition - 12;
      chunk.forEach((line, i) => {
        page.drawText(sanitizeTextForPDF(line), {
          x: descriptionX,
          y: itemY - i * LINE_HEIGHT,
          size: 9,
          font: helvetica,
          color: colors.black,
        });
      });

      if (firstChunk) {
        const cells: Array<[string, number, PDFFont]> = [
          [item.quantity.toString(), COL_QTY, helvetica],
          [formatCurrency(item.unitPrice), COL_RATE, helvetica],
          [formatCurrency(item.subtotal), COL_EX_GST, helvetica],
          [formatCurrency(item.gstAmount), COL_GST, helvetica],
          [formatCurrency(item.total), COL_INC_GST, helveticaBold],
        ];
        for (const [text, offset, font] of cells) {
          page.drawText(text, {
            x: width - margin - offset,
            y: itemY,
            size: 9,
            font,
            color: colors.black,
          });
        }
        firstChunk = false;
      }

      yPosition -= chunkHeight;

      // Divider line
      page.drawLine({
        start: { x: margin, y: yPosition },
        end: { x: width - margin, y: yPosition },
        thickness: 0.5,
        color: colors.dividerGray,
      });

      if (fits) break;
      remaining = remaining.slice(chunk.length);
      newTablePage();
    }
  });

  return { page, yPosition };
}

/**
 * Render totals section
 */
async function renderTotalsSection(
  page: PDFPage,
  options: {
    helvetica: PDFFont;
    helveticaBold: PDFFont;
    colors: any;
    invoice: InvoiceData["invoice"];
    yPosition: number;
    width: number;
    margin: number;
  },
): Promise<number> {
  const { helvetica, helveticaBold, colors, invoice, width, margin } = options;
  let yPosition = options.yPosition;

  const totalsX = width - margin - 200;

  // Subtotal — undo baked-in discount/shipping so the printed breakdown
  // (subtotal ± discount ± shipping + GST) reconciles with Total.
  const displaySubtotalExGst =
    invoice.subtotalExGST -
    (invoice.shippingAmount ?? 0) +
    (invoice.discountAmount ?? 0);

  page.drawText("Subtotal (Ex GST):", {
    x: totalsX,
    y: yPosition,
    size: 10,
    font: helvetica,
    color: colors.darkGray,
  });

  page.drawText(formatCurrency(displaySubtotalExGst), {
    x: width - margin - 70,
    y: yPosition,
    size: 10,
    font: helvetica,
    color: colors.black,
  });

  yPosition -= 18;

  // GST
  page.drawText("GST:", {
    x: totalsX,
    y: yPosition,
    size: 10,
    font: helvetica,
    color: colors.darkGray,
  });

  page.drawText(formatCurrency(invoice.gstAmount), {
    x: width - margin - 70,
    y: yPosition,
    size: 10,
    font: helvetica,
    color: colors.black,
  });

  yPosition -= 18;

  // Discount (if any)
  if (invoice.discountAmount && invoice.discountAmount > 0) {
    page.drawText("Discount:", {
      x: totalsX,
      y: yPosition,
      size: 10,
      font: helvetica,
      color: colors.darkGray,
    });

    page.drawText(`-${formatCurrency(invoice.discountAmount)}`, {
      x: width - margin - 70,
      y: yPosition,
      size: 10,
      font: helvetica,
      color: colors.red,
    });

    yPosition -= 18;
  }

  // Shipping (if any)
  if (invoice.shippingAmount && invoice.shippingAmount > 0) {
    page.drawText("Shipping:", {
      x: totalsX,
      y: yPosition,
      size: 10,
      font: helvetica,
      color: colors.darkGray,
    });

    page.drawText(formatCurrency(invoice.shippingAmount), {
      x: width - margin - 70,
      y: yPosition,
      size: 10,
      font: helvetica,
      color: colors.black,
    });

    yPosition -= 18;
  }

  yPosition -= 5;

  // Divider line
  page.drawLine({
    start: { x: totalsX, y: yPosition },
    end: { x: width - margin, y: yPosition },
    thickness: 1,
    color: colors.dividerGray,
  });

  yPosition -= 20;

  // Total
  page.drawRectangle({
    x: totalsX - 10,
    y: yPosition - 5,
    width: 210,
    height: 30,
    color: colors.primaryBlue,
  });

  page.drawText("TOTAL (Inc GST):", {
    x: totalsX,
    y: yPosition + 5,
    size: 12,
    font: helveticaBold,
    color: colors.white,
  });

  page.drawText(formatCurrency(invoice.totalIncGST), {
    x: width - margin - 70,
    y: yPosition + 5,
    size: 12,
    font: helveticaBold,
    color: colors.white,
  });

  yPosition -= 35;

  // Amount Paid (if any)
  if (invoice.amountPaid > 0) {
    page.drawText("Amount Paid:", {
      x: totalsX,
      y: yPosition,
      size: 10,
      font: helvetica,
      color: colors.darkGray,
    });

    page.drawText(formatCurrency(invoice.amountPaid), {
      x: width - margin - 70,
      y: yPosition,
      size: 10,
      font: helvetica,
      color: colors.green,
    });

    yPosition -= 18;
  }

  if (invoice.creditedCents) {
    page.drawText("Credit Applied:", {
      x: totalsX,
      y: yPosition,
      size: 10,
      font: helvetica,
      color: colors.darkGray,
    });

    page.drawText(formatCurrency(invoice.creditedCents), {
      x: width - margin - 70,
      y: yPosition,
      size: 10,
      font: helvetica,
      color: colors.green,
    });

    yPosition -= 18;
  }

  // Amount Due
  page.drawText("Amount Due:", {
    x: totalsX,
    y: yPosition,
    size: 11,
    font: helveticaBold,
    color: colors.darkGray,
  });

  const dueColor = invoice.amountDue > 0 ? colors.red : colors.green;
  page.drawText(formatCurrency(invoice.amountDue), {
    x: width - margin - 70,
    y: yPosition,
    size: 11,
    font: helveticaBold,
    color: dueColor,
  });

  return yPosition - 10;
}

/**
 * Render payments section
 */
async function renderPaymentsSection(
  firstPage: PDFPage,
  options: {
    helvetica: PDFFont;
    helveticaBold: PDFFont;
    colors: any;
    payments: InvoicePayment[];
    yPosition: number;
    width: number;
    margin: number;
    /** Starts another page when the next payment would not fit. */
    addPage: () => PDFPage;
  },
): Promise<{ page: PDFPage; yPosition: number }> {
  const { helvetica, helveticaBold, colors, payments, width, margin } = options;
  let page = firstPage;
  let yPosition = options.yPosition;

  const newPage = () => {
    page = options.addPage();
    yPosition = page.getSize().height - margin;
  };
  const drawHeading = () => {
    page.drawText("PAYMENTS RECEIVED", {
      x: margin,
      y: yPosition,
      size: 11,
      font: helveticaBold,
      color: colors.darkGray,
    });
    yPosition -= 20;
  };

  // The heading stays with its first payment.
  if (yPosition - 20 < FOOTER_CLEARANCE) newPage();
  drawHeading();

  // The reference stops short of the amount, and goes on below when it is long.
  const referenceX = margin + 220;
  const amountX = width - margin - 70;

  payments.forEach((payment) => {
    const reference = payment.reference
      ? wrapText(sanitizeTextForPDF(payment.reference), amountX - referenceX - 10, helvetica, 9)
      : [];
    if (yPosition < FOOTER_CLEARANCE) {
      newPage();
      drawHeading();
    }

    page.drawText(formatDate(payment.paymentDate), {
      x: margin + 10,
      y: yPosition,
      size: 9,
      font: helvetica,
      color: colors.black,
    });

    page.drawText(payment.paymentMethod, {
      x: margin + 120,
      y: yPosition,
      size: 9,
      font: helvetica,
      color: colors.darkGray,
    });

    page.drawText(formatCurrency(payment.amount), {
      x: amountX,
      y: yPosition,
      size: 9,
      font: helveticaBold,
      color: colors.green,
    });

    reference.forEach((line, index) => {
      if (index > 0) {
        yPosition -= 11;
        if (yPosition < FOOTER_CLEARANCE) {
          newPage();
          drawHeading();
        }
      }
      page.drawText(line, {
        x: referenceX,
        y: yPosition,
        size: 9,
        font: helvetica,
        color: colors.darkGray,
      });
    });

    yPosition -= 15;
  });

  return { page, yPosition };
}

/**
 * Render payment terms.
 *
 * The customer-facing PDF does NOT render Invoice.notes — `notes` is
 * internal (Prisma: `// Internal notes`; dashboard editor: "Internal
 * notes (not visible to customer)"). Internal notes are staff-only and
 * are out of scope for the customer PDF generator entirely. This
 * function is the customer-facing terms block only.
 */
async function renderTerms(
  page: PDFPage,
  options: {
    helvetica: PDFFont;
    helveticaBold: PDFFont;
    colors: any;
    invoice: InvoiceData["invoice"];
    yPosition: number;
    width: number;
    margin: number;
    /** Terms continue on a new page rather than being cut. */
    addPage: () => PDFPage;
  },
): Promise<{ page: PDFPage; yPosition: number }> {
  const { helvetica, helveticaBold, colors, invoice, width, margin } = options;
  let yPosition = options.yPosition;
  // Before each line: start a new page when this one has reached the footer.
  const ensureRoom = () => {
    if (yPosition < FOOTER_CLEARANCE) {
      page = options.addPage();
      yPosition = page.getSize().height - margin;
    }
  };

  if (invoice.terms) {
    ensureRoom();
    page.drawText("PAYMENT TERMS", {
      x: margin,
      y: yPosition,
      size: 10,
      font: helveticaBold,
      color: colors.darkGray,
    });

    yPosition -= 15;

    const termsLines = wrapText(
      invoice.terms,
      width - 2 * margin,
      helvetica,
      9,
    );
    termsLines.forEach((line) => {
      ensureRoom();
      page.drawText(sanitizeTextForPDF(line), {
        x: margin,
        y: yPosition,
        size: 9,
        font: helvetica,
        color: colors.black,
      });
      yPosition -= 12;
    });
  }

  return { page, yPosition };
}

/**
 * Render footer
 */
async function renderFooter(
  page: PDFPage,
  options: {
    helvetica: PDFFont;
    helveticaBold: PDFFont;
    colors: any;
    businessInfo?: BusinessInfo;
    invoice: InvoiceData["invoice"];
    width: number;
    margin: number;
    pageNumber: number;
    pageCount: number;
  },
) {
  const { helvetica, colors, invoice, width, margin } = options;

  // Footer divider
  page.drawLine({
    start: { x: margin, y: 60 },
    end: { x: width - margin, y: 60 },
    thickness: 0.5,
    color: colors.dividerGray,
  });

  // Footer text. One that doesn't fit is printed in full after the terms.
  const footerLines = closingLines(invoice.footer, width - 2 * margin, helvetica);
  let footerY = 50;

  (footerLines.length > FOOTER_LINES ? [] : footerLines).forEach((line) => {
    const lineWidth = helvetica.widthOfTextAtSize(line, 8);
    page.drawText(line, {
      x: (width - lineWidth) / 2,
      y: footerY,
      size: 8,
      font: helvetica,
      color: colors.darkGray,
    });
    footerY -= 10;
  });

  // Page number
  page.drawText(`Page ${options.pageNumber} of ${options.pageCount}`, {
    x: width - margin - 60,
    y: 30,
    size: 8,
    font: helvetica,
    color: colors.darkGray,
  });
}

// ============================================
// UTILITY FUNCTIONS
// ============================================

/**
 * Format cents to currency string
 */
function formatCurrency(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

/**
 * Format date to Australian format
 */
function formatDate(date: Date): string {
  return writtenDay(date).toLocaleDateString("en-AU", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

/**
 * Check if invoice is overdue
 */
function isOverdue(invoice: InvoiceData["invoice"], today?: string): boolean {
  // The rule the pages use: not before the day it is due has gone by.
  return isOverdueByDate(invoice.status, invoice.dueDate, invoice.amountDue, today);
}

/**
 * Get status badge styling
 */
function getStatusBadge(status: string): {
  text: string;
  bgColor: any;
  textColor: any;
  width: number;
} {
  const statusMap: Record<string, any> = {
    DRAFT: {
      text: "DRAFT",
      bgColor: rgb(0.83, 0.83, 0.86),
      textColor: rgb(0.4, 0.4, 0.46),
      width: 60,
    },
    SENT: {
      text: "SENT",
      bgColor: rgb(0.59, 0.77, 0.95),
      textColor: rgb(0.05, 0.32, 0.66),
      width: 50,
    },
    VIEWED: {
      text: "VIEWED",
      bgColor: rgb(0.75, 0.65, 0.96),
      textColor: rgb(0.42, 0.24, 0.7),
      width: 60,
    },
    PARTIALLY_PAID: {
      text: "PART PAID",
      bgColor: rgb(0.98, 0.73, 0.15),
      textColor: rgb(0.45, 0.26, 0.0),
      width: 80,
    },
    PAID: {
      text: "PAID",
      bgColor: rgb(0.13, 0.77, 0.47),
      textColor: rgb(1, 1, 1),
      width: 50,
    },
    OVERDUE: {
      text: "OVERDUE",
      bgColor: rgb(0.94, 0.27, 0.27),
      textColor: rgb(1, 1, 1),
      width: 70,
    },
    CANCELLED: {
      text: "CANCELLED",
      bgColor: rgb(0.83, 0.83, 0.86),
      textColor: rgb(0.4, 0.4, 0.46),
      width: 80,
    },
    WRITTEN_OFF: {
      text: "WRITTEN OFF",
      bgColor: rgb(0.83, 0.83, 0.86),
      textColor: rgb(0.4, 0.4, 0.46),
      width: 90,
    },
    REFUNDED: {
      text: "REFUNDED",
      bgColor: rgb(0.83, 0.83, 0.86),
      textColor: rgb(0.4, 0.4, 0.46),
      width: 75,
    },
  };

  // A status added later says its own name, and never reads as a draft.
  const text = status.replace(/_/g, " ");
  return (
    statusMap[status] ?? { ...statusMap.CANCELLED, text, width: 20 + text.length * 7 }
  );
}

/**
 * Wrap text to fit within width. The text is made printable first, and each
 * line someone typed starts a new one: measuring a line break or an emoji is an
 * error in this font, and would lose the whole document.
 */
function wrapText(
  text: string,
  maxWidth: number,
  font: PDFFont,
  fontSize: number,
): string[] {
  const typed = text.split(/\r\n?|\n/);
  if (typed.length > 1) {
    return typed.flatMap((line) => wrapText(line, maxWidth, font, fontSize));
  }
  const fits = (part: string) => font.widthOfTextAtSize(part, fontSize) <= maxWidth;
  // No character is narrower than this, so no more than these can fit. Only
  // that many are ever measured at once, however long the text is.
  const most = Math.max(1, Math.ceil(maxWidth / (fontSize * 0.15)));
  // A word wider than the space is cut to fit it.
  const words = sanitizeTextForPDF(text).split(" ").flatMap((word) => {
    const parts: string[] = [];
    let at = 0;
    while (word.length - at > 1 && (word.length - at > most || !fits(word.slice(at)))) {
      let fit = 1;
      let over = Math.min(most, word.length - at) + 1;
      while (over - fit > 1) {
        const middle = (fit + over) >> 1;
        if (fits(word.slice(at, at + middle))) fit = middle;
        else over = middle;
      }
      parts.push(word.slice(at, at + fit));
      at += fit;
    }
    return [...parts, word.slice(at)];
  });
  const lines: string[] = [];
  let currentLine = "";

  words.forEach((word) => {
    const testLine = currentLine ? `${currentLine} ${word}` : word;
    const testWidth = font.widthOfTextAtSize(testLine, fontSize);

    if (testWidth > maxWidth && currentLine) {
      lines.push(currentLine);
      currentLine = word;
    } else {
      currentLine = testLine;
    }
  });

  if (currentLine) {
    lines.push(currentLine);
  }

  return lines;
}

/** Written the same way, or with a plain equal, in the PDF's own fonts. */
function plainSigns(text: string): string {
  return text
    .replace(/[\u2018\u2019\u02BB\u02BC\u2032]/g, "'") // Smart single quotes, okina, prime
    .replace(/[\u201C\u201D\u2033]/g, '"') // Smart double quotes, double prime
    .replace(/[\u2010-\u2015\u2212]/g, "-") // Hyphens, dashes and minus
    .replace(/\u2026/g, "...") // Ellipsis
    .replace(/\p{Zs}/gu, " ") // Every width of space
    .replace(/[\u2044\u2215]/g, "/")
    .replace(/[\u03A9\u2126]/g, "ohm")
    .replace(/\u03BC/g, "\u00B5");
}

/**
 * Signs that stand for letters or digits written in the ordinary way, such as
 * units, ligatures and full-width letters. Any other, such as a digit in a
 * circle, would join what is beside it and read as another number.
 */
const SPELLED_OUT =
  /[\u2100-\u214F\u2160-\u217F\u3371-\u33DF\uFB00-\uFB06\uFF01-\uFF5E\u{1D400}-\u{1D7FF}]/u;

const printable = <T extends string | null | undefined>(text: T) =>
  (text ? sanitizeTextForPDF(text) : text) as T;

/** An email address: what comes before its domain, and the domain. */
const EMAIL = /([^\s@<>(),;]+@)([^\s@<>(),;:/?#"']+)/giu;

/**
 * A web address: how it starts, its domain, and the page on it. One that starts
 * with its domain is told by an ending that domains have.
 */
const WEB =
  /(?<![\p{L}\p{N}@.-])(https?:\/\/|www\.|(?=[\p{L}\p{N}-][\p{L}\p{N}\p{M}.-]*\.(?:com|net|org|edu|gov|info|biz|app|dev|shop|online|site|example|test|[a-z]{2})(?![\p{L}\p{N}@-])))([^\s@<>(),;:/?#"'\u2018-\u201D\u2026]+)([:/?#][^\s<>"'\u2018-\u201D\u2026]*)?/giu;

/** Pictures, and the marks that change how one looks. */
const PICTURES = /(?:(?![\u00A1-\u00FF])[\p{Extended_Pictographic}\p{Cf}\p{M}])+/gu;

/** What the PDF's own fonts can print as it is. */
const PRINTS = /^[\x20-\x7E\u00A1-\u00FF]*$/;

/**
 * An address without its accents is somebody else's. A domain has another
 * spelling that means the same one. The name before the @ has none, so what
 * can't be printed in it is marked.
 */
function plainAddress(whole: string, before: string, domain: string): string {
  if (PRINTS.test(whole)) return whole;
  const marked = (text: string) => text.replace(/[^\x20-\x7E\u00A1-\u00FF]/gu, "?");
  if (PRINTS.test(domain)) return marked(before) + domain;
  try {
    return marked(before) + new URL(`http://${domain}`).hostname;
  } catch {
    return marked(whole);
  }
}

/** A page on a site has one other spelling too, with each sign as its code. */
function plainWebAddress(whole: string, start: string, domain: string, page = ""): string {
  if (PRINTS.test(whole)) return whole;
  return (
    plainAddress(start + domain, start, domain) +
    page.replace(/[^\x20-\x7E\u00A1-\u00FF]/gu, (sign) => encodeURIComponent(sign))
  );
}

/**
 * Text the PDF's own fonts can print. What they lack is written another way
 * that means the same, or marked with a question mark. It is never left out or
 * turned into something else.
 */
function sanitizeTextForPDF(text: string): string {
  const composed = text
    .normalize("NFC") // An accent typed after its letter belongs to it
    .replace(/[\t\r\n\v\f]+/g, " ") // What is left of tabs and line breaks
    .replace(/[\x00-\x1F\x7F]/g, "") // Control characters have no shape
    .replace(/[\u200B\u200C\u2063\u2028\u2029]/g, " ") // They keep two things apart
    .replace(EMAIL, plainAddress)
    .replace(WEB, plainWebAddress)
    .replace(/\u{1F7F0}/gu, "=")
    .replace(/\u27A1\uFE0F?/g, "->")
    .replace(/\u2B05\uFE0F?/g, "<-")
    .replace(/[\u2795\uFE62\uFF0B]/g, "+")
    .replace(/[\u2715\u2716\u2A2F\u274C\u274E]/g, "x")
    .replace(/[\u2796\uFE63]/g, "-")
    .replace(/\u2797/g, "\u00F7")
    .replace(/[\u2194\u21D4]/g, "<->")
    .replace(/\u2190/g, "<-")
    .replace(/\u2265/g, ">=")
    .replace(/\u2264/g, "<=")
    .replace(/\u2260/g, "not equal to ")
    .replace(/\u2248/g, "~")
    .replace(/\u2192/g, "->")
    .replace(/\u2122/g, "(TM)")
    .replace(/\u2120/g, "(SM)")
    // A fraction is written out, apart from a whole number before it: 1 3/8.
    .replace(/(\d?)([\u2150-\u215F\u2189])/g, (_sign, whole, fraction) =>
      `${whole && `${whole} `}${plainSigns(fraction.normalize("NFKD"))}`,
    )
    // A power the fonts have, such as m², is drawn. Any other is written m^4,
    // and a digit below the line 10_12.
    .replace(/[\u00B2\u00B3\u00B9]*[\u2070-\u207F][\u00B2\u00B3\u00B9\u2070-\u207F]*/g, (power) =>
      `^${plainSigns(power.normalize("NFKD"))}`,
    )
    .replace(/[\u2080-\u208E\u2090-\u209C]+/g, (below) => `_${plainSigns(below.normalize("NFKD"))}`);
  // They have Western European letters. Another letter keeps its plain form:
  // the macron goes, not the letter. One without a plain form is marked.
  return plainSigns(composed)
    // A picture has no plain form and goes, unless what is on either side of it
    // would then read as one: 4 and 5 are not 45.
    .replace(PICTURES, (run, at: number, all: string) =>
      /\p{Extended_Pictographic}/u.test(run)
        ? /[\p{L}\p{N}%)]$/u.test(all.slice(Math.max(0, at - 2), at)) &&
          /^(?:[\p{L}\p{N}$\u20AC(+-]|\.\d)/u.test(all.slice(at + run.length))
          ? "?"
          : ""
        : run,
    )
    .replace(/[^\x00-\x7F\u00A1-\u00FF\u20AC\u2022]/gu, (char) => {
    const plain = SPELLED_OUT.test(char)
      ? plainSigns(char.normalize("NFKD"))
          // The 2 and 3 of a square or cubic unit.
          .replace(/(?<=[a-z])[23]$/, (power) => (power === "2" ? "\u00B2" : "\u00B3"))
      : char.normalize("NFD").replace(/\p{M}/gu, "");
    if (/^[\x20-\x7E\u00A1-\u00FF]+$/.test(plain)) return plain;
    return /[\p{M}\p{Cf}\p{Extended_Pictographic}]/u.test(char) ? "" : "?";
  });
}
