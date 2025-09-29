/**
 * Whitelist Configuration for Enhanced Security
 * 
 * This configuration defines trusted sources and bypass rules
 * for the enhanced origin filtering system.
 */

export interface WhitelistEntry {
    domain: string;
    description: string;
    addedDate: string;
    priority: 'high' | 'medium' | 'low';
}

export interface SecurityWhitelist {
    // Trusted domains that are always allowed
    trustedDomains: WhitelistEntry[];

    // Trusted IP addresses (for API clients, webhooks, etc.)
    trustedIPs: {
        ip: string;
        description: string;
        addedDate: string;
    }[];

    // Trusted user agents for API clients
    trustedUserAgents: {
        pattern: string;
        description: string;
        addedDate: string;
    }[];

    // Paths that bypass origin checking
    bypassPaths: {
        path: string;
        reason: string;
        addedDate: string;
    }[];
}

/**
 * Default whitelist configuration
 */
export const SECURITY_WHITELIST: SecurityWhitelist = {
    trustedDomains: [
        {
            domain: 'https://learnrithm.com',
            description: 'Main production domain',
            addedDate: '2025-09-28',
            priority: 'high'
        },
        {
            domain: 'https://www.learnrithm.com',
            description: 'Main production domain (www)',
            addedDate: '2025-09-28',
            priority: 'high'
        },
        {
            domain: 'http://localhost:3000',
            description: 'Local development frontend',
            addedDate: '2025-09-28',
            priority: 'medium'
        },
        {
            domain: 'http://localhost:5173',
            description: 'Vite dev server',
            addedDate: '2025-09-28',
            priority: 'medium'
        },
        {
            domain: 'http://127.0.0.1:3000',
            description: 'Local development (127.0.0.1)',
            addedDate: '2025-09-28',
            priority: 'medium'
        }
    ],

    trustedIPs: [
        {
            ip: '127.0.0.1',
            description: 'Localhost IPv4',
            addedDate: '2025-09-28'
        },
        {
            ip: '::1',
            description: 'Localhost IPv6',
            addedDate: '2025-09-28'
        }
    ],

    trustedUserAgents: [
        {
            pattern: 'PostmanRuntime',
            description: 'Postman API client',
            addedDate: '2025-09-28'
        },
        {
            pattern: 'insomnia',
            description: 'Insomnia API client',
            addedDate: '2025-09-28'
        },
        {
            pattern: 'curl',
            description: 'cURL command line tool',
            addedDate: '2025-09-28'
        },
        {
            pattern: 'wget',
            description: 'Wget command line tool',
            addedDate: '2025-09-28'
        },
        {
            pattern: 'HTTPie',
            description: 'HTTPie command line tool',
            addedDate: '2025-09-28'
        }
    ],

    bypassPaths: [
        {
            path: '/health',
            reason: 'Health check endpoint for monitoring',
            addedDate: '2025-09-28'
        },
        {
            path: '/status',
            reason: 'Status endpoint for load balancers',
            addedDate: '2025-09-28'
        },
        {
            path: '/api-docs',
            reason: 'API documentation access',
            addedDate: '2025-09-28'
        }
    ]
};

/**
 * Known suspicious patterns and sources to block
 */
export const SECURITY_BLOCKLIST = {
    // Suspicious domain patterns
    suspiciousDomainPatterns: [
        /\.tk$/i,        // Tokelau (often used for spam)
        /\.ml$/i,        // Mali (often used for spam)
        /\.ga$/i,        // Gabon (often used for spam)
        /\.cf$/i,        // Central African Republic (often used for spam)
        /\.pw$/i,        // Palau (often used for spam)
        /\.top$/i,       // Often used for malicious sites
        /hack/i,         // Contains "hack"
        /exploit/i,      // Contains "exploit"
        /attack/i,       // Contains "attack"
        /malware/i,      // Contains "malware"
        /phishing/i,     // Contains "phishing"
        /spam/i,         // Contains "spam"
    ],

    // Suspicious IP patterns
    suspiciousIPPatterns: [
        // Add specific IP ranges if needed
        /^192\.168\.1\.(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$/, // Example: block specific ranges if needed
    ],

    // Known malicious user agents
    maliciousUserAgents: [
        /sqlmap/i,
        /nmap/i,
        /nikto/i,
        /masscan/i,
        /zap/i,
        /burp/i,
        /havij/i,
        /acunetix/i,
    ],

    // Suspicious referers
    suspiciousReferers: [
        'direct',
        'unknown',
        'null',
        'undefined',
        '',
        'about:blank'
    ]
};

/**
 * Helper function to check if a domain should be whitelisted
 */
export function isDomainWhitelisted(domain: string): boolean {
    return SECURITY_WHITELIST.trustedDomains.some(entry =>
        entry.domain === domain || entry.domain === `https://${domain}` || entry.domain === `http://${domain}`
    );
}

/**
 * Helper function to check if an IP should be whitelisted
 */
export function isIPWhitelisted(ip: string): boolean {
    return SECURITY_WHITELIST.trustedIPs.some(entry => entry.ip === ip);
}

/**
 * Helper function to check if a user agent should be trusted
 */
export function isUserAgentTrusted(userAgent: string): boolean {
    return SECURITY_WHITELIST.trustedUserAgents.some(entry =>
        userAgent.toLowerCase().includes(entry.pattern.toLowerCase())
    );
}

/**
 * Helper function to check if a path should bypass origin checks
 */
export function shouldPathBypassOriginCheck(path: string): boolean {
    return SECURITY_WHITELIST.bypassPaths.some(entry => path.startsWith(entry.path));
}

/**
 * Helper function to check if a domain matches suspicious patterns
 */
export function isDomainSuspicious(domain: string): boolean {
    return SECURITY_BLOCKLIST.suspiciousDomainPatterns.some(pattern => pattern.test(domain));
}

/**
 * Helper function to check if a user agent is malicious
 */
export function isUserAgentMalicious(userAgent: string): boolean {
    return SECURITY_BLOCKLIST.maliciousUserAgents.some(pattern => pattern.test(userAgent));
}