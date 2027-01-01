/**
 * Client claim pack.
 *
 * Founder ruling, Phill McGurk, 17/12/2026: the restorer bills their client
 * (the homeowner or property owner), and the client claims back from their own
 * insurer. This pack is what the restorer hands THEIR CLIENT so the client can
 * make that claim without coming back for paperwork:
 *
 *   00-Read-me-first.pdf     a short plain-English cover page for the client
 *   report.pdf               the job report (the same renderer as the Reports page)
 *   invoices/<number>.pdf    every issued invoice on the job, with payments shown
 *   photos/NN-<caption>.jpg  every job photo, numbered, plus photos/captions.csv
 *   moisture-readings.csv    every reading that has not been withdrawn
 *   communication-record.csv the job's append-only chain of custody: every
 *                            client-facing event, with the SHA-256 of what was sent
 *   scope-of-works.csv       the accepted quote's lines, with amounts
 *
 * It is a download the restorer chooses to give. Nothing is sent to an
 * insurer, nothing is shared automatically, and no link is created.
 */
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { createZipArchive } from "@/lib/exports/create-zip-archive";
import { PassThrough } from "node:stream";
import { prisma } from "@/lib/prisma";
import { toCsv } from "@/lib/csv/csv-cell";
import {
  MAX_REPORT_PDF_BYTES,
  renderReportPdf,
} from "@/lib/reports/render-report-pdf";
import {
  photoSourceFetchUrl,
  resolvePhotoSource,
} from "@/lib/reports/inspection-photos-to-images";
import { generateInvoicePDF } from "@/lib/invoices/pdf-generator";
import { formatDate, formatDateTime, formatMoney, type Country } from "@/lib/locale/format";
import { listCommsEvents } from "@/lib/jobs/comms-chain";

export const MAX_PACK_PHOTOS = 300;
export const MAX_PACK_READINGS = 2000;

// ── Pure parts (tested directly) ─────────────────────────────────────────────

/** A safe, readable file name part. */
export function slug(text: string | null | undefined, max = 40): string {
  const s = (text ?? "")
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/[\s_]+/g, "-")
    .toLowerCase()
    .slice(0, max)
    .replace(/-+$/g, "");
  return s || "photo";
}

export interface PackPhoto {
  id: string;
  url: string;
  mimeType: string | null;
  location: string | null;
  description: string | null;
  photoStage: string | null;
  timestamp: Date;
}

export function photoCaption(p: PackPhoto): string {
  return [p.location, p.description].map((v) => (v ?? "").trim()).filter(Boolean).join(" – ");
}

export function photoFileName(p: PackPhoto, index: number): string {
  const ext = ((p.mimeType ?? "image/jpeg").split("/")[1] ?? "jpg").replace("jpeg", "jpg");
  const n = String(index + 1).padStart(3, "0");
  return `photos/${n}-${slug(photoCaption(p) || p.location || "photo")}.${ext}`;
}

export function photoCaptionsCsv(
  photos: PackPhoto[],
  files: (string | null)[],
  country: Country,
): string {
  return toCsv([
    ["File", "Room or area", "What it shows", "Stage", "Taken"],
    ...photos.map((p, i) => [
      files[i] ? files[i]!.replace(/^photos\//, "") : "(could not be included)",
      p.location ?? "",
      p.description ?? "",
      (p.photoStage ?? "").replace(/_/g, " ").toLowerCase(),
      formatDate(p.timestamp, country),
    ]),
  ]);
}

export interface PackReading {
  location: string;
  affectedArea: string | null;
  surfaceType: string;
  depth: string;
  moistureLevel: number;
  unit: string | null;
  deviceVendor: string | null;
  deviceModel: string | null;
  isBaseline: boolean;
  recordedAt: Date;
}

const UNIT_LABEL: Record<string, string> = {
  PERCENT_MC: "% moisture content",
  WME: "WME",
  RH: "% RH",
  CELSIUS: "°C",
};

export function readingsCsv(readings: PackReading[], country: Country): string {
  return toCsv([
    ["Recorded", "Room or area", "Spot", "Material", "Depth", "Reading", "Unit", "Meter", "Baseline (dry reference)"],
    ...readings.map((r) => [
      formatDate(r.recordedAt, country),
      r.location,
      r.affectedArea ?? "",
      r.surfaceType,
      r.depth,
      r.moistureLevel,
      r.unit ? UNIT_LABEL[r.unit] ?? r.unit : "",
      [r.deviceVendor, r.deviceModel].filter(Boolean).join(" "),
      r.isBaseline ? "Yes" : "",
    ]),
  ]);
}

export interface PackCommsEvent {
  kind: string;
  channel: string;
  actorKind: string;
  summary: string;
  contentSha256: string | null;
  occurredAt: Date;
}

const COMMS_KIND_LABEL: Record<string, string> = {
  INTRO_AND_AUTHORITY_SENT: "Introduction and authority form sent",
  AUTHORITY_FORM_SENT: "Authority form sent",
  AUTHORITY_FORM_VIEWED: "Authority form opened",
  AUTHORITY_FORM_SIGNED: "Authority form signed",
  REMINDER_SENT: "Reminder sent",
  DEPOSIT_PAID: "Deposit paid",
  READY_TO_BOOK: "Ready to book",
  BOOKING_OVERRIDE: "Booked before all conditions were met (reason recorded)",
  BOOKING_CONFIRMED: "Booking confirmed",
  REPORT_RELEASED: "Report released",
};

const COMMS_CHANNEL_LABEL: Record<string, string> = {
  EMAIL: "Email",
  PORTAL: "Client portal",
  SYSTEM: "System",
  IN_APP: "In the app",
};

const COMMS_ACTOR_LABEL: Record<string, string> = {
  client: "You",
  staff: "Our staff",
  system: "Automatic",
};

/**
 * The job's communication record, oldest first. The UTC timestamp and the
 * SHA-256 let anyone check a copy of what was sent against this record.
 */
export function communicationRecordCsv(
  events: PackCommsEvent[],
  country: Country,
  timezone?: string | null,
): string {
  return toCsv([
    ["When", "When (UTC)", "What happened", "How", "Who", "Details", "SHA-256 of what was sent"],
    ...events.map((e) => [
      formatDateTime(e.occurredAt, country, timezone),
      e.occurredAt.toISOString(),
      COMMS_KIND_LABEL[e.kind] ?? e.kind,
      COMMS_CHANNEL_LABEL[e.channel] ?? e.channel,
      COMMS_ACTOR_LABEL[e.actorKind] ?? e.actorKind,
      e.summary,
      e.contentSha256 ?? "",
    ]),
  ]);
}

export interface PackScopeLine {
  category: string | null;
  description: string;
  qty: number;
  unit: string | null;
  subtotal: number | null; // dollars, ex GST
}

export function scopeCsv(lines: PackScopeLine[], country: Country): string {
  return toCsv([
    ["Category", "Work", "Quantity", "Unit", "Amount (ex GST)"],
    ...lines.map((l) => [
      l.category ?? "",
      l.description,
      l.qty,
      l.unit ?? "",
      l.subtotal === null ? "" : formatMoney(Math.round(l.subtotal * 100), country),
    ]),
  ]);
}

export interface CoverFacts {
  businessName: string;
  businessPhone: string | null;
  businessEmail: string | null;
  clientName: string;
  propertyAddress: string;
  jobNumber: string;
  insurerName: string | null;
  claimNumber: string | null;
  invoices: { invoiceNumber: string; totalCents: number; amountPaidCents: number; amountDueCents: number }[];
  hasReport: boolean;
  photoCount: number;
  readingCount: number;
  scopeLineCount: number;
  commsEventCount?: number;
}

/** The cover page, as lines of plain English for the client. */
export function coverLines(f: CoverFacts, country: Country, today: Date): string[] {
  const lines: string[] = [
    `Your claim pack from ${f.businessName}`,
    "",
    `Prepared for ${f.clientName}, ${f.propertyAddress}`,
    `Job ${f.jobNumber}. Prepared on ${formatDate(today, country)}.`,
    "",
    "What this is",
    `This pack holds the records of the work ${f.businessName} did at your property, so you can claim`,
    "from your own insurer. Send the whole folder, or the parts your insurer asks for.",
    "",
  ];
  if (f.insurerName || f.claimNumber) {
    lines.push(
      `Your insurer: ${f.insurerName ?? "not recorded"}. Your claim number: ${f.claimNumber ?? "not recorded"}.`,
      "",
    );
  }
  lines.push("What is inside");
  if (f.hasReport) lines.push("- report.pdf: what happened, what we found, and what we did.");
  if (f.invoices.length > 0) {
    lines.push("- invoices: our invoices to you, showing what you have paid.");
  }
  if (f.photoCount > 0) {
    lines.push(`- photos: ${f.photoCount} photos, numbered, with what each shows in captions.csv.`);
  }
  if (f.readingCount > 0) {
    lines.push(`- moisture-readings.csv: ${f.readingCount} moisture readings taken while drying.`);
  }
  if (f.scopeLineCount > 0) {
    lines.push("- scope-of-works.csv: each item of work you approved, with its amount.");
  }
  if ((f.commsEventCount ?? 0) > 0) {
    lines.push(
      `- communication-record.csv: ${f.commsEventCount} dated records of what we sent you and when,`,
      "  from the first email to the report. Each sent item has a fingerprint (SHA-256) that proves it is unchanged.",
    );
  }
  lines.push("");
  if (f.invoices.length > 0) {
    lines.push("Your invoices");
    for (const inv of f.invoices) {
      lines.push(
        `- ${inv.invoiceNumber}: ${formatMoney(inv.totalCents, country)} total, ` +
          `${formatMoney(inv.amountPaidCents, country)} paid, ${formatMoney(inv.amountDueCents, country)} still due.`,
      );
    }
    lines.push("");
  }
  lines.push(
    "Questions",
    `If your insurer asks for anything else, contact ${f.businessName}` +
      [f.businessPhone, f.businessEmail].filter(Boolean).map((v) => ` on ${v}`).join(" or") +
      ".",
  );
  return lines;
}

async function coverPdf(lines: string[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const headings = new Set(["What this is", "What is inside", "Your invoices", "Questions"]);
  let page = doc.addPage([595.28, 841.89]); // A4
  let y = 790;
  for (const [i, raw] of lines.entries()) {
    // Standard fonts are WinAnsi only: keep the text printable.
    const text = raw.replace(/[^\x20-\x7E\u00A0-\u00FF–—’“”•]/g, "");
    const isTitle = i === 0;
    const isHead = headings.has(text);
    const size = isTitle ? 18 : isHead ? 12 : 10;
    if (y < 60) {
      page = doc.addPage([595.28, 841.89]);
      y = 790;
    }
    page.drawText(text, {
      x: 50,
      y,
      size,
      font: isTitle || isHead ? bold : font,
      color: rgb(0.1, 0.12, 0.16),
    });
    y -= text === "" ? 8 : size + 6;
  }
  return doc.save();
}

// ── Builder ──────────────────────────────────────────────────────────────────

export interface ClaimPackResult {
  buffer: Buffer;
  fileName: string;
  missing: string[];
}

export async function buildClientClaimPack(
  inspectionId: string,
  country: Country,
): Promise<ClaimPackResult> {
  const inspection = await prisma.inspection.findUnique({
    where: { id: inspectionId },
    select: {
      id: true,
      inspectionNumber: true,
      propertyAddress: true,
      reportId: true,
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
      report: {
        select: {
          clientName: true,
          insurerName: true,
          claimReferenceNumber: true,
          client: { select: { name: true } },
        },
      },
      photos: {
        select: {
          id: true,
          url: true,
          mimeType: true,
          location: true,
          description: true,
          photoStage: true,
          timestamp: true,
        },
        orderBy: { timestamp: "asc" },
        take: MAX_PACK_PHOTOS,
      },
      moistureReadings: {
        where: { invalidatedAt: null },
        select: {
          location: true,
          affectedArea: true,
          surfaceType: true,
          depth: true,
          moistureLevel: true,
          unit: true,
          deviceVendor: true,
          deviceModel: true,
          isBaseline: true,
          recordedAt: true,
        },
        orderBy: { recordedAt: "asc" },
        take: MAX_PACK_READINGS,
      },
    },
  });
  if (!inspection) throw new Error(`Inspection ${inspectionId} not found`);

  const missing: string[] = [];
  const archive = createZipArchive({ zlib: { level: 9 } });
  const sink = new PassThrough();
  const chunks: Buffer[] = [];
  sink.on("data", (c) => chunks.push(Buffer.from(c)));
  const finished = new Promise<void>((resolve, reject) => {
    sink.on("end", () => resolve());
    sink.on("error", reject);
    archive.on("error", reject);
  });
  archive.pipe(sink);

  // report.pdf
  let hasReport = false;
  if (inspection.reportId) {
    try {
      const rendered = await renderReportPdf(inspection.reportId, {});
      if (rendered.ok) {
        archive.append(Buffer.from(rendered.bytes), { name: "report.pdf" });
        hasReport = true;
      } else {
        missing.push(
          rendered.reason === "too-large"
            ? `The report is larger than ${Math.round(MAX_REPORT_PDF_BYTES / 1024 / 1024)} MB; download it from the Reports page.`
            : "The report for this job was not found.",
        );
      }
    } catch (err) {
      console.error("[Claim pack] report render failed", { inspectionId, err });
      missing.push("The report could not be produced. Download it from the Reports page.");
    }
  }

  // invoices/<number>.pdf — issued invoices only; drafts never leave.
  const business = {
    businessName: inspection.user.businessName || inspection.user.name || "Your restorer",
    businessAddress: inspection.user.businessAddress,
    businessLogo: inspection.user.businessLogo,
    businessABN: inspection.user.businessABN,
    businessPhone: inspection.user.businessPhone,
    businessEmail: inspection.user.businessEmail || inspection.user.email,
  };
  const invoices = inspection.reportId
    ? await prisma.invoice.findMany({
        where: {
          reportId: inspection.reportId,
          status: { notIn: ["DRAFT", "CANCELLED"] },
        },
        orderBy: { invoiceDate: "asc" },
        take: 20,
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
            select: { id: true, paymentDate: true, amount: true, paymentMethod: true, reference: true },
          },
        },
      })
    : [];
  for (const invoice of invoices) {
    try {
      const bytes = await generateInvoicePDF({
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
        businessInfo: business,
      });
      archive.append(Buffer.from(bytes), {
        name: `invoices/${slug(invoice.invoiceNumber, 60)}.pdf`,
      });
    } catch (err) {
      console.error("[Claim pack] invoice render failed", { invoiceId: invoice.id, err });
      missing.push(`Invoice ${invoice.invoiceNumber} could not be produced; download it from Invoices.`);
    }
  }

  // photos, numbered, with captions.csv
  const files: (string | null)[] = [];
  for (const [i, photo] of inspection.photos.entries()) {
    const source = resolvePhotoSource(photo.url?.trim() ?? "", { inspectionId });
    if (source.kind === "refused") {
      files.push(null);
      continue;
    }
    try {
      const res = await fetch(await photoSourceFetchUrl(source));
      if (!res.ok) {
        files.push(null);
        continue;
      }
      const name = photoFileName(photo, i);
      archive.append(Buffer.from(await res.arrayBuffer()), { name });
      files.push(name);
    } catch {
      files.push(null);
    }
  }
  if (inspection.photos.length > 0) {
    archive.append(photoCaptionsCsv(inspection.photos, files, country), {
      name: "photos/captions.csv",
    });
    const skipped = files.filter((f) => f === null).length;
    if (skipped > 0) missing.push(`${skipped} photo(s) could not be included.`);
  }

  // moisture-readings.csv
  if (inspection.moistureReadings.length > 0) {
    archive.append(readingsCsv(inspection.moistureReadings, country), {
      name: "moisture-readings.csv",
    });
  }

  // scope-of-works.csv — the quote the client accepted.
  const estimate = inspection.reportId
    ? await prisma.estimate.findFirst({
        where: { reportId: inspection.reportId, status: { in: ["APPROVED", "LOCKED"] } },
        orderBy: { version: "desc" },
        select: {
          lineItems: {
            orderBy: { displayOrder: "asc" },
            take: 500,
            select: { category: true, description: true, qty: true, unit: true, subtotal: true },
          },
        },
      })
    : null;
  const scope = estimate?.lineItems ?? [];
  if (scope.length > 0) {
    archive.append(scopeCsv(scope, country), { name: "scope-of-works.csv" });
  }

  // communication-record.csv — the chain of custody, read only for this job.
  let commsEvents: Awaited<ReturnType<typeof listCommsEvents>> = [];
  if (inspection.reportId) {
    try {
      commsEvents = await listCommsEvents(inspection.reportId);
    } catch (err) {
      console.error("[Claim pack] communication record failed", { inspectionId, err });
      missing.push("The communication record could not be included.");
    }
  }
  if (commsEvents.length > 0) {
    archive.append(communicationRecordCsv(commsEvents, country), {
      name: "communication-record.csv",
    });
  }

  // 00-Read-me-first.pdf
  const lines = coverLines(
    {
      businessName: business.businessName,
      businessPhone: business.businessPhone,
      businessEmail: business.businessEmail,
      clientName: inspection.report?.client?.name ?? inspection.report?.clientName ?? "you",
      propertyAddress: inspection.propertyAddress,
      jobNumber: inspection.inspectionNumber,
      insurerName: inspection.report?.insurerName ?? null,
      claimNumber: inspection.report?.claimReferenceNumber ?? null,
      invoices: invoices.map((i) => ({
        invoiceNumber: i.invoiceNumber,
        totalCents: i.totalIncGST,
        amountPaidCents: i.amountPaid,
        amountDueCents: i.amountDue,
      })),
      hasReport,
      photoCount: files.filter(Boolean).length,
      readingCount: inspection.moistureReadings.length,
      scopeLineCount: scope.length,
      commsEventCount: commsEvents.length,
    },
    country,
    new Date(),
  );
  if (missing.length > 0) lines.push("", "Not included", ...missing.map((m) => `- ${m}`));
  archive.append(Buffer.from(await coverPdf(lines)), { name: "00-Read-me-first.pdf" });

  await archive.finalize();
  await finished;
  return {
    buffer: Buffer.concat(chunks),
    fileName: `Claim pack ${slug(inspection.inspectionNumber, 30)}.zip`,
    missing,
  };
}
