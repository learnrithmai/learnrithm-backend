import nodemailer, { Transporter, SentMessageInfo } from "nodemailer";
import { recordDependency } from '@/services/monitoring/dependencyWatch';
import type { Logger as NodemailerLogger } from "nodemailer/lib/shared";
import SMTPTransport from "nodemailer/lib/smtp-transport";
import { ENV } from "../../validations/envSchema";
import dns from "dns";
import { promisify } from 'util';
import net from 'net';

const logger = {
  debug: (message: string, ...args: unknown[]) => {
    if (process.env.NODE_ENV === 'development' && message && message !== '[object Object]') {
      console.debug(`[DEBUG] ${message}`, ...args);
    }
  },
  info: (message: string, ...args: unknown[]) => console.info(`[INFO] ${message}`, ...args),
  warn: (message: string, ...args: unknown[]) => console.warn(`[WARN] ${message}`, ...args),
  error: (message: string, ...args: unknown[]) => console.error(`[ERROR] ${message}`, ...args),

  mailLogger: {
    level: (_level: string) => {},
    debug: (message: string) => {
      if (process.env.NODE_ENV !== 'production' && message && typeof message === 'string' && message !== '[object Object]' && !message.includes('[object Object]')) {
        logger.debug(`[SMTP] ${message}`);
      }
    },
    info: (message: string) => {
      if (message && typeof message === 'string' && message !== '[object Object]' && !message.includes('[object Object]')) {
        logger.info(`[SMTP] ${message}`);
      }
    },
    warn: (message: string) => {
      if (message && typeof message === 'string' && message !== '[object Object]') {
        logger.warn(`[SMTP] ${message}`);
      }
    },
    error: (message: string) => {
      if (message && typeof message === 'string' && message !== '[object Object]') {
        logger.error(`[SMTP] ${message}`);
      }
      return null;
    },
    fatal: (message: string) => logger.error(`[SMTP FATAL] ${message}`),
    trace: (message: string) => {
      if (process.env.NODE_ENV !== 'production') {
        logger.debug(`[SMTP TRACE] ${message}`);
      }
    }
  } as NodemailerLogger
};

type ExtendedSMTPOptions = SMTPTransport.Options & {
  maxRetries?: number;
  retryDelay?: number;
  disableFileAccess?: boolean;
  disableUrlAccess?: boolean;
  socket?: {
    keepAlive?: boolean;
    keepAliveDelay?: number;
    timeout?: number;
  };
  pool?: boolean;
  maxConnections?: number;
  maxMessages?: number;
  logLevel?: 'debug' | 'info' | 'warn' | 'error' | 'fatal' | 'trace';
};

const getSmtpPort = (): number => {
  const port = ENV.EMAIL_SMTP_PORT;
  if (!port) return 587;
  const parsed = parseInt(String(port), 10);
  return isNaN(parsed) ? 587 : parsed;
};

export const smtpConfig: ExtendedSMTPOptions = {
  host: ENV.EMAIL_SMTP_HOST || "smtp.zeptomail.com",
  port: getSmtpPort(),
  secure: false,
  ignoreTLS: false,
  requireTLS: true,

  auth: {
    user: ENV.EMAIL_SMTP_USERNAME || 'emailapikey',
    pass: ENV.EMAIL_SMTP_PASSWORD || ''
  },

  tls: {
    rejectUnauthorized: true,
    minVersion: "TLSv1.2"
  },

  from: 'Learnrithm AI <noreply@learnrithm.com>',
  name: "learnrithm.com",

  connectionTimeout: 40000,
  greetingTimeout: 15000,
  socketTimeout: 45000,
  dnsTimeout: 15000,

  maxRetries: 3,
  retryDelay: 2000,

  pool: true,
  maxConnections: 3,
  maxMessages: 100,

  debug: process.env.NODE_ENV !== 'production',
  logger: logger.mailLogger,
};

const testDnsResolution = async (hostname: string, port: string | number, maxRetries = 3): Promise<boolean> => {
  const portNumber = typeof port === 'string' ? parseInt(port, 10) : port;
  const lookup = promisify(dns.lookup);

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      logger.info(`Testing DNS resolution for ${hostname}...`);
      try {
        const address = await lookup(hostname);
        logger.info(`Resolved ${hostname} to ${address.address}`);

        logger.info(`Testing TCP connection to ${address.address}:${portNumber}...`);
        const socket = new net.Socket();

        return await new Promise<boolean>((resolve) => {
          socket.setTimeout(10000);

          socket.once('connect', () => {
            logger.info(`Successfully connected to ${address.address}:${portNumber}`);
            socket.destroy();
            resolve(true);
          });

          socket.once('timeout', () => {
            logger.warn(`Connection to ${address.address}:${portNumber} timed out`);
            socket.destroy();
            resolve(false);
          });

          socket.once('error', (err) => {
            logger.error(`Connection error to ${address.address}:${portNumber}: ${err.message}`);
            socket.destroy();
            resolve(false);
          });

          socket.connect(portNumber, address.address);
        });
      } catch (err: unknown) {
        const resolveErr = err as Error;
        logger.error(`DNS resolution failed for ${hostname}: ${resolveErr.message}`);
        return false;
      }
    } catch (err) {
      logger.error(`DNS Lookup failed (${attempt}/${maxRetries}):`, err);
      if (attempt === maxRetries) return false;
      await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
    }
  }
  return false;
};

const _sendEmailWithRetry = async (transporter: Transporter, mailOptions: Record<string, unknown>, maxRetries = 3): Promise<SentMessageInfo> => {
  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      logger.info(`Sending email attempt ${attempt}/${maxRetries} to ${mailOptions.to}`);
      const info = await transporter.sendMail(mailOptions);
      logger.info(`Email sent successfully to ${mailOptions.to} (attempt ${attempt})`);
      recordDependency('ZeptoMail (SMTP)', true);
      return info;
    } catch (error: unknown) {
      lastError = error instanceof Error ? error : new Error(String(error));
      const errMsg = lastError as Error & { code?: string; command?: string };
      logger.error(`Email send failed (attempt ${attempt}/${maxRetries}): ${errMsg.message}`, {
        code: errMsg.code,
        command: errMsg.command,
        to: mailOptions.to
      });

      if (attempt < maxRetries) {
        const delay = 1000 * Math.pow(2, attempt);
        logger.info(`Retrying in ${delay}ms...`);
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
  }

  recordDependency('ZeptoMail (SMTP)', false, lastError ?? 'send failed');
  throw lastError || new Error('Failed to send email after multiple attempts');
};

export const testSmtpConnection = async (): Promise<boolean> => {
  if (process.env.NODE_ENV !== 'production') {
    const hasValidCredentials = ENV.EMAIL_SMTP_PASSWORD && ENV.EMAIL_SMTP_PASSWORD !== 'test_smtp_password';
    if (!hasValidCredentials) {
      logger.info('[SMTP] Skipping SMTP connection test in development (no valid credentials)');
      return true;
    }
  }

  const host = ENV.EMAIL_SMTP_HOST || "smtp.zeptomail.com";
  const port = parseInt(String(ENV.EMAIL_SMTP_PORT || "587"), 10);

  try {
    const lookup = promisify(dns.lookup);
    const dnsResult = await lookup(host);
    logger.info(`[SMTP] DNS Resolution: ${host} -> ${dnsResult.address}`);

    return await new Promise((resolve) => {
      const socket = net.createConnection({
        host: dnsResult.address,
        port: port,
        family: 4,
        timeout: 10000
      });

      socket.on('connect', () => {
        logger.info(`[SMTP] ✅ TCP Connection successful to ${dnsResult.address}:${port}`);
        socket.end();
        resolve(true);
      });

      socket.on('error', (err: Error) => {
        logger.error(`[SMTP] ❌ TCP Connection error to ${dnsResult.address}:${port}: ${err.message}`);
        resolve(false);
      });

      socket.on('timeout', () => {
        logger.error(`[SMTP] ⏱️ TCP Connection timeout to ${dnsResult.address}:${port}`);
        socket.destroy();
        resolve(false);
      });
    });
  } catch (err) {
    logger.error(`[SMTP] ❌ Connection test failed: ${(err as Error).message}`);
    return false;
  }
};

const transportOptions: SMTPTransport.Options = {
  ...smtpConfig,
  disableFileAccess: true,
  disableUrlAccess: true,
  connectionTimeout: 30000,
  greetingTimeout: 30000,
  socketTimeout: 30000,
  port: smtpConfig.port ? parseInt(String(smtpConfig.port), 10) : 587,
} as SMTPTransport.Options;

const verifyConnection = async () => {
  if (process.env.NODE_ENV === 'production') {
    logger.info('Verifying SMTP connection...');
    try {
      const host = smtpConfig.host as string;
      const port = typeof smtpConfig.port === 'string' ? parseInt(smtpConfig.port, 10) : (smtpConfig.port || 587);
      const connected = await testDnsResolution(host, port);
      if (!connected) {
        logger.error('Failed to verify SMTP connection');
        process.exit(1);
      }
      logger.info('SMTP connection verified successfully');
    } catch (err: unknown) {
      logger.error(`Error verifying SMTP connection: ${(err as Error).message}`);
      process.exit(1);
    }
  } else {
    logger.info('Skipping SMTP connection verification in development mode');
  }
};

verifyConnection();

export const transporter = nodemailer.createTransport(transportOptions);

const originalCreateSocket = (transporter.transporter as any).createSocket;
if (originalCreateSocket) {
  (transporter.transporter as any).createSocket = function (...args: unknown[]) {
    const socket = originalCreateSocket.apply(this, args);
    if (socket) {
      socket.setKeepAlive(true, 10000);
      socket.setTimeout(30000);
    }
    return socket;
  };
}
