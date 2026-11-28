/**
 * Audit trail for the MCP connector: every client registration, grant,
 * revoke and tool call (spec: "Audit log entry for every grant, revoke and
 * tool call"). Records who/what/when — never tool inputs or returned content.
 * Writes are fire-and-forget so auditing can never fail a learner's request.
 */
import * as Sentry from "@sentry/node";
import prisma from "@/config/db/prisma";
import logger from "@/utils/chalkLogger";

export type McpAuditAction =
  | "mcp_client_registered"
  | "mcp_grant_created"
  | "mcp_grant_denied"
  | "mcp_grant_revoked"
  | "mcp_tool_call";

export interface McpAuditEvent {
  action: McpAuditAction;
  userId?: string;
  userEmail?: string;
  clientId?: string;
  clientName?: string | null;
  /** Tool name, grant id or client id, depending on the action. */
  entityId?: string;
  success: boolean;
  errorMessage?: string;
  durationMs?: number;
}

/** Never throws — auditing must not be able to fail the request it describes. */
export function recordMcpEvent(event: McpAuditEvent): void {
  try {
    writeMcpEvent(event);
  } catch (error) {
    logger.warning("MCP", `audit failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function writeMcpEvent(event: McpAuditEvent): void {
  const who = event.userId ? `user:${event.userId.slice(0, 8)}…` : "anonymous";
  const client = event.clientName || event.clientId || "unknown-client";
  const line = `${event.action} ${event.entityId ?? ""} | ${client} | ${who}${event.success ? "" : ` | FAILED: ${event.errorMessage ?? "error"}`}`;
  if (event.success) logger.info("MCP", line);
  else logger.warning("MCP", line);

  Sentry.addBreadcrumb({
    category: "mcp",
    message: `${event.action} ${event.entityId ?? ""}`.trim(),
    level: event.success ? "info" : "warning",
    data: { clientId: event.clientId, durationMs: event.durationMs },
  });

  void prisma.auditLog
    .create({
      data: {
        action: event.action,
        entityType: "mcp",
        entityId: event.entityId,
        userId: event.userId,
        userEmail: event.userEmail,
        details: {
          source: client,
          method: event.action,
          path: event.clientId,
          durationMs: event.durationMs,
        },
        success: event.success,
        errorMessage: event.errorMessage,
        createdAt: new Date().toISOString(),
      },
    })
    .catch((error: unknown) => {
      logger.warning("MCP", `audit log write failed: ${error instanceof Error ? error.message : String(error)}`);
    });
}
