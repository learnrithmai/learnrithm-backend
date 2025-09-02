import nodemailer, { Transporter, SentMessageInfo } from "nodemailer";
import SMTPTransport from "nodemailer/lib/smtp-transport";
import { ENV } from "../../validations/envSchema";
import dns from "dns";
// Simple logger implementation if not available
const logger = {
  info: (...args: any[]) => console.log('[INFO]', ...args),
  error: (...args: any[]) => console.error('[ERROR]', ...args),
  warn: (...args: any[]) => console.warn('[WARN]', ...args)
};
import { promisify } from 'util';
import net from 'net';

// Enhanced SMTP Configuration for ZeptoMail
type ExtendedSMTPOptions = SMTPTransport.Options & {
  maxRetries?: number;
  retryDelay?: number;
};

export const smtpConfig: ExtendedSMTPOptions = {
  // Connection settings with explicit values
  host: ENV.EMAIL_SMTP_HOST || "smtp.zeptomail.com",
  port: parseInt(String(ENV.EMAIL_SMTP_PORT || "587"), 10),
  secure: false, // Start with plain text and upgrade to secure
  ignoreTLS: false, // Important: set to false to upgrade with STARTTLS
  requireTLS: true, // Force TLS
  
  // Timeout settings (in milliseconds)
  connectionTimeout: 60000, // 60 seconds for initial connection
  greetingTimeout: 30000,   // 30 seconds for greeting
  socketTimeout: 60000,     // 60 seconds for socket operations
  dnsTimeout: 10000,       // 10 seconds for DNS lookup
  
  // Retry configuration
  maxRetries: 3,           // Number of retries per message
  retryDelay: 1000,        // Initial delay between retries in ms
  
  // Authentication
  auth: {
    user: ENV.EMAIL_SMTP_USERNAME || "emailapikey",
    pass: ENV.EMAIL_SMTP_PASSWORD || "",
  },
  
  // Connection identification
  name: "learnrithm.com",
  from: '"Learnrithm AI" <noreply@learnrithm.com>',
  
  // TLS/SSL settings
  tls: {
    rejectUnauthorized: true,  // Always verify the certificate
    minVersion: "TLSv1.2",
    ciphers: 'HIGH:!aNULL:!eNULL:!EXPORT:!DES:!RC4:!MD5:!PSK:!SRP:!CAMELLIA',
  },
  
  // Debugging
  debug: process.env.NODE_ENV !== 'production', // Enable debug in non-production
  logger: true,
};

// Enhanced DNS resolution with retry
const testDnsResolution = async (hostname: string, port: number, maxRetries = 3): Promise<boolean> => {
  const lookup = promisify(dns.lookup);
  
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const result = await lookup(hostname);
      logger.info(`DNS Resolution (${attempt}/${maxRetries}): ${hostname} resolved to ${result.address}`);
      
      // Test TCP connection
      const socket = net.createConnection({
        host: result.address,
        port: port,
        timeout: 10000 // 10 seconds timeout
      });
      
      return await new Promise((resolve) => {
        socket.on('connect', () => {
          logger.info(`Successfully connected to ${hostname}:${port}`);
          socket.end();
          resolve(true);
        });
        
        socket.on('error', (err) => {
          logger.error(`Connection test failed (${attempt}/${maxRetries}):`, err);
          resolve(false);
        });
        
        socket.on('timeout', () => {
          logger.error(`Connection timed out to ${hostname}:${port}`);
          socket.destroy();
          resolve(false);
        });
      });
      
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
      logger.error(`Email send failed (attempt ${attempt}/${maxRetries}):`, {
        error: error.message,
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

// Create transport options with proper typing
const transportOptions: SMTPTransport.Options & { pool?: boolean; maxConnections?: number; maxMessages?: number } = {
  ...smtpConfig,
  // Pooling configuration
  pool: true,
  maxConnections: 5,
  maxMessages: 100,
  // Socket options
  disableFileAccess: true,
  disableUrlAccess: true
};

// Create and export the transporter
export const transporter = nodemailer.createTransport(transportOptions);

// Verify connection on startup
const verifyConnection = async () => {
  try {
    // Test DNS and TCP connection first
    const host = smtpConfig.host || 'smtp.zeptomail.com';
    const port = smtpConfig.port || 587;
    
    const dnsOk = await testDnsResolution(host, port);
    if (!dnsOk) {
      logger.error('❌ DNS/Connection test failed. Emails may not be sent.');
      return;
    }
    
    // Then verify SMTP connection
    await transporter.verify();
    logger.info('✅ SMTP connection verified successfully');
  } catch (error) {
    logger.error('❌ SMTP verification failed:', error);
  }
};

// Run verification in production
if (process.env.NODE_ENV === 'production') {
  verifyConnection().catch(err => {
    logger.error('Startup verification failed:', err);
  });
}
