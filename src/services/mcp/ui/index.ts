/**
 * MCP Apps wiring: one `ui://` resource (the Learnrithm card) and the tool
 * metadata that points hosts at it. Hosts without MCP Apps support ignore
 * both and keep using the tools' text/structured output.
 *
 * Equivalent to @modelcontextprotocol/ext-apps/server's registerAppResource /
 * registerAppTool (that module is ESM-only; this backend is CommonJS). The
 * constants match the spec: RESOURCE_MIME_TYPE and both the nested `ui` and
 * legacy "ui/resourceUri" tool meta keys.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { renderCardHtml } from "./card";

export const LEARNRITHM_CARD_URI = "ui://learnrithm/card.html";
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";

export type McpCardView = "courses" | "lesson" | "quiz" | "progress" | "streak" | "newcourse" | "coursebuild";

/** `_meta` for a tool whose result renders as the Learnrithm card. */
export function cardToolMeta(): Record<string, unknown> {
  return { ui: { resourceUri: LEARNRITHM_CARD_URI }, "ui/resourceUri": LEARNRITHM_CARD_URI };
}

export function registerLearnrithmCard(server: McpServer): void {
  server.registerResource(
    "learnrithm-card",
    LEARNRITHM_CARD_URI,
    {
      title: "Learnrithm card",
      description: "Interactive Learnrithm courses, lessons, quizzes and progress inside the chat",
      mimeType: MCP_APP_MIME_TYPE,
    },
    async () => ({
      contents: [
        {
          uri: LEARNRITHM_CARD_URI,
          mimeType: MCP_APP_MIME_TYPE,
          text: renderCardHtml(),
          // Self-contained document: no network origins needed (secure default).
          _meta: { ui: { csp: {}, prefersBorder: true } },
        },
      ],
    }),
  );
}
