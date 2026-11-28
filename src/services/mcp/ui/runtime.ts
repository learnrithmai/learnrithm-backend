/**
 * The MCP Apps browser runtime (official @modelcontextprotocol/ext-apps
 * "app-with-deps" bundle), turned into a classic script that sets
 * window.LearnrithmMcpApps so it can be inlined into the card HTML.
 *
 * Why inline: an MCP App runs in a sandboxed iframe whose CSP blocks every
 * network origin unless the server declares it. A single self-contained HTML
 * document needs no declared origins at all.
 *
 * Why rewrite: the bundle is an ES module whose only module syntax is one
 * trailing `export{a as App,…}`. Inline module scripts can't import from each
 * other, so the export clause becomes a global assignment inside a strict IIFE.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

export const APPS_RUNTIME_GLOBAL = "LearnrithmMcpApps";

let cached: string | undefined;

/** Rewrites `…;export{x as App,y};` into `(function(){"use strict";…;window.G={App:x,y:y};})();`. */
export function toGlobalScript(source: string, globalName = APPS_RUNTIME_GLOBAL): string {
  const trimmed = source.trimEnd();
  const match = /export\s*\{([^}]*)\}\s*;?$/.exec(trimmed);
  if (!match) throw new Error("MCP Apps runtime: trailing export clause not found");
  const body = trimmed.slice(0, match.index);
  if (/(^|[;}\s])(import|export)\s*[{*]/.test(body)) {
    throw new Error("MCP Apps runtime: unexpected module syntax before the trailing export");
  }
  const entries = match[1]
    .split(",")
    .map((spec) => spec.trim())
    .filter(Boolean)
    .map((spec) => {
      const [local, exported] = spec.split(/\s+as\s+/).map((part) => part.trim());
      return `${JSON.stringify(exported ?? local)}:${local}`;
    });
  return `(function(){"use strict";\n${body}\nwindow.${globalName}={${entries.join(",")}};})();`;
}

/** Inline-safe: a literal "</script" inside the code would end the <script> element. */
export function inlineSafe(script: string): string {
  return script.replace(/<\/(script)/gi, "<\\/$1");
}

export function appsRuntimeScript(): string {
  if (cached) return cached;
  const requireFromApp = createRequire(path.join(process.cwd(), "package.json"));
  const file = requireFromApp.resolve("@modelcontextprotocol/ext-apps/app-with-deps");
  cached = inlineSafe(toGlobalScript(fs.readFileSync(file, "utf8")));
  return cached;
}
