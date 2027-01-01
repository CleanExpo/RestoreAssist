import { refuseUnavailableClaimWriter } from "@/lib/claims/writer-guard";
import {
  chargeDeferredReport,
  deferredReportRefusal,
  reportLimitResponseBody,
} from "@/lib/report-limits";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { resolveStateInfo } from "@/lib/state-detection";
import { getLatestAIIntegration, callAIProvider } from "@/lib/ai-provider";
import { applyRateLimit } from "@/lib/rate-limiter";
import { resolveReportProvider } from "./provider";
import {
  resolveWorkspaceAiKey,
  NoWorkspaceKeyError,
} from "@/lib/ai/resolve-workspace-ai-key";
import { resolveOwnEmbeddingKey } from "@/lib/ai/own-embedding-key";
import { OPTIMISED_AI_KEY_REQUIRED_BODY } from "@/lib/signup-pricing-honesty";
import {
  extractMaterialsFromReport,
} from "@/lib/reports/extract-report-data";
import { buildInspectionReportPrompt } from "@/lib/reports/generate-report-ai";
import { buildStructuredBasicReport } from "@/lib/reports/build-structured-report";
import { expandContext } from "@/lib/knowledge";
import { apiError, fromException } from "@/lib/api-errors";
import {
  guardStandardOutput,
  appendCopyrightGroundingInstruction,
} from "@/lib/standards/copyright-guard";
import { localiseForAUNZ } from "@/lib/anz/localisation";
import type { ChunkResult } from "@/lib/rag/retrieve";
import { planDrying } from "@/lib/restoration/equipment-planner";
import {
  deriveMouldActive,
  powerAssessmentFromInspection,
  resolvePowerAssessment,
} from "@/lib/restoration/plan-inputs";
import { requiredPpe, summarisePpe } from "@/lib/restoration/ppe-requirements";
import { deriveHazardProfile } from "@/lib/reports/build-structured-report";
import { claimRecommendations } from "@/lib/restoration/claim-recommendations";
import {
  AI_OWNERSHIP_PROMPT_INSTRUCTION,
  aiDraftResetOnGenerate,
} from "@/lib/reports/ai-ownership";
import { isClaimSketchExportEligible } from "@/lib/reports/claim-sketch-floors";
import {
  WORKSPACE_OWNER_SELECT,
  workspaceBusiness,
} from "@/lib/reports/workspace-business";
import { hasActiveSubscription } from "@/lib/billing/subscription-gate";
import { resolveReportPricing } from "@/lib/pricing/report-pricing";
import {
  hasStoredEquipment,
  type StoredEquipmentSelections,
} from "@/lib/reports/stored-equipment-pricing";
import { requirePaidBasePlan } from "@/lib/billing/paid-base-plan";
import { moneySafe } from "@/lib/auth/redact-money";

// POST - Generate complete professional inspection report with all 13 sections
export async function POST(request: NextRequest) {
  // Whose report limit a refused charge names, for the 402 in the catch.
  let chargedUserId: string | null = null;
  try {
    const session = await getServerSession(authOptions);

    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    // RA-1329 — tightened from 10/15min (=40/hr) to 5/hour to match
    // sibling /reports/[id]/generate-detailed (tightened under RA-1272
    // for the same reason). Each call is a full 13-section report =
    // multi-thousand Claude tokens ≈ AUD 0.30-1.50. Old limit let a
    // compromised session burn AUD 12-60/hr on a single account.
    const rateLimited = await applyRateLimit(request, {
      windowMs: 60 * 60 * 1000, // 1 hour
      maxRequests: 5,
      prefix: "gen-inspection",
      key: session.user.id,
      failClosedOnUpstashError: true, // RA-6940 — fail closed on limiter-store outage
    });
    if (rateLimited) return rateLimited;

    const user = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: {
        id: true,
        name: true,
        email: true,
        businessName: true,
        businessAddress: true,
        businessLogo: true,
        businessABN: true,
        businessPhone: true,
        businessEmail: true,
        subscriptionStatus: true,
        pricingConfig: true,
        // RA-7727: the header names the workspace owner's business.
        ...WORKSPACE_OWNER_SELECT,
      },
    });

    if (!user) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "User not found",
        status: 404,
      });
    }

    // Subscription gate — CANCELED/PAST_DUE users must not run AI generation
    if (!(await hasActiveSubscription(session.user.id))) {
      return NextResponse.json(
        {
          error: "Active subscription required to generate reports",
          upgradeRequired: true,
        },
        { status: 402 },
      );
    }

    // L-2: trial keeps Basic. Default to basic so callers that omit
    // reportType (older clients, RA-7601 platform-key tests) are not
    // 402'd as Enhanced. UI that wants Enhanced / Optimised sends it.
    const { reportId, reportType = "basic" } = await request.json();

    if (reportType !== "basic") {
      const paidGate = await requirePaidBasePlan(request, session.user.id);
      if (paidGate) return paidGate;
    }

    if (!reportId) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Report ID is required",
        status: 400,
      });
    }

    // Get the complete report with all data, including client information.
    // RA-7003 artifact bridge: capture lives on the Inspection side (sketches,
    // photos, evidence, manifest) and on AuthorityFormInstance; generation
    // previously read only Report scalars + client, so none of it ever
    // reached the deliverable.
    const report = await prisma.report.findUnique({
      where: { id: reportId, ...(await ownRecords(user.id)) },
      include: {
        client: {
          select: {
            company: true,
            name: true,
          },
        },
        inspection: {
          select: {
            claimType: true,
            propertyCountry: true,
            contentsManifestDraft: true,
            powerCircuits: true,
            powerCircuitRatingA: true,
            powerDeratePct: true,
            claimSketches: {
              select: {
                floorNumber: true,
                floorLabel: true,
                renderedPngUrl: true,
                sketchData: true,
                underlayReferences: {
                  select: { verifiedAt: true, verificationJson: true },
                  orderBy: { createdAt: "desc" },
                  take: 1,
                },
                inspection: {
                  select: {
                    sketchUnderlayReferences: {
                      select: {
                        floorNumber: true,
                        verifiedAt: true,
                        verificationJson: true,
                      },
                    },
                  },
                },
              },
              orderBy: { floorNumber: "asc" },
            },
            photos: {
              select: {
                url: true,
                thumbnailUrl: true,
                description: true,
                location: true,
                roomType: true,
                photoStage: true,
              },
              orderBy: { timestamp: "asc" },
              take: 100,
            },
          },
        },
        authorityForms: {
          where: { status: "COMPLETED" },
          select: {
            id: true,
            pdfUrl: true,
            completedAt: true,
            authorityDescription: true,
            template: { select: { name: true, code: true } },
          },
        },
      },
    });

    if (!report) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Report not found",
        status: 404,
      });
    }

    // RA-8899: the inspection report prompt is water-only.
    const claimWriterRefusal = refuseUnavailableClaimWriter(
      request,
      "reports/generate-inspection-report",
      {
        hazardType: report.hazardType,
        claimType: report.inspection?.claimType,
      },
    );
    if (claimWriterRefusal) return claimWriterRefusal;

    // Founder rulings R9 and R10 (21/12/2026): a job's shell report is charged
    // when its report is first generated. Refuse early, before any work, when
    // the account has no report left; the atomic charge is at the save below.
    chargedUserId = user.id;
    const owed = report.reportChargePending
      ? await deferredReportRefusal(report.reportChargePending, user.id)
      : null;
    if (owed) {
      return NextResponse.json(
        {
          error: owed.reason,
          code: owed.code,
          payRoute: owed.payRoute,
          upgradeRequired: true,
        },
        { status: 402 },
      );
    }

    // Parse all stored data
    const analysis = report.technicianReportAnalysis
      ? JSON.parse(report.technicianReportAnalysis)
      : null;
    const tier1 = report.tier1Responses
      ? JSON.parse(report.tier1Responses)
      : null;
    const tier2 = report.tier2Responses
      ? JSON.parse(report.tier2Responses)
      : null;
    const tier3 = report.tier3Responses
      ? JSON.parse(report.tier3Responses)
      : null;
    const psychrometricAssessment = report.psychrometricAssessment
      ? JSON.parse(report.psychrometricAssessment)
      : null;
    const scopeAreas = report.scopeAreas ? JSON.parse(report.scopeAreas) : null;
    // RA-8281 B1 round 13: the stored value is passed on as it is. Only
    // stored-equipment-pricing.ts parses it or reads inside it.
    const equipmentSelection: StoredEquipmentSelections =
      report.equipmentSelection;
    // RA-8281 B1 class fix: stored equipment is priced from the report
    // business's CURRENT price list, never from the rate cached on each
    // selection. A business that cannot be confirmed gets no price list, so
    // every equipment rate reads "Rate not set" rather than a figure.
    let equipmentPricingConfig: unknown = null;
    if (hasStoredEquipment(equipmentSelection)) {
      const reportPricing = await resolveReportPricing(
        user.id,
        user.pricingConfig,
        report.createdAt,
      );
      equipmentPricingConfig = reportPricing.ok
        ? reportPricing.pricingConfig
        : null;
    }

    // Positive NZ country wins over postcode: AU/NZ postcodes overlap, so a
    // New Zealand job must not resolve to an Australian state (RA-7361).
    const stateInfo = resolveStateInfo({
      postcode: report.propertyPostcode,
      country: report.inspection?.propertyCountry,
    });

    // Get NIR data from Report model (stored in moistureReadings field as JSON)
    let inspectionData = null;
    try {
      // Parse NIR data from Report.moistureReadings JSON field
      if (report.moistureReadings) {
        const nirData = JSON.parse(report.moistureReadings);

        inspectionData = {
          moistureReadings: nirData.moistureReadings || [],
          affectedAreas: nirData.affectedAreas || [],
          scopeItems: nirData.scopeItems || [],
          photos: nirData.photos || [],
          environmentalData: null, // Not stored in NIR data, will use psychrometric fallback
          classifications: [],
          // RA-7003: previously hard-zeroed even when the NIR blob carried
          // estimates, so real captured costs never reached the report.
          costEstimates: nirData.costEstimates || [],
        };
      }
    } catch {
      // Continue without NIR data - report generation will use other Report model data
      inspectionData = null;
    }

    // RA-7003 artifact bridge: linked-Inspection photos merge with NIR-blob
    // photos (dedup by URL), and floor plans / signed authority forms /
    // contents manifest become first-class report inputs for every depth.
    const inspectionPhotos = (report.inspection?.photos ?? []).map((p) => ({
      url: p.url,
      thumbnailUrl: p.thumbnailUrl,
      description: p.description,
      location: p.location ?? p.roomType,
      stage: p.photoStage,
    }));
    if (inspectionPhotos.length > 0) {
      inspectionData = inspectionData ?? {
        moistureReadings: [],
        affectedAreas: [],
        scopeItems: [],
        photos: [],
        environmentalData: null,
        classifications: [],
        costEstimates: [],
      };
      const seenUrls = new Set(
        (inspectionData.photos as Array<{ url?: string }>).map((p) => p.url),
      );
      inspectionData.photos.push(
        ...inspectionPhotos.filter((p) => !seenUrls.has(p.url)),
      );
    }

    const floorPlans = [
      ...(report.inspection?.claimSketches ?? [])
        .filter(isClaimSketchExportEligible)
        .map((s) => ({
          floorNumber: s.floorNumber,
          floorLabel: s.floorLabel,
          imageUrl: s.renderedPngUrl,
          source: "sketch" as const,
        })),
    ];

    const signedAuthorityForms = (report.authorityForms ?? []).map((f) => ({
      id: f.id,
      name: f.template?.name ?? f.template?.code ?? "Authority form",
      description: f.authorityDescription,
      pdfUrl: f.pdfUrl,
      completedAt: f.completedAt,
    }));

    let contentsManifest: unknown = null;
    try {
      contentsManifest = report.inspection?.contentsManifestDraft
        ? JSON.parse(report.inspection.contentsManifestDraft)
        : null;
    } catch {
      contentsManifest = null;
    }

    // RA-7005: resolve the power assessment (captured or assumed) + mould flag
    // once, so both the structured builder and the AI prompt use the same
    // safety inputs.
    // Both derivations are shared with the Margot co-pilot's recommend_method
    // tool (lib/restoration/plan-inputs.ts). A surface that decides mouldActive
    // differently from this one will contradict this report on the same job.
    const powerAssessment = powerAssessmentFromInspection(report.inspection);
    const mouldActive = deriveMouldActive({
      biologicalMouldDetected: (report as any).biologicalMouldDetected,
      biologicalMouldCategory: (report as any).biologicalMouldCategory,
      hazardType: report.hazardType,
      hazards: tier1?.T1_Q7_hazards,
      technicianFieldReport: (report as any).technicianFieldReport,
      tier1,
    });

    // For basic and enhanced reports, use structured data directly from Report model (no AI - ensures 100% accurate data)
    if (reportType === "basic" || reportType === "enhanced") {
      // Build structured data directly from actual Report model data - NO AI, ensures all real data is used
      const structuredReportData = buildStructuredBasicReport({
        report,
        analysis,
        stateInfo,
        psychrometricAssessment,
        scopeAreas,
        equipmentSelection,
        pricingConfig: equipmentPricingConfig,
        inspectionData,
        floorPlans,
        signedAuthorityForms,
        contentsManifest,
        powerAssessment,
        mouldActive,
        tier1,
        tier2,
        tier3,
        businessInfo: workspaceBusiness(user),
      });

      // Save the structured report as JSON, taking a job shell's first-report
      // charge in the same transaction (R10).
      const structuredWrite = {
        where: { id: reportId },
        data: {
          detailedReport: JSON.stringify(structuredReportData),
          reportDepthLevel: reportType === "basic" ? "Basic" : "Enhanced",
          status: "PENDING" as const,
          ...aiDraftResetOnGenerate(),
        },
      };
      if (report.reportChargePending) {
        await prisma.$transaction(async (tx) => {
          await chargeDeferredReport(report.id, user.id, tx);
          await tx.report.update(structuredWrite);
        });
      } else {
        await prisma.report.update(structuredWrite);
      }

      return NextResponse.json({
        report: {
          id: reportId,
          // RA-8494: the structured report carries priced equipment lines.
          structuredData: await moneySafe(session, structuredReportData),
        },
        message: `${reportType === "basic" ? "Basic" : "Enhanced"} inspection report generated successfully`,
      });
    }

    // Everything from here spends an AI key. Basic and Enhanced have returned.

    // Resolve AI provider — new ProviderConnection store (BYOK) takes priority
    // over the legacy Integration store, so clients who installed a key via
    // Settings → AI Providers are always routed to the provider they chose.

    // Step 1: check the new BYOK store (ProviderConnection) — same store the
    //         setup gate (byokKeysCheck) validates, so a client who passes the
    //         gate will also pass here.
    let aiIntegration = await resolveReportProvider(user.id);

    // Step 2: fall back to the legacy Integration store (old BYOK path)
    if (!aiIntegration) {
      aiIntegration = await getLatestAIIntegration(user.id);
    }

    // Step 3 (RA-6932 P0 / RA-8908): neither BYOK store yields a key. The
    //         workspace's own Anthropic key is tried once more. There is no
    //         platform fallback, trials included: anyone else gets a hard 402.
    let anthropicApiKey: string;
    if (!aiIntegration) {
      try {
        anthropicApiKey = (await resolveWorkspaceAiKey(user.id, "ANTHROPIC"))
          .apiKey;
        aiIntegration = {
          id: "workspace-anthropic",
          name: "Anthropic Claude (Workspace Key)",
          apiKey: anthropicApiKey,
          provider: "anthropic" as const,
        };
      } catch (error: unknown) {
        if (error instanceof NoWorkspaceKeyError) {
          return apiError(request, {
            code: "PAYMENT_REQUIRED",
            message: OPTIMISED_AI_KEY_REQUIRED_BODY,
            status: 402,
          });
        }
        // RA-786: do not leak error.message to clients
        console.error(
          "Generate-inspection-report: no working AI provider key:",
          error,
        );
        return apiError(request, {
          code: "VALIDATION",
          message: OPTIMISED_AI_KEY_REQUIRED_BODY,
          status: 400,
        });
      }
    } else {
      anthropicApiKey = aiIntegration.apiKey;
    }

    // Standards embeddings run on the business's own OpenAI key, else not at
    // all.
    const embeddingApiKey = await resolveOwnEmbeddingKey(user.id).catch(
      () => null,
    );

    // Use the API key for standards retrieval
    const standardsApiKey = anthropicApiKey;

    // STAGE 1: Retrieve relevant standards from Google Drive (IICRC Standards folder)
    let standardsContext = "";
    // RA-7000: source passages the output-side copyright guard checks the
    // generated report against (Drive-extracted sections + RAG chunk contents).
    const standardsSourceTexts: string[] = [];
    try {
      const { retrieveRelevantStandards, buildStandardsContextPrompt } =
        await import("@/lib/standards-retrieval");

      // Determine report type
      const retrievalReportType:
        | "mould"
        | "fire"
        | "commercial"
        | "water"
        | "general" =
        reportType === "mould"
          ? "mould"
          : reportType === "fire"
            ? "fire"
            : reportType === "commercial"
              ? "commercial"
              : "water";

      const retrievalQuery = {
        reportType: retrievalReportType,
        waterCategory: report.waterCategory as "1" | "2" | "3" | undefined,
        keywords: [
          report.waterCategory ? `Category ${report.waterCategory}` : "",
          report.waterClass ? `Class ${report.waterClass}` : "",
        ].filter(Boolean),
        materials: extractMaterialsFromReport(report),
        technicianNotes: report.technicianFieldReport?.substring(0, 1000) || "",
      };

      const retrievedStandards = await retrieveRelevantStandards(
        retrievalQuery,
        standardsApiKey,
      );

      // RA-6934: never degrade silently. If standards could not be grounded from
      // the IICRC Standards Drive folder, the report free-generates standards
      // content from general knowledge — surface that loudly for ops instead of
      // proceeding quietly. (The composer also fires its own alert; this records
      // it against this report/route so the ungrounded report is traceable.)
      if (retrievedStandards.degradedReason === "ai_use_policy") {
        // The permanent rule, not a fault: logged against the report, no alert.
        console.info("[generate-inspection-report] standards text not used", {
          reportId: report.id,
          degradedReason: retrievedStandards.degradedReason,
        });
      } else if (retrievedStandards.degraded) {
        const { reportError } = await import("@/lib/observability");
        reportError(
          new Error(
            `Report generated WITHOUT grounded IICRC standards (${retrievedStandards.degradedReason})`,
          ),
          {
            route: "/api/reports/generate-inspection-report",
            stage: "standards-ungrounded-report",
            reportId: report.id,
            reportType,
            degradedReason: retrievedStandards.degradedReason,
          },
        );
      }

      standardsContext = buildStandardsContextPrompt(retrievedStandards);
      for (const doc of retrievedStandards.documents) {
        if (doc.extractedContent)
          standardsSourceTexts.push(doc.extractedContent);
        standardsSourceTexts.push(...doc.relevantSections);
      }
    } catch (error: any) {
      // Retrieval threw before returning a degraded context (e.g. dynamic import
      // failure) — still never swallow silently. RA-6934.
      const { reportError } = await import("@/lib/observability");
      reportError(error, {
        route: "/api/reports/generate-inspection-report",
        stage: "standards-retrieval-threw",
        reportId: report.id,
        reportType,
      });
    }

    // STAGE 1b (RA-7000): retrieve citable chunks from the provenance-tagged
    // RAG. retrieveForCitation returns ONLY AUTHORITATIVE_STANDARD chunks — the
    // single tier a report §-citation may ground on. Best-effort: the corpus is
    // empty until the RA-6934 ingest runs, and an unreachable embedder must
    // never block report generation.
    let citationChunks: ChunkResult[] = [];
    try {
      const { retrieveForCitation, formatChunksAsContext } =
        await import("@/lib/rag/retrieve");
      const citationQuery = [
        `${reportType} damage restoration standards compliance`,
        report.waterCategory ? `Category ${report.waterCategory}` : "",
        report.waterClass ? `Class ${report.waterClass}` : "",
        ...extractMaterialsFromReport(report),
      ]
        .filter(Boolean)
        .join(" ");
      citationChunks = await retrieveForCitation(citationQuery, {
        apiKey: embeddingApiKey,
        k: 6,
      });
      if (citationChunks.length > 0) {
        standardsContext += [
          "\n\n--- CITABLE STANDARD PASSAGES (authoritative tier — cite as edition + section, e.g. AS-IICRC S500:2025 §12.5; paraphrase, never reproduce) ---\n",
          formatChunksAsContext(citationChunks),
        ].join("");
        standardsSourceTexts.push(...citationChunks.map((c) => c.content));
      }
    } catch {
      // Best-effort enrichment on top of the Drive retriever, which already
      // alerts loudly when the report is ungrounded (RA-6934).
    }

    // For optimised reports, use AI generation
    // Expand knowledge-graph context from linked Inspection (RA-624)
    let knowledgeContext = "";
    try {
      const linkedInspection = await prisma.inspection.findUnique({
        where: { reportId },
        select: { id: true },
      });
      if (linkedInspection) {
        const kgContext = await expandContext({
          inspectionId: linkedInspection.id,
          k: 3,
          includeInactive: false,
        });
        const evidenceCount = kgContext.nodes.filter(
          (n) => n.type === "EvidenceItem",
        ).length;
        const iicrcChunks = kgContext.nodes.filter(
          (n) => n.type === "IicrcChunk",
        );
        if (evidenceCount > 0 || iicrcChunks.length > 0) {
          const byClass = Object.entries(kgContext.summary.evidenceByClass)
            .map(([cls, count]) => `${cls}(${count})`)
            .join(", ");
          knowledgeContext = [
            `\n\n--- KNOWLEDGE GRAPH CONTEXT (${evidenceCount} evidence items, ${kgContext.edges.length} relationships) ---`,
            byClass ? `Evidence classes: ${byClass}` : "",
            kgContext.summary.workflowStepCount > 0
              ? `Workflow: ${kgContext.summary.workflowStepCount} steps (submission score: ${kgContext.summary.workflowSubmissionScore ?? "n/a"}%)`
              : "",
            iicrcChunks.length > 0
              ? `Relevant IICRC sections: ${iicrcChunks.map((n) => n.label).join(", ")}`
              : "",
          ]
            .filter(Boolean)
            .join("\n");
        }
      }
    } catch {
      // Knowledge graph enrichment is best-effort; never block report generation
    }

    // RA-7003: the optimised path previously discarded inspectionData and knew
    // nothing of photos, floor plans, signed authorisations, or the contents
    // manifest — the narrative claimed a documentation trail it never saw.
    // RA-7005: deterministic equipment SAFETY plan — enforces the mould
    // air-mover gate and the derated power budget so the generated report can
    // never describe an unsafe/unbuildable drying setup. Power assessment is
    // assumed (2× 20A @ 80%) until captured on site; area + mould are derived
    // from the structured inputs.
    let safetyPlanContext = "";
    try {
      const hazardProfile = deriveHazardProfile(report, tier1, mouldActive);

      // RA-7006 Gap 4: PPE + claim recommendations are hazard-derived and do
      // NOT depend on affected area — compute them unconditionally so a report
      // with no scope areas still carries the mandatory safety content. Only
      // the equipment plan (which sizes to area) is gated on areaM2 below.

      // RA-7005 Wave 4: required PPE derived from the hazard classification.
      const ppe = requiredPpe(hazardProfile);
      safetyPlanContext += [
        `\n\n--- REQUIRED PPE (RA-7005 — derived from hazard class, must appear in the report) ---`,
        summarisePpe(ppe),
        ...ppe.references.map((r) => `Ref: ${r}`),
        ...ppe.escalations.map((e) => `ESCALATION: ${e}`),
        `State the required PPE in a safety section; do not omit it.`,
      ].join("\n");

      // RA-7005 Wave 5: hazard-driven claim recommendations.
      const recommendations = claimRecommendations(hazardProfile);
      if (recommendations.length > 0) {
        safetyPlanContext += [
          `\n\n--- CLAIM RECOMMENDATIONS & CONSIDERATIONS (RA-7005 — include a Recommendations section) ---`,
          ...recommendations.map(
            (r) =>
              `[${r.severity.toUpperCase()} · ${r.category}] ${r.text} (${r.clause})`,
          ),
          `Include these in a dedicated "Recommendations & Considerations" section; escalate CAUTION items. Paraphrase and cite the clause; never reproduce standard text.`,
        ].join("\n");
      }

      const areaM2 = Array.isArray(scopeAreas)
        ? scopeAreas.reduce(
            (sum: number, a: any) =>
              sum +
              (Number(a?.length) || 0) *
                (Number(a?.width) || 0) *
                ((Number(a?.wetPercentage) || 0) / 100),
            0,
          )
        : 0;
      if (areaM2 > 0) {
        // RA-7005: the hoisted power assessment, or the assumed 2×20A budget.
        const { assessment, assumed: powerAssumed } =
          resolvePowerAssessment(powerAssessment);
        const plan = planDrying(
          { affectedAreaM2: Math.round(areaM2 * 10) / 10, mouldActive },
          assessment,
        );
        safetyPlanContext += [
          `\n\n--- EQUIPMENT & SAFETY PLAN (RA-7005 — non-negotiable) ---`,
          `Power (${powerAssumed ? `ASSUMED ${assessment.circuits}× ${assessment.circuitRatingA}A/230V — confirm on site` : `assessed on site: ${assessment.circuits}× ${assessment.circuitRatingA}A/230V`}): ${plan.budget.siteUsableA}A usable at ${plan.budget.deratePct * 100}% derate (AS/NZS 3000), ${plan.budget.perCircuitUsableA}A/circuit.`,
          ...plan.phases.map(
            (ph) =>
              `${ph.label} Equipment: ${ph.lines
                .map((l) => `${l.quantity}× ${l.kind.replace("_", " ")}`)
                .join(
                  ", ",
                )} (${ph.packing.totalA}A${ph.packing.fits ? "" : " — EXCEEDS SUPPLY"}).`,
          ),
          ...plan.advisories.map((a) => `ADVISORY: ${a}`),
          `You MUST describe drying in this sequence and NEVER place air movers over active mould. Reflect the power constraint and any sectional-mitigation advisory.`,
        ].join("\n");

        // RA-7005 Wave 3: ground the drying-sequence + equipment reasoning in
        // the S500/S520/RIA corpus (retrieveForReasoning — all provenance
        // tiers, since this is reasoning not a citation). Best-effort: an empty
        // corpus or unreachable embedder must never block generation.
        try {
          const { retrieveForReasoning, formatChunksAsContext } =
            await import("@/lib/rag/retrieve");
          const groundingQuery = [
            mouldActive
              ? "mould remediation containment sequence air movers dehumidifiers Condition 1"
              : "structural drying air movers dehumidifiers placement",
            report.waterClass ? `Class ${report.waterClass} water loss` : "",
            "psychrometric drying goals equipment",
          ]
            .filter(Boolean)
            .join(" ");
          const groundingChunks = await retrieveForReasoning(groundingQuery, {
            apiKey: embeddingApiKey,
            k: 4,
          });
          if (groundingChunks.length > 0) {
            safetyPlanContext += [
              "\n\n--- STANDARDS GROUNDING (S500/S520/RIA — apply + cite edition + section, paraphrase, never reproduce) ---\n",
              formatChunksAsContext(groundingChunks),
              "\nGround the drying-sequence and equipment reasoning above in these passages; cite the clause (e.g. AS-IICRC S500:2025 §12.5).",
            ].join("");
          }
        } catch {
          // Grounding is additive on top of the deterministic safety plan.
        }
      }
    } catch (err) {
      console.error("[generate-inspection-report] safety plan skipped:", err);
    }

    const artifactContext = [
      inspectionData?.photos?.length
        ? `\n\n--- SITE PHOTOGRAPHS ON FILE (${inspectionData.photos.length}) ---\n${inspectionData.photos
            .slice(0, 30)
            .map(
              (p: { location?: string | null; description?: string | null }) =>
                `- ${[p.location, p.description].filter(Boolean).join(": ") || "Site photograph"}`,
            )
            .join("\n")}`
        : "",
      inspectionData?.scopeItems?.length
        ? `\n\n--- CAPTURED SCOPE ITEMS (${inspectionData.scopeItems.length}) ---\n${inspectionData.scopeItems
            .slice(0, 30)
            .map(
              (s: { description?: string; quantity?: number; unit?: string }) =>
                `- ${s.description}${s.quantity ? ` (${s.quantity} ${s.unit ?? ""})` : ""}`,
            )
            .join("\n")}`
        : "",
      floorPlans.length
        ? `\n\n--- FLOOR PLANS ON FILE (${floorPlans.length}) ---\n${floorPlans
            .map((f) => `- ${f.floorLabel ?? `Floor ${f.floorNumber}`}`)
            .join(
              "\n",
            )}\nReference these in the documentation section; they are appended to the final PDF.`
        : "",
      signedAuthorityForms.length
        ? `\n\n--- SIGNED CLIENT AUTHORISATIONS (${signedAuthorityForms.length}) ---\n${signedAuthorityForms
            .map(
              (f) =>
                `- ${f.name}${f.completedAt ? ` (signed ${new Date(f.completedAt).toLocaleDateString("en-AU")})` : ""}`,
            )
            .join(
              "\n",
            )}\nRecord these authorisations in the administrative/documentation section.`
        : "",
      contentsManifest
        ? `\n\n--- CONTENTS MANIFEST ---\nA contents inventory has been captured for this claim. Summarise its existence in the contents section; the itemised manifest accompanies the report.`
        : "",
    ].join("");

    const prompt =
      buildInspectionReportPrompt({
        report,
        analysis,
        tier1,
        tier2,
        tier3,
        stateInfo,
        reportType,
        standardsContext,
        psychrometricAssessment,
        scopeAreas,
        equipmentSelection,
        pricingConfig: equipmentPricingConfig,
        businessInfo: workspaceBusiness(user),
      }) +
      safetyPlanContext +
      artifactContext +
      knowledgeContext;

    const systemPrompt =
      appendCopyrightGroundingInstruction(`You are RestoreAssist, an expert water damage restoration documentation system built for Australian restoration company administration teams. Generate comprehensive, professional inspection reports that strictly adhere to ALL relevant Australian standards, laws, regulations, and best practices. You MUST explicitly reference specific standards, codes, and regulations throughout the report.

${AI_OWNERSHIP_PROMPT_INSTRUCTION}

CRITICAL: Only use the actual data provided in the REPORT DATA section above. Do NOT:
- Use placeholder text like "Not provided", "Not specified", "N/A", "Unknown", or similar
- Make up or invent information that is not in the provided data
- Include sections for which no data was provided
- Use dummy or default values

Only include information that is explicitly provided in the REPORT DATA section. If a field is not provided, do not mention it in the report.

BUSINESS INFORMATION: If business information is provided in the REPORT DATA section (Business Name, Business Address, Business ABN, Business Phone, Business Email), you MUST include this information in the report header/footer and use the business name as the reporting company name throughout the report. The business logo URL can be referenced if needed for document formatting.`);

    // Generate report using the selected AI provider
    let inspectionReport = "";
    try {
      inspectionReport = await callAIProvider(aiIntegration, {
        system: systemPrompt,
        prompt,
        maxTokens: 16000,
      });
    } catch (error: any) {
      // RA-786: do not leak error.message to clients
      return apiError(request, {
        code: "INTERNAL",
        message: "Failed to generate inspection report",
        status: 500,
        err: error,
        stage: "ai-generate",
      });
    }

    if (!inspectionReport || inspectionReport.trim().length === 0) {
      return apiError(request, {
        code: "INTERNAL",
        message: "Failed to generate inspection report: Empty response from AI",
        status: 500,
        stage: "ai-generate",
      });
    }

    // RA-7000: copyright guard runs on the RAW output first — localisation
    // rewrites spelling/terminology and would defeat verbatim matching.
    if (standardsSourceTexts.length > 0) {
      const guard = guardStandardOutput(
        inspectionReport,
        standardsSourceTexts,
        "report",
      );
      if (!guard.ok) {
        const { reportError } = await import("@/lib/observability");
        reportError(
          new Error(
            `Report reproduced standard text verbatim (${guard.violations.length} span(s), longest ${guard.longestRunWords} words) — redacted`,
          ),
          {
            route: "/api/reports/generate-inspection-report",
            stage: "copyright-guard-redacted",
            reportId: report.id,
            reportType,
          },
        );
        inspectionReport = guard.redactedText;
      }
    }

    // RA-7000: AU/NZ localisation — US electrical vocab, regulatory
    // cross-references, product terms, AU English spelling.
    inspectionReport = localiseForAUNZ(inspectionReport).text;

    // Save the generated report, taking a job shell's first-report charge in
    // the same transaction (R10).
    const generatedWrite = {
      where: { id: reportId },
      data: {
        detailedReport: inspectionReport,
        reportDepthLevel: report.reportDepthLevel || "Enhanced",
        status: "PENDING" as const,
        ...aiDraftResetOnGenerate(),
      },
    };
    if (report.reportChargePending) {
      await prisma.$transaction(async (tx) => {
        await chargeDeferredReport(report.id, user.id, tx);
        await tx.report.update(generatedWrite);
      });
    } else {
      await prisma.report.update(generatedWrite);
    }

    return NextResponse.json({
      // RA-8494: the narrative is written from priced equipment lines.
      report: await moneySafe(session, {
        id: reportId,
        detailedReport: inspectionReport,
      }),
      message: "Inspection report generated successfully",
    });
  } catch (error) {
    if (
      chargedUserId &&
      error instanceof Error &&
      error.message === "INSUFFICIENT_CREDITS"
    ) {
      // R9/R10: the account reached its report limit between the early check
      // and the save. Nothing was written.
      return NextResponse.json(await reportLimitResponseBody(chargedUserId), {
        status: 402,
      });
    }
    return fromException(request, error, {
      stage: "generate-inspection-report",
    });
  }
}
