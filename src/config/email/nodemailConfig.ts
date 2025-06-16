import nodemailer, { Transporter } from "nodemailer";
import SMTPTransport from "nodemailer/lib/smtp-transport";
import { ENV } from "../../validations/envSchema";

// ZeptoMail SMTP Configuration
export const smtpConfig: SMTPTransport.Options = {
  host: ENV.EMAIL_SMTP_HOST || "smtp.zeptomail.com",
  port: parseInt(`${ENV.EMAIL_SMTP_PORT || "587"}`, 10), // ZeptoMail recommends 587 (TLS)
  secure: parseInt(`${ENV.EMAIL_SMTP_PORT || "587"}`, 10) === 465, // `true` for 465 (SSL), `false` for 587 (TLS)
  auth: {
    user: ENV.EMAIL_SMTP_USERNAME || "emailapikey", // Fixed username for ZeptoMail
    pass: ENV.EMAIL_SMTP_PASSWORD || "", // ZeptoMail API key as password
  },
  // Add proper domain name to fix "Relaying disallowed" error
  name: "learnrithm.com", // Important for ZeptoMail to identify your domain!
  // Required for ZeptoMail to avoid localhost identification
  // This makes sure that the MAIL FROM command uses noreply@learnrithm.com, not emailapikey@localhost
  from: '"Learnrithm AI" <noreply@learnrithm.com>',
  // Add additional configuration for local IP/hostname handling
  localAddress: undefined, // Don't specify a local address/interface
  // TLS options to ensure proper connection
  tls: {
    // Do not fail on invalid certificates - useful in development
    rejectUnauthorized: ENV.NODE_ENV === "production",
  },  // Other options to make sure we get the best connection
  connectionTimeout: 30000 // 30 seconds timeout
};

// Create and export the transporter with the custom configuration
export const transporter: Transporter = nodemailer.createTransport(smtpConfig);
