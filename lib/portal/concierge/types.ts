import { z } from "zod";

/** Where the customer opened the concierge — never send contractor paths. */
export const conciergePageContextSchema = z.enum([
  "portal.help",
  "portal.help.index",
  "portal.help.article",
  "portal.job",
  "portal.learn",
  "portal.account",
  "portal.login",
  "portal.recovery",
  "portal.invoice",
  "unknown",
]);

export type ConciergePageContext = z.infer<typeof conciergePageContextSchema>;

export const conciergeChatBodySchema = z.object({
  messages: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string().min(1).max(2000),
      }),
    )
    .min(1)
    .max(24),
  pageContext: conciergePageContextSchema.optional().default("unknown"),
  helpArticleSlug: z.string().max(80).optional(),
  brandName: z.string().max(120).optional(),
});

export type ConciergeChatBody = z.infer<typeof conciergeChatBodySchema>;