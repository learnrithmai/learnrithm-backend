import { z } from "zod";

const consentRequestToken = z.string().min(20).max(4_000);

export const mcpConsentQuerySchema = z.object({
  query: z.object({ request: consentRequestToken }),
});

export const mcpConsentDecisionSchema = z.object({
  body: z.object({
    request: consentRequestToken,
    decision: z.enum(["approve", "deny"]),
    /** Scopes the learner left ticked; omitted = everything requested. */
    scopes: z.array(z.string().max(40)).max(20).optional(),
  }),
});

export const mcpGrantParamsSchema = z.object({
  params: z.object({ grantId: z.string().regex(/^[a-f0-9]{24}$/i, "Invalid grant id") }),
});

export type McpConsentDecisionBody = z.infer<typeof mcpConsentDecisionSchema>["body"];
