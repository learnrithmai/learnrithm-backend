import nodemailer, { Transporter } from "nodemailer";
import SMTPTransport from "nodemailer/lib/smtp-transport";
import { ENV } from "../../validations/envSchema";

//? ZeptoMail SMTP Configuration
export const smtpConfig: SMTPTransport.Options = {
  host: ENV.EMAIL_SMTP_HOST || "smtp.zeptomail.com",
  port: parseInt(`${ENV.EMAIL_SMTP_PORT || 587}`, 10), // ZeptoMail recommends 587 (TLS)
  secure: ENV.EMAIL_SMTP_PORT === 465, // `true` for 465 (SSL), `false` for 587 (TLS)
  auth: {
    user: ENV.EMAIL_SMTP_USERNAME || "emailapikey", // Fixed username for ZeptoMail
    pass: ENV.EMAIL_SMTP_PASSWORD || "", // ZeptoMail API key as password
  },
};

export const transporter: Transporter = nodemailer.createTransport(smtpConfig);
