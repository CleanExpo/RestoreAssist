import Anthropic from "@anthropic-ai/sdk";
import { tryClaudeModels } from "./anthropic-models";
import { createCachedSystemPrompt } from "./anthropic/features/prompt-cache";
import { firstText, firstTextBlock } from "@/lib/ai/first-text-block";

// RA-6932 (P0): no module-level platform Anthropic client. The customer report
// path must run on the calling workspace's own BYOK key, so the caller resolves
// the key and passes it into generateDetailedReport, which constructs the client
// per-request. Never spend the platform ANTHROPIC_API_KEY on a client workload.

export interface ReportGenerationRequest {
  basicInfo: {
    title: string;
    clientName: string;
    propertyAddress: string;
    dateOfLoss: string;
    waterCategory: string;
    waterClass: string;
    hazardType: string;
    insuranceType: string;
  };
  remediationData: any;
  dryingPlan: any;
  equipmentSizing: any;
  monitoringData: any;
  insuranceData: any;
}

export async function generateDetailedReport(
  data: ReportGenerationRequest,
  apiKey: string,
): Promise<string> {
  try {
    const prompt = createReportPrompt(data);

    // RA-6932 (P0): construct the Anthropic client per-request from the
    // workspace-resolved BYOK key. No platform-key fallback.
    const anthropic = new Anthropic({ apiKey });

    // Use prompt caching for cost optimization (90% savings on cache hits)
    const response = await tryClaudeModels(
      anthropic,
      {
        system: [
          createCachedSystemPrompt(
            "You are an experienced water damage restoration specialist who cites IICRC S500 by section number, generating comprehensive, professional reports.",
          ),
        ],
        max_tokens: 4000,
        temperature: 0.7,
        messages: [
          {
            role: "user",
            content: prompt,
          },
        ],
      },
      undefined, // use default models
      {
        agentName: "DetailedReportGenerator",
        enableCacheMetrics: true,
      },
    );

    if (firstTextBlock(response)?.type === "text") {
      return firstText(response);
    } else {
      console.error("Unexpected response type:", firstTextBlock(response)?.type);
      throw new Error("Unexpected response format from AI");
    }
  } catch (error) {
    console.error("Error generating report with Anthropic:", error);
    if (error instanceof Error) {
      console.error("Error message:", error.message);
      console.error("Error stack:", error.stack);
    }
    throw new Error(
      `Failed to generate detailed report: ${error instanceof Error ? error.message : "Unknown error"}`,
    );
  }
}

function createReportPrompt(data: ReportGenerationRequest): string {
  return `
You are an experienced water damage restoration specialist who cites IICRC S500 by section number. Generate a comprehensive, professional water damage restoration report based on the following information:

## BASIC INFORMATION
- Title: ${data.basicInfo.title}
- Client: ${data.basicInfo.clientName}
- Property Address: ${data.basicInfo.propertyAddress}
- Date of Loss: ${data.basicInfo.dateOfLoss}
- Water Category: ${data.basicInfo.waterCategory}
- Water Class: ${data.basicInfo.waterClass}
- Hazard Type: ${data.basicInfo.hazardType}
- Insurance Type: ${data.basicInfo.insuranceType}

## REMEDIATION PROCEDURES
${JSON.stringify(data.remediationData, null, 2)}

## DRYING PLAN
${JSON.stringify(data.dryingPlan, null, 2)}

## EQUIPMENT SIZING
${JSON.stringify(data.equipmentSizing, null, 2)}

## MONITORING DATA
${JSON.stringify(data.monitoringData, null, 2)}

## INSURANCE INFORMATION
${JSON.stringify(data.insuranceData, null, 2)}

Please generate a comprehensive, professional water damage restoration report, structured on the AS-IICRC S500:2025 sections, that includes:

1. **EXECUTIVE SUMMARY** - Overview of the water damage incident, assessment findings, and recommended actions
2. **SITE ASSESSMENT** - Detailed evaluation of the affected areas, moisture levels, and structural conditions
3. **WATER CATEGORY & CLASS ANALYSIS** - Professional assessment of water contamination level and extent of damage
4. **REMEDIATION PROCEDURES** - Step-by-step decontamination and cleaning protocols
5. **DRYING PLAN** - Comprehensive moisture removal strategy with psychrometric calculations
6. **EQUIPMENT SPECIFICATIONS** - Detailed equipment requirements, placement, and operational parameters
7. **MONITORING PROTOCOLS** - Daily monitoring procedures, documentation requirements, and verification methods
8. **SAFETY CONSIDERATIONS** - Health and safety protocols, PPE requirements, and hazard mitigation
9. **TIMELINE & SCHEDULE** - Project timeline with milestones and completion targets
10. **COST ESTIMATION** - Detailed cost breakdown for labor, materials, and equipment
11. **INSURANCE COORDINATION** - Claims documentation and insurance company liaison procedures
12. **QUALITY ASSURANCE** - Final inspection criteria and completion standards
13. **RECOMMENDATIONS** - Preventive measures and future maintenance suggestions
14. **APPENDICES** - Supporting documentation, photos, and technical specifications

The report should be:
- Professional and comprehensive
- Structured on the AS-IICRC S500:2025 sections, cited by section number
- Careful never to state or imply that the work, the property, or the report
  itself "complies with", "meets", "is certified against", or "is required by
  law" under any standard. Describe what was observed, measured and done, and
  cite the section it maps to. A compliance determination belongs to the reader,
  not to this report.
- Technically accurate
- Client-friendly language where appropriate
- Include specific measurements, calculations, and technical details
- Follow industry best practices
- Include all necessary documentation for insurance claims

Format the report in a clear, professional structure with proper headings, bullet points, and technical specifications.
`;
}
