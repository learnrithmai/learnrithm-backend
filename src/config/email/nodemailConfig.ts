import nodemailer, { Transporter } from "nodemailer";
import SMTPTransport from "nodemailer/lib/smtp-transport";
import { ENV } from "../../validations/envSchema";

// ZeptoMail SMTP Configuration
export const smtpConfig: SMTPTransport.Options = {
  // Connection settings
  host: ENV.EMAIL_SMTP_HOST || "smtp.zeptomail.com",
  port: parseInt(`${ENV.EMAIL_SMTP_PORT || "587"}`, 10),
  secure: parseInt(`${ENV.EMAIL_SMTP_PORT || "587"}`, 10) === 465,
  
  // Authentication
  auth: {
    user: ENV.EMAIL_SMTP_USERNAME || "emailapikey",
    pass: ENV.EMAIL_SMTP_PASSWORD || "",
  },
  
  // Connection settings
  name: "learnrithm.com",
  from: '"Learnrithm AI" <noreply@learnrithm.com>',
  
  // Timeout settings (in milliseconds)
  connectionTimeout: 60000,    // 60 seconds (increased from 30s)
  greetingTimeout: 30000,      // 30 seconds for SMTP greeting
  socketTimeout: 90000,        // 90 seconds for socket timeout
  dnsTimeout: 10000,           // 10 seconds for DNS lookup
  
  // TLS/SSL settings
  tls: {
    rejectUnauthorized: ENV.NODE_ENV === "production",
    minVersion: "TLSv1.2"
  },
  
  // Debugging
  debug: ENV.NODE_ENV === "development",
  logger: ENV.NODE_ENV === "development"
};

// Create and export the transporter with the custom configuration
export const transporter: Transporter = nodemailer.createTransport(smtpConfig);
