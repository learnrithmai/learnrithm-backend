/**
 * The MCP server behind POST /mcp.
 *
 * Stateless Streamable HTTP: each POST gets a fresh McpServer + transport and
 * a plain JSON response (enableJsonResponse) — no sessions to share between
 * container restarts and no SSE stream to hold open through the Cloudflare
 * Worker proxy. Tools are the only capability (ChatGPT and Gemini consume
 * tools, not resources or prompts, from remote servers).
 */
import type { Request, Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import * as Sentry from "@sentry/node";
import logger from "@/utils/chalkLogger";
import { MCP_INSTRUCTIONS, MCP_SERVER_INFO } from "./config";
import { registerLearnerTools } from "./tools/learner";
import { registerContentTools } from "./tools/content";
import { registerWriteTools } from "./tools/write";
import { registerCourseTools } from "./tools/courses";
import { registerLearnrithmCard } from "./ui";

export function createMcpServer(): McpServer {
  const server = new McpServer(
    { ...MCP_SERVER_INFO },
    { instructions: MCP_INSTRUCTIONS, capabilities: { tools: {} } },
  );
  registerLearnerTools(server);
  registerContentTools(server);
  registerWriteTools(server);
  registerCourseTools(server);
  registerLearnrithmCard(server);
  return server;
}

export async function handleMcpPost(req: Request, res: Response): Promise<void> {
  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    Sentry.captureException(error, { tags: { feature: "mcp" } });
    logger.error("MCP", `request failed: ${error instanceof Error ? error.message : String(error)}`);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
    }
  }
}
