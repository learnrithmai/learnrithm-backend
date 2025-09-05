import nodemailer, { Transporter, SentMessageInfo } from "nodemailer";
import type { Logger as NodemailerLogger } from "nodemailer/lib/shared";
import SMTPTransport from "nodemailer/lib/smtp-transport";
import { ENV } from "../../validations/envSchema";
import dns from "dns";
import { promisify } from 'util';
import net from 'net';

// Logger implementation
const logger = {
  debug: (message: string, ...args: any[]) => console.debug(`[DEBUG] ${message}`, ...args),
  info: (message: string, ...args: any[]) => console.info(`[INFO] ${message}`, ...args),
  warn: (message: string, ...args: any[]) => console.warn(`[WARN] ${message}`, ...args),
  error: (message: string, ...args: any[]) => console.error(`[ERROR] ${message}`, ...args),
  
  // Nodemailer logger implementation
  mailLogger: {
    level: (level: string) => {
      // Set log level if needed
    },
    debug: (message: string) => {
      if (process.env.NODE_ENV !== 'production') {
        logger.debug(`[SMTP] ${message}`);
      }
    },
    info: (message: string) => logger.info(`[SMTP] ${message}`),
    warn: (message: string) => logger.warn(`[SMTP] ${message}`),
    error: (message: string) => {
      logger.error(`[SMTP] ${message}`);
      // Don't throw, just log the error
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

// Alias for mailLogger to maintain compatibility
const mailLogger = logger.mailLogger;

// Enhanced SMTP Configuration for ZeptoMail
type ExtendedSMTPOptions = SMTPTransport.Options & {
  maxRetries?: number;
  retryDelay?: number;
  // Add custom options that don't exist in the base type
  disableFileAccess?: boolean;
  disableUrlAccess?: boolean;
  // Add socket options
  socket?: {
    keepAlive?: boolean;
    keepAliveDelay?: number;
    timeout?: number;
  };
  // Add pool options
  pool?: boolean;
  maxConnections?: number;
  maxMessages?: number;
  // Add log level
  logLevel?: 'debug' | 'info' | 'warn' | 'error' | 'fatal' | 'trace';
};

// Enhanced DNS resolution with retry and cache
const resolveWithRetry = async (hostname: string, maxRetries = 3): Promise<string> => {
  const { lookup } = require('dns').promises;
  
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const address = await lookup(hostname);
      return address.address;
    } catch (error) {
      if (attempt === maxRetries) throw error;
      await new Promise(resolve => setTimeout(resolve, 1000 * attempt)); // Exponential backoff
    }
  }
  throw new Error(`Failed to resolve ${hostname} after ${maxRetries} attempts`);
};

export const smtpConfig: ExtendedSMTPOptions = {
  // Connection settings with explicit values
  host: ENV.EMAIL_SMTP_HOST || "smtp.zeptomail.com",
  port: 587, // ZeptoMail recommends port 587 for STARTTLS
  secure: false, // Use STARTTLS
  ignoreTLS: false, // Important: set to false to upgrade with STARTTLS
  requireTLS: true, // Force TLS
  
  // Enhanced timeout settings
  connectionTimeout: 40000,  // 40 seconds for initial connection
  greetingTimeout: 15000,    // 15 seconds for greeting
  socketTimeout: 45000,      // 45 seconds for socket operations
  dnsTimeout: 15000,         // 15 seconds for DNS lookup
  
  // Retry configuration
  maxRetries: 3,            // Number of retries per message
  retryDelay: 2000,         // 2 seconds initial delay between retries
  
  // Authentication - these MUST be set in environment variables
  auth: {
    user: ENV.EMAIL_SMTP_USERNAME,
    pass: ENV.EMAIL_SMTP_PASSWORD,
  },
  
  // Connection identification
  name: "learnrithm.com",
  from: '\"Learnrithm AI\" <noreply@learnrithm.com>',
  
  // TLS/SSL settings
  tls: {
    rejectUnauthorized: false, // Accept self-signed certs
    minVersion: "TLSv1.2",
  },
  
  // Connection pooling configuration
  pool: true,
  maxConnections: 3,
  maxMessages: 100,
  
  // Debugging and logging
  debug: process.env.NODE_ENV !== 'production',
  logger: logger.mailLogger,
  // Socket options will be set in the transporter
};

// Enhanced DNS resolution with retry
const testDnsResolution = async (hostname: string, port: string | number, maxRetries = 3): Promise<boolean> => {
  const portNumber = typeof port === 'string' ? parseInt(port, 10) : port;
  const lookup = promisify(dns.lookup);
  
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      logger.info(`Testing DNS resolution for ${hostname}...`);
      try {
        const address = await lookup(hostname);
        logger.info(`Resolved ${hostname} to ${address.address}`);
        
        // Test TCP connection
        logger.info(`Testing TCP connection to ${address.address}:${portNumber}...`);
        const socket = new net.Socket();
        
        return await new Promise<boolean>((resolve) => {
          socket.setTimeout(10000); // 10 second timeout
          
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
      } catch (err: any) {
        logger.error(`DNS resolution failed for ${hostname}: ${err.message}`);
        return false;
      }
    } catch (err) {
      logger.error(`DNS Lookup failed (${attempt}/${maxRetries}):`, err);
      if (attempt === maxRetries) return false;
      await new Promise(resolve => setTimeout(resolve, 1000 * attempt)); // Exponential backoff
    }
  }
  return false;
};

// Function to send email with retry logic
const sendEmailWithRetry = async (transporter: Transporter, mailOptions: any, maxRetries = 3): Promise<SentMessageInfo> => {
  let lastError: Error | null = null;
  
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      logger.info(`Sending email attempt ${attempt}/${maxRetries} to ${mailOptions.to}`);
      const info = await transporter.sendMail(mailOptions);
      logger.info(`Email sent successfully to ${mailOptions.to} (attempt ${attempt})`);
      return info;
    } catch (error: any) {
      lastError = error;
      logger.error(`Email send failed (attempt ${attempt}/${maxRetries}): ${error.message}`, {
        code: error.code,
        command: error.command,
        to: mailOptions.to
      });
      
      if (attempt < maxRetries) {
        const delay = 1000 * Math.pow(2, attempt); // Exponential backoff
        logger.info(`Retrying in ${delay}ms...`);
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
  }
  
  throw lastError || new Error('Failed to send email after multiple attempts');
};

// Export the testSmtpConnection function for use in other modules
export const testSmtpConnection = async (): Promise<boolean> => {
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
        family: 4, // Force IPv4
        timeout: 10000 // 10 seconds timeout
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

// Create transport options with proper typing
const transportOptions: SMTPTransport.Options = {
  ...smtpConfig,
  // Disable file access for security
  disableFileAccess: true,
  disableUrlAccess: true,
  // Set timeouts
  connectionTimeout: 30000, // 30 seconds
  greetingTimeout: 30000,   // 30 seconds
  socketTimeout: 30000,     // 30 seconds
  // Ensure port is a number
  port: smtpConfig.port ? parseInt(String(smtpConfig.port), 10) : 587,
  // Retry configuration is handled by the sendEmailWithRetry function
} as SMTPTransport.Options;

// Verify SMTP connection on startup in production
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
    } catch (err: any) {
      logger.error(`Error verifying SMTP connection: ${err.message}`);
      process.exit(1);
    }
  }
};

// Run verification
verifyConnection();

// Create and export the transporter
export const transporter = nodemailer.createTransport(transportOptions);

// Monkey patch the socket creation to add our options
const originalCreateSocket = (transporter.transporter as any).createSocket;
if (originalCreateSocket) {
  (transporter.transporter as any).createSocket = function(...args: any[]) {
    const socket = originalCreateSocket.apply(this, args);
    if (socket) {
      socket.setKeepAlive(true, 10000);
      socket.setTimeout(30000);
    }
    return socket;
  };
}
