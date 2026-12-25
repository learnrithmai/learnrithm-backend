/**
 * Outbound HTTPS GET for documents named by untrusted input (a chatbot's
 * Client ID Metadata Document URL). SSRF-safe per the CIMD draft §10.7:
 *
 *   - https only, no redirects followed (a 3xx is an error)
 *   - every address the host resolves to must be public; the check runs in
 *     the socket's own DNS lookup, so a rebinding host can't swap in a
 *     private address between "check" and "connect"
 *   - small body cap, short timeout, no cookies or user data sent
 */
import dns from "node:dns";
import https from "node:https";
import net from "node:net";

/** Special-use ranges (RFC 6890 and successors) we must never connect to. */
const BLOCKED = new net.BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  BLOCKED.addSubnet(address, prefix, "ipv4");
}
for (const [address, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  BLOCKED.addSubnet(address, prefix, "ipv6");
}

/** True when an IP literal is a normal public unicast address. */
export function isPublicAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return !BLOCKED.check(address, "ipv4");
  if (family !== 6) return false;
  // IPv4-mapped (::ffff:a.b.c.d / ::ffff:xxxx:xxxx): judge the embedded IPv4.
  const mapped = /^::ffff:(.+)$/i.exec(address)?.[1];
  if (mapped) {
    if (net.isIP(mapped) === 4) return isPublicAddress(mapped);
    const hex = mapped.split(":");
    if (hex.length === 2 && hex.every((part) => /^[0-9a-f]{1,4}$/i.test(part))) {
      const value = (parseInt(hex[0], 16) << 16) | parseInt(hex[1], 16);
      return isPublicAddress([24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join("."));
    }
    return false;
  }
  return !BLOCKED.check(address, "ipv6");
}

export class SafeFetchError extends Error {
  /** Worth retrying later (network trouble, 5xx), as opposed to a bad URL or document. */
  readonly transient: boolean;
  constructor(message: string, transient: boolean) {
    super(message);
    this.name = "SafeFetchError";
    this.transient = transient;
  }
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void;

/** A dns.lookup that fails unless every address the name resolves to is public. Also used for developer webhooks. */
export function publicOnlyLookup(hostname: string, options: dns.LookupOptions, callback: LookupCallback): void {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, []);
    if (addresses.length === 0 || addresses.some((entry) => !isPublicAddress(entry.address))) {
      return callback(new SafeFetchError(`${hostname} resolves to a non-public address`, false), []);
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}

export interface SafeFetchResult {
  body: string;
  contentType: string | undefined;
  cacheControl: string | undefined;
}

export function fetchPublicHttps(
  url: URL,
  { maxBytes, timeoutMs, accept }: { maxBytes: number; timeoutMs: number; accept: string },
): Promise<SafeFetchResult> {
  if (url.protocol !== "https:") return Promise.reject(new SafeFetchError("Only https URLs can be fetched", false));
  return new Promise((resolve, reject) => {
    const request = https.request(
      url,
      {
        method: "GET",
        headers: { Accept: accept, "User-Agent": "Learnrithm-MCP-AuthorizationServer/1.0 (+https://learnrithm.com)" },
        lookup: publicOnlyLookup as unknown as typeof dns.lookup,
        timeout: timeoutMs,
      },
      (response) => {
        const status = response.statusCode ?? 0;
        if (status !== 200) {
          response.resume();
          reject(new SafeFetchError(`HTTP ${status}`, status >= 500 || status === 429));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            request.destroy(new SafeFetchError(`Document is larger than ${maxBytes} bytes`, false));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () =>
          resolve({
            body: Buffer.concat(chunks).toString("utf8"),
            contentType: response.headers["content-type"],
            cacheControl: response.headers["cache-control"],
          }),
        );
        response.on("error", (error) => reject(error));
      },
    );
    request.on("timeout", () => request.destroy(new SafeFetchError("Timed out", true)));
    request.on("error", (error) =>
      reject(error instanceof SafeFetchError ? error : new SafeFetchError(error.message, true)),
    );
    request.end();
  });
}
