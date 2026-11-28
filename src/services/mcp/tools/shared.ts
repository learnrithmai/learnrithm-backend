/**
 * Shared plumbing for MCP tools: auth context, scope checks, auditing,
 * number normalisation, response caps and "View on Learnrithm" links.
 *
 * Rules every tool follows (spec: "Rules for the build"):
 * - every query is scoped to the token's user; tools never take a user id/email
 * - responses are small: lists capped, floats rounded to 2 decimals
 * - lesson text is stripped of HTML and treated as data, never instructions
 */
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as Sentry from "@sentry/node";
import { MASTERY_CONFIG } from "@/services/mastery/masteryConfig";
import { MCP_LIMITS, mcpWebAppUrl, type McpScope } from "../config";
import type { McpAuthExtra } from "../oauthProvider";
import { recordMcpEvent } from "../audit";
import type { McpCardView } from "../ui";

export interface McpToolContext {
  userId: string;
  userEmail: string;
  userName: string | null;
  grantId: string;
  clientId: string;
  clientName: string | null;
  scopes: string[];
}

/** Concepts at or above this mastery count as mastered in tool output. */
export const MASTERED_AT = 0.8;
/** Below this, a concept is weak — the mastery engine's own threshold. */
export const STRUGGLING_BELOW = MASTERY_CONFIG.WEAKNESS_THRESHOLD;

export class McpToolError extends Error {}

export function toolContext(authInfo: AuthInfo | undefined): McpToolContext {
  const extra = authInfo?.extra as McpAuthExtra | undefined;
  if (!authInfo || !extra?.userId) throw new McpToolError("Not signed in to Learnrithm. Reconnect the connector.");
  return {
    userId: extra.userId,
    userEmail: extra.userEmail,
    userName: extra.userName,
    grantId: extra.grantId,
    clientId: authInfo.clientId,
    clientName: extra.clientName,
    scopes: authInfo.scopes,
  };
}

/** `view` tells the Learnrithm card (MCP Apps) how to render this result; the model never sees `_meta`. */
export function ok(data: Record<string, unknown>, view?: McpCardView): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    structuredContent: data,
    ...(view ? { _meta: { "learnrithm/view": view } } : {}),
  };
}

export function fail(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

/**
 * Wraps a tool body with the scope check, audit entry and error mapping.
 * Expected failures (McpToolError) go back to the model as isError results;
 * anything else is reported to Sentry and returned as a generic error.
 */
export async function runTool(
  name: string,
  scope: McpScope,
  authInfo: AuthInfo | undefined,
  body: (ctx: McpToolContext) => Promise<CallToolResult>,
): Promise<CallToolResult> {
  const started = Date.now();
  let ctx: McpToolContext | undefined;
  try {
    ctx = toolContext(authInfo);
    if (!ctx.scopes.includes(scope)) {
      throw new McpToolError(
        `This chatbot wasn't given the "${scope}" permission. The learner can reconnect Learnrithm and allow it.`,
      );
    }
    const result = await body(ctx);
    recordMcpEvent({
      action: "mcp_tool_call",
      userId: ctx.userId,
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      entityId: name,
      success: !result.isError,
      durationMs: Date.now() - started,
    });
    return result;
  } catch (error) {
    const expected = error instanceof McpToolError;
    if (!expected) Sentry.captureException(error, { tags: { feature: "mcp", tool: name } });
    recordMcpEvent({
      action: "mcp_tool_call",
      userId: ctx?.userId,
      clientId: ctx?.clientId ?? authInfo?.clientId,
      clientName: ctx?.clientName,
      entityId: name,
      success: false,
      errorMessage: error instanceof Error ? error.message : String(error),
      durationMs: Date.now() - started,
    });
    return fail(expected ? (error as Error).message : "Learnrithm couldn't complete that request. Try again shortly.");
  }
}

/** BigInt / number / numeric string / Mongo {$numberLong} → number (0 when absent). */
export function toNumber(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  if (value && typeof value === "object") {
    const wrapped = value as Record<string, unknown>;
    for (const key of ["$numberLong", "$numberInt", "$numberDouble", "$numberDecimal"]) {
      if (key in wrapped) return toNumber(wrapped[key]);
    }
  }
  return 0;
}

export function round2(value: unknown): number {
  return Math.round(toNumber(value) * 100) / 100;
}

/** Accuracy may be stored as 0–1 or 0–100; always return a 0–100 percentage. */
export function percent(value: unknown): number {
  const n = toNumber(value);
  return round2(n <= 1 ? n * 100 : n);
}

export function capLimit(limit: number | undefined, fallback: number = MCP_LIMITS.listDefault, max: number = MCP_LIMITS.listMax): number {
  if (!limit || !Number.isFinite(limit)) return fallback;
  return Math.max(1, Math.min(Math.floor(limit), max));
}

const ENTITIES: Record<string, string> = { "&nbsp;": " ", "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };

/** Lesson text → plain text: drops scripts/styles/tags and collapses whitespace. */
export function toPlainText(html: string | null | undefined, maxChars: number = MCP_LIMITS.lessonMaxChars): { text: string; truncated: boolean } {
  if (!html) return { text: "", truncated: false };
  const text = html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(nbsp|amp|lt|gt|quot|#39);/g, (entity) => ENTITIES[entity] ?? entity)
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text.length > maxChars ? { text: `${text.slice(0, maxChars).trimEnd()}…`, truncated: true } : { text, truncated: false };
}

export function truncate(text: string | null | undefined, max: number): string {
  if (!text) return "";
  return text.length > max ? `${text.slice(0, max).trimEnd()}…` : text;
}

/** claude | chatgpt | gemini | other — used as utm_source. */
export function clientSlug(clientName: string | null | undefined): string {
  const name = (clientName ?? "").toLowerCase();
  if (name.includes("claude")) return "claude";
  if (name.includes("chatgpt") || name.includes("openai")) return "chatgpt";
  if (name.includes("gemini") || name.includes("google")) return "gemini";
  return "other";
}

/** app.learnrithm.com deep link tagged with the chatbot it came from. */
export function viewUrl(path: string, ctx: Pick<McpToolContext, "clientName">, params: Record<string, string> = {}): string {
  const url = new URL(path, mcpWebAppUrl());
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  url.searchParams.set("utm_source", clientSlug(ctx.clientName));
  url.searchParams.set("utm_medium", "mcp");
  url.searchParams.set("utm_campaign", "connector");
  return url.href;
}

export function isoDate(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Normalise a search string (whitespace, 100-char cap). Prisma escapes regex metacharacters for `contains`. */
export function cleanSearchQuery(query: string): string {
  return query.replace(/\s+/g, " ").trim().slice(0, 100);
}
