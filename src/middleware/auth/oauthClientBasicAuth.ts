/**
 * HTTP Basic client authentication (RFC 6749 §2.3.1) for the MCP OAuth token
 * and revoke endpoints.
 *
 * The MCP SDK's handlers only read client_id / client_secret from the form
 * body (client_secret_post). ChatGPT, like most OAuth clients, sends them in
 * an `Authorization: Basic` header instead (RFC 8414's default method), and
 * its app setup stops after reading metadata that doesn't offer
 * client_secret_basic. This parses the form body ahead of the SDK (whose own
 * body parser then skips the consumed stream) and copies the Basic
 * credentials into it, so the SDK's usual client and secret checks apply
 * unchanged.
 */
import express, { type NextFunction, type Request, type RequestHandler, type Response } from "express";

export interface BasicClientCredentials {
  clientId: string;
  clientSecret: string;
}

/** application/x-www-form-urlencoded decoding, which RFC 6749 §2.3.1 applies to both halves. */
function formDecode(value: string): string {
  return decodeURIComponent(value.replace(/\+/g, " "));
}

/**
 * Credentials from an Authorization header: null when it isn't Basic (e.g. no
 * header at all), "invalid" when it's Basic but malformed.
 */
export function parseBasicClientCredentials(header: string | undefined): BasicClientCredentials | null | "invalid" {
  if (!header) return null;
  const [scheme, encoded, extra] = header.trim().split(/\s+/);
  if (scheme?.toLowerCase() !== "basic") return null;
  if (!encoded || extra !== undefined) return "invalid";
  const decoded = Buffer.from(encoded, "base64").toString("utf8");
  const separator = decoded.indexOf(":");
  if (separator <= 0) return "invalid";
  try {
    return { clientId: formDecode(decoded.slice(0, separator)), clientSecret: formDecode(decoded.slice(separator + 1)) };
  } catch {
    return "invalid"; // bad percent-encoding
  }
}

function invalidClient(res: Response, description: string): void {
  res
    .status(401)
    .set("WWW-Authenticate", 'Basic realm="learnrithm-mcp"')
    .json({ error: "invalid_client", error_description: description });
}

/** Mount in front of the SDK's tokenHandler / revocationHandler. */
export function oauthClientBasicAuth(): RequestHandler[] {
  return [
    express.urlencoded({ extended: false }),
    (req: Request, res: Response, next: NextFunction) => {
      const credentials = parseBasicClientCredentials(req.headers.authorization);
      if (credentials === null) return next();
      if (credentials === "invalid") return invalidClient(res, "Malformed Basic client credentials");

      const body = (req.body ?? {}) as Record<string, unknown>;
      // RFC 6749 §2.3: one authentication method per request. The body may
      // still carry client_id, but it has to name the same client.
      if (body.client_secret !== undefined) {
        return invalidClient(res, "Use one client authentication method per request");
      }
      if (body.client_id !== undefined && body.client_id !== credentials.clientId) {
        return invalidClient(res, "client_id does not match the Basic credentials");
      }
      req.body = { ...body, client_id: credentials.clientId, client_secret: credentials.clientSecret };
      next();
    },
  ];
}
