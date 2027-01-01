/**
 * One owner for creating an authority-form instance on a job (report).
 *
 * Used by POST /api/reports/:id/authority-forms (staff, after its own access
 * check) and by the automatic send on job creation. Business details come from
 * the acting user, or from the organisation owner when the actor is a manager
 * or technician (unchanged from the route's original rule).
 */
import type { AuthoritySignatoryRole, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getOrganizationOwner } from "@/lib/organization-credits";
import { resolveClientSignatoryEmail } from "@/lib/contact-email";

const BUSINESS_SELECT = {
  businessName: true,
  businessLogo: true,
  businessABN: true,
  businessPhone: true,
  businessEmail: true,
  businessAddress: true,
} as const;

/** The report fields this needs; a caller that already read them passes them in. */
export interface ReportForAuthorityForm {
  clientName: string;
  propertyAddress: string;
  technicianFieldReport: string | null;
  incidentDate: Date | null;
  clientContactDetails: string | null;
  client: { email: string | null } | null;
  user: {
    businessName: string | null;
    businessLogo: string | null;
    businessABN: string | null;
    businessPhone: string | null;
    businessEmail: string | null;
    businessAddress: string | null;
  } | null;
}

export type CreateAuthorityFormResult =
  | { ok: true; instanceId: string; clientSignatureId: string | null }
  | { ok: false; reason: "NOT_FOUND" | "FORBIDDEN" };

export async function createAuthorityFormForReport(args: {
  reportId: string;
  templateId: string;
  actingUserId: string;
  authorityDescription?: string | null;
  signatoryRoles?: readonly string[] | null;
  ratesSummary?: Prisma.InputJsonValue | null;
  report?: ReportForAuthorityForm;
}): Promise<CreateAuthorityFormResult> {
  const report =
    args.report ??
    (await prisma.report.findUnique({
      where: { id: args.reportId },
      select: {
        clientName: true,
        propertyAddress: true,
        technicianFieldReport: true,
        incidentDate: true,
        clientContactDetails: true,
        client: { select: { email: true } },
        user: { select: BUSINESS_SELECT },
      },
    }));
  if (!report) return { ok: false, reason: "NOT_FOUND" };

  // RA-8067: the actor's role from the database, never a cookie. A user row
  // that no longer exists creates nothing.
  let business = report.user;
  const caller = await prisma.user.findUnique({
    where: { id: args.actingUserId },
    select: { role: true },
  });
  if (!caller) return { ok: false, reason: "FORBIDDEN" };
  if (caller.role === "MANAGER" || caller.role === "USER") {
    const ownerId = await getOrganizationOwner(args.actingUserId);
    if (ownerId) {
      const owner = await prisma.user.findUnique({
        where: { id: ownerId },
        select: BUSINESS_SELECT,
      });
      if (owner) business = owner;
    }
  }

  const incidentBrief = report.technicianFieldReport
    ? report.technicianFieldReport.substring(0, 300) +
      (report.technicianFieldReport.length > 300 ? "..." : "")
    : null;

  const instance = await prisma.authorityFormInstance.create({
    data: {
      templateId: args.templateId,
      reportId: args.reportId,
      companyName: business?.businessName || "",
      companyLogo: business?.businessLogo || null,
      companyABN: business?.businessABN || null,
      companyPhone: business?.businessPhone || null,
      companyEmail: business?.businessEmail || null,
      companyAddress: business?.businessAddress || null,
      companyWebsite: business?.businessEmail
        ? `www.${business.businessEmail.split("@")[1]}`
        : null,
      clientName: report.clientName,
      clientAddress: report.propertyAddress,
      incidentBrief,
      incidentDate: report.incidentDate,
      authorityDescription:
        args.authorityDescription ||
        "As per inspection report and scope of works",
      status: "DRAFT",
      ...(args.ratesSummary != null ? { ratesSummary: args.ratesSummary } : {}),
    },
    include: { template: { select: { id: true } } },
  });

  // RA-8960: one address for the client signatory, the whole address, from
  // the linked client record first and the free-text line second.
  const clientSignatoryEmail = resolveClientSignatoryEmail({
    clientEmail: report.client?.email,
    clientContactDetails: report.clientContactDetails,
  });

  if (args.signatoryRoles && args.signatoryRoles.length > 0) {
    // Several named signatories (staff choice): their slots, no client id
    // returned (the automatic send never takes this path).
    await prisma.authorityFormSignature.createMany({
      data: args.signatoryRoles.map((role) => ({
        instanceId: instance.id,
        signatoryName: role === "CLIENT" ? report.clientName : "",
        signatoryRole: role as AuthoritySignatoryRole,
        signatoryEmail: role === "CLIENT" ? clientSignatoryEmail : null,
      })),
    });
    return { ok: true, instanceId: instance.id, clientSignatureId: null };
  }
  // Default: one client signatory.
  const clientSlot = await prisma.authorityFormSignature.create({
    data: {
      instanceId: instance.id,
      signatoryName: report.clientName,
      signatoryRole: "CLIENT",
      signatoryEmail: clientSignatoryEmail,
    },
    select: { id: true },
  });
  return { ok: true, instanceId: instance.id, clientSignatureId: clientSlot?.id ?? null };
}
