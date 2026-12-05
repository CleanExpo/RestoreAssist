import { z } from "zod";

export const contractorConciergePageContextSchema = z.enum([
  "dashboard.home",
  "dashboard.inspections",
  "dashboard.inspection",
  "dashboard.field",
  "dashboard.integrations",
  "dashboard.reports",
  "dashboard.help",
  "dashboard.clients",
  "unknown",
]);

export type ContractorConciergePageContext = z.infer<
  typeof contractorConciergePageContextSchema
>;

export const contractorConciergeChatBodySchema = z.object({
  messages: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string().min(1).max(2000),
      }),
    )
    .min(1)
    .max(24),
  pageContext: contractorConciergePageContextSchema.optional().default("unknown"),
  helpArticleSlug: z.string().max(80).optional(),
  orgDisplayName: z.string().max(120).optional(),
});

export type ContractorConciergeChatBody = z.infer<
  typeof contractorConciergeChatBodySchema
>;