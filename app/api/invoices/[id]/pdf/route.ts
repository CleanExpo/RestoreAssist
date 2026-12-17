import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { generateInvoicePDF } from "@/lib/invoices/pdf-generator";
import {
  howToPayLines,
  loadPaymentSettingsFor,
} from "@/lib/invoices/payment-settings";
import { uploadPDFToCloudinary } from "@/lib/cloudinary";
import { apiError, fromException } from "@/lib/api-errors";
import { assertMoneyViewer } from "@/lib/auth/redact-money";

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
    const invoice = await prisma.invoice.findUnique({
      where: {
        id,
        userId: session.user.id,
      },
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
        user: {
          select: {
            name: true,
            email: true,
            businessName: true,
            businessAddress: true,
            businessLogo: true,
            businessABN: true,
            businessPhone: true,
            businessEmail: true,
          },
        },
      },
    });

    if (!invoice) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Invoice not found",
        status: 404,
      });
    }

    // Prepare business info
    const businessInfo = {
      businessName:
        invoice.user.businessName || invoice.user.name || "RestoreAssist",
      businessAddress: invoice.user.businessAddress,
      businessLogo: invoice.user.businessLogo,
      businessABN: invoice.user.businessABN,
      businessPhone: invoice.user.businessPhone,
      businessEmail: invoice.user.businessEmail || invoice.user.email,
    };

    // Generate PDF
    // `notes` is internal (Prisma: `// Internal notes`; dashboard editor:
    // "Internal notes (not visible to customer)") and MUST NOT be passed
    // to the customer-facing PDF generator. The generator's input
    // contract has no `notes` field by design.
    const pdfBytes = await generateInvoicePDF({
      invoice: {
        id: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        status: invoice.status,
        invoiceDate: invoice.invoiceDate,
        dueDate: invoice.dueDate,
        paidDate: invoice.paidDate,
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
        terms: invoice.terms,
        footer: invoice.footer,
        discountAmount: invoice.discountAmount,
        discountPercentage: invoice.discountPercentage,
        shippingAmount: invoice.shippingAmount,
      },
      lineItems: invoice.lineItems,
      payments: invoice.payments,
      businessInfo,
      howToPay: howToPayLines(
        await loadPaymentSettingsFor(invoice.userId),
        invoice.invoiceNumber,
      ),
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

      // Update invoice with PDF URL
      await prisma.invoice.update({
        where: { id, userId: session.user.id },
        data: {
          pdfUrl,
          pdfGeneratedAt: new Date(),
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
