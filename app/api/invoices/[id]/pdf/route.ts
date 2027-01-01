import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { withAppliedCredit } from "@/lib/invoices/credit-evidence";
import { ownRecords } from "@/lib/auth/own-records";
import { generateInvoicePDF } from "@/lib/invoices/pdf-generator";
import { invoiceIssuer } from "@/lib/invoices/invoice-issuer";
import { billingTimeZone } from "@/lib/invoices/billing-day";
import { onBusinessDays } from "@/lib/invoices/written-day";
import { dayIn } from "@/lib/locale/zoned-day";
import { uploadPDFToCloudinary } from "@/lib/cloudinary";
import { apiError, fromException } from "@/lib/api-errors";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import {
  INVOICE_SELLER_USER_SELECT,
  invoiceSeller,
} from "@/lib/invoices/invoice-seller";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }
    // RA-8494: prices only for a caller who may see money (never a technician).
    const priceGate = await assertMoneyViewer(session);
    if (!priceGate.ok) {
      return apiError(request, {
        code: priceGate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
        message: priceGate.reason,
        status: priceGate.status,
      });
    }

    // Fetch invoice with all related data
    // The credit is read at the same moment as the invoice, so the figures on
    // the PDF add up.
    const mine = await ownRecords(session.user.id);
    const invoice = await prisma.$transaction(async (tx) => {
      const found = await tx.invoice.findUnique({
        where: { id, ...mine },
        include: {
          lineItems: {
            orderBy: { sortOrder: "asc" },
            select: {
              id: true,
              description: true,
              category: true,
              quantity: true,
              unitPrice: true,
              subtotal: true,
              gstRate: true,
              gstAmount: true,
              total: true,
              sortOrder: true,
            },
          },
          payments: {
            orderBy: { paymentDate: "desc" },
            select: {
              id: true,
              paymentDate: true,
              amount: true,
              paymentMethod: true,
              reference: true,
            },
          },
          user: { select: INVOICE_SELLER_USER_SELECT },
        },
      });
      return found && withAppliedCredit(tx, found);
    }, { isolationLevel: "RepeatableRead" });

    if (!invoice) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Invoice not found",
        status: 404,
      });
    }

    // Prepare business info
    // The business is the seller, whoever on staff raised the invoice.
    const issuer = await invoiceIssuer(invoice);
    const businessInfo = issuer?.seller ?? invoiceSeller(invoice.user);

    // Generate PDF
    // `notes` is internal (Prisma: `// Internal notes`; dashboard editor:
    // "Internal notes (not visible to customer)") and MUST NOT be passed
    // to the customer-facing PDF generator. The generator's input
    // contract has no `notes` field by design.
    const timeZone = issuer?.timeZone ?? (await billingTimeZone(session.user.id));
    const dated = onBusinessDays(invoice, timeZone);
    const pdfBytes = await generateInvoicePDF({
      today: dayIn(new Date(), timeZone),
      invoice: {
        id: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        status: invoice.status,
        invoiceDate: dated.invoiceDate,
        dueDate: dated.dueDate,
        paidDate: dated.paidDate,
        customerName: invoice.customerName,
        customerEmail: invoice.customerEmail,
        customerPhone: invoice.customerPhone,
        customerAddress: invoice.customerAddress,
        customerABN: invoice.customerABN,
        subtotalExGST: invoice.subtotalExGST,
        gstAmount: invoice.gstAmount,
        totalIncGST: invoice.totalIncGST,
        amountPaid: invoice.amountPaid,
        amountDue: invoice.amountDue,
        creditedCents: invoice.creditedCents,
        terms: invoice.terms,
        footer: invoice.footer,
        discountAmount: invoice.discountAmount,
        discountPercentage: invoice.discountPercentage,
        shippingAmount: invoice.shippingAmount,
      },
      lineItems: invoice.lineItems,
      payments: dated.payments,
      businessInfo,
    });

    // Upload PDF to Cloudinary and save URL
    try {
      const buffer = Buffer.from(pdfBytes);
      const filename = `${invoice.invoiceNumber}_${Date.now()}`;

      const { url: pdfUrl } = await uploadPDFToCloudinary(
        buffer,
        filename,
        "invoices",
        {
          tags: ["invoice", invoice.status.toLowerCase()],
          // PDFs persist indefinitely (no TTL) for financial records
        },
      );

      // Where the PDF is kept is not a change to the invoice, so its version
      // stays as it is: a page open on it can still save, send or delete it.
      // When the invoice has changed since, this PDF is already an old one.
      await prisma.invoice.updateMany({
        where: { id, ...mine, updatedAt: invoice.updatedAt },
        data: {
          pdfUrl,
          pdfGeneratedAt: new Date(),
          updatedAt: invoice.updatedAt,
        },
      });
    } catch (cloudinaryError) {
      console.error(
        "[Invoice PDF] Failed to upload to Cloudinary:",
        cloudinaryError,
      );
      // Continue with PDF download even if Cloudinary upload fails
    }

    // Return PDF with proper headers
    return new NextResponse(Buffer.from(pdfBytes), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${invoice.invoiceNumber}.pdf"`,
      },
    });
  } catch (error: any) {
    console.error("Error generating invoice PDF:", error);
    return fromException(request, error, { stage: "generate-pdf" });
  }
}
