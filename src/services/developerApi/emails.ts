/**
 * Emails to developer accounts: confirm the address, reset the password.
 * Sending never throws to the caller; a failed send is logged, and the
 * developer can ask for the email again.
 */
import { sendEmail } from '@/utils/emailUtils';
import logger from '@/utils/chalkLogger';
import { escapeHtml } from '@/services/telegramBot';
import { dashboardOrigins } from './config';

export function dashboardUrl(): string {
  return dashboardOrigins()[0] || 'https://developers.learnrithm.com';
}

function layout(heading: string, body: string, button: { label: string; url: string }, note: string): string {
  return `<div style="font-family:Arial,Helvetica,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#0a0910">
  <h2 style="margin:0 0 12px">${escapeHtml(heading)}</h2>
  <p style="line-height:1.6;margin:0 0 20px">${escapeHtml(body)}</p>
  <p style="margin:0 0 20px"><a href="${escapeHtml(button.url)}" style="background:#0269e0;color:#fff;text-decoration:none;padding:12px 20px;border-radius:10px;display:inline-block;font-weight:bold">${escapeHtml(button.label)}</a></p>
  <p style="line-height:1.6;color:#6c6b70;font-size:13px;margin:0 0 8px">If the button does not work, copy this address into your browser:<br>${escapeHtml(button.url)}</p>
  <p style="line-height:1.6;color:#6c6b70;font-size:13px;margin:0">${escapeHtml(note)}</p>
</div>`;
}

async function send(to: string, subject: string, html: string, text: string, link: string): Promise<void> {
  // Outside production there is usually no mail server: the link is logged so the flow can still be completed.
  if (process.env.NODE_ENV !== 'production') logger.info('DeveloperApi', `DEV email link for ${to}: ${link}`);
  try {
    await sendEmail({ to, subject, html, text }, { kind: 'essential' });
  } catch (error) {
    logger.error('DeveloperApi', `email "${subject}" not sent: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function sendVerificationEmail(to: string, name: string, token: string): Promise<void> {
  const url = `${dashboardUrl()}/?verify=${encodeURIComponent(token)}`;
  const body = `Hi ${name}, confirm this email address to create API keys and add credits on Learnrithm AI for Developers.`;
  const note = 'This link works for 24 hours. If you did not create this account, you can ignore this email.';
  return send(to, 'Confirm your email for Learnrithm AI for Developers', layout('Confirm your email', body, { label: 'Confirm email', url }, note), `${body}\n\n${url}\n\n${note}`, url);
}

export function sendPasswordResetEmail(to: string, name: string, token: string): Promise<void> {
  const url = `${dashboardUrl()}/?reset=${encodeURIComponent(token)}`;
  const body = `Hi ${name}, we received a request to reset the password for your Learnrithm AI for Developers account.`;
  const note = 'This link works for one hour and only once. If you did not ask for it, ignore this email: your password stays the same.';
  return send(to, 'Reset your Learnrithm AI for Developers password', layout('Reset your password', body, { label: 'Choose a new password', url }, note), `${body}\n\n${url}\n\n${note}`, url);
}
