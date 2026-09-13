/**
 * Location Utilities
 *
 * IP-based country detection using free geolocation APIs.
 * Used for automatically detecting user country during registration.
 */

import log from "@/utils/chalkLogger";

interface GeoLocationResponse {
  country_name?: string;
  country?: string;
  country_code?: string;
  error?: boolean;
  reason?: string;
}

/**
 * Get client IP address from request
 */
export const getClientIp = (req: any): string => {
  // Check x-forwarded-for header (for requests behind proxies/load balancers)
  const forwardedFor = req.headers["x-forwarded-for"];
  if (forwardedFor) {
    // x-forwarded-for can contain multiple IPs, get the first one (original client)
    return forwardedFor.toString().split(",")[0].trim();
  }

  // Fallback to socket remote address
  return req.socket?.remoteAddress || req.ip || "unknown";
};

/**
 * Detect country from IP address using free geolocation APIs
 */
export const detectCountryFromIP = async (ip: string): Promise<string | null> => {
  if (!ip || ip === "unknown" || ip === "::1") {
    log.warn('[Location Detection] Invalid IP address for country detection');
    return null;
  }

  try {
    // Order matters — measured live Sep 2026:
    //   ip-api.com  → 200 in ~200ms, reliable (45k/min free)
    //   ipapi.co    → chronically 429 (rate-limited free tier) — burned 2.3s
    //                  per attempt as the previous primary
    //   ipwhois.app → 403 (dead); replaced by its maintained successor ipwho.is
    const apis = [
      {
        name: 'ip-api.com',
        url: `http://ip-api.com/json/${ip}?fields=status,country`,
        parse: (data: any) => (data.status === 'success' ? data.country : null),
      },
      {
        name: 'ipwho.is',
        url: `https://ipwho.is/${ip}`,
        parse: (data: any) => (data.success ? data.country : null),
      },
      {
        name: 'ipapi.co',
        url: `https://ipapi.co/${ip}/json/`,
        parse: (data: any) => data.country_name,
      },
    ];

    for (const api of apis) {
      try {
        log.info(`[Location Detection] Trying ${api.name} for IP: ${ip.substring(0, 10)}...`);

        const response = await fetch(api.url, {
          method: 'GET',
          headers: {
            'Accept': 'application/json',
          },
          signal: AbortSignal.timeout(5000), // 5 second timeout
        });

        if (response.ok) {
          const data: GeoLocationResponse = await response.json();
          const country = api.parse(data);

          if (country && typeof country === 'string' && country.length > 0) {
            log.info(`[Location Detection] ✅ Detected country via ${api.name}: ${country}`);
            return country;
          }
        }
      } catch (apiError: any) {
        log.warn(`[Location Detection] ${api.name} failed: ${apiError.message}`);
        continue;
      }
    }

    log.warn('[Location Detection] All IP detection APIs failed');
    return null;
  } catch (error: any) {
    log.error('[Location Detection] IP detection error:', error);
    return null;
  }
};

/**
 * Detect and return country name from request
 * This is the main function to use in controllers
 */
export const getUserCountryFromRequest = async (req: any): Promise<string | null> => {
  try {
    const ip = getClientIp(req);

    if (!ip || ip === "unknown") {
      log.warn('[Location Detection] Could not determine client IP');
      return null;
    }

    log.info(`[Location Detection] Detecting country for IP: ${ip.substring(0, 10)}...`);
    const country = await detectCountryFromIP(ip);

    if (country) {
      log.info(`[Location Detection] Country detected: ${country}`);
    } else {
      log.info('[Location Detection] Could not detect country from IP');
    }

    return country;
  } catch (error: any) {
    log.error('[Location Detection] Error in getUserCountryFromRequest:', error);
    return null;
  }
};