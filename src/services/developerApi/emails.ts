/**
 * Emails to developer accounts: confirm the address, reset the password.
 * Sending never throws to the caller; a failed send is logged, and the
 * developer can ask for the email again.
 */
import { sendEmail } from '@/utils/emailUtils';
import logger from '@/utils/chalkLogger';
import { escapeHtml } from '@/services/telegramBot';
import { billingSender, dashboardOrigins, developerSender, founderIdentity, onboardingCallUrl, publicApiUrl } from './config';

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

async function send(to: string, subject: string, html: string, text: string, link: string, sender?: { from: string; replyTo: string }, attachments?: Array<{ filename: string; content: Buffer; contentType: string }>): Promise<void> {
  // Outside production there is usually no mail server: the link is logged so the flow can still be completed.
  if (process.env.NODE_ENV !== 'production') logger.info('DeveloperApi', `DEV email link for ${to}: ${link}`);
  try {
    // Account emails come from the developer address unless a letter names its own sender.
    const from = sender ?? { from: developerSender().from, replyTo: developerSender().email };
    await sendEmail({ to, subject, html, text, ...from, ...(attachments?.length ? { attachments } : {}) }, { kind: 'essential' });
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

/**
 * A personal note from the founder, sent once, when a developer confirms
 * their email. Written as a plain letter (no banner, no buttons) and sent
 * from the founder's own address, so a reply reaches a person.
 */
export function sendWelcomeEmail(to: string, name: string, company: string): Promise<void> {
  const founder = founderIdentity();
  const first = name.trim().split(/\s+/)[0] || 'there';
  const call = onboardingCallUrl();
  const dash = dashboardUrl();
  const paragraphs = [
    `Hi ${first},`,
    `I'm ${founder.firstName}, the founder of Learnrithm AI. I saw that you just set up a developer account for ${company}, and I wanted to thank you myself.`,
    `We built this so that any learning app can give its students a patient tutor without having to build one from scratch. Kito explains, sets questions from a student's own notes, writes courses, and keeps track of what each student has actually learned and what they are about to forget.`,
    `Here is the quickest way in:`,
    `1. Create an API key: ${dash}/#keys\n2. Send your first question (examples in Node, Python, PHP, Java, Go, C#, C++ and Ruby): ${dash}/docs\n3. Building with an AI coding assistant? Give it this page: ${publicApiUrl()}/llms.txt`,
    ...(call ? [`I would also like to help you get set up in person. Pick a 30-minute slot and we will go through what you are building and get your first integration working together: ${call}\nI take these calls on weekdays between 9 and 11pm West Africa Time. The page shows the times in your own time zone.`] : []),
    `If anything is confusing, or something you need is missing, just reply to this email. It comes straight to me.`,
    `${founder.name}\nFounder, Learnrithm AI`,
  ];
  const text = paragraphs.join('\n\n');
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.65;color:#0a0910;max-width:560px">${paragraphs
    .map((p) => `<p style="margin:0 0 16px">${escapeHtml(p).replace(/(https:\/\/[^\s<]+)/g, '<a href="$1" style="color:#0269e0">$1</a>').replace(/\n/g, '<br>')}</p>`)
    .join('')}</div>`;
  // The founder's name on the developer address; a reply goes to the founder.
  return send(to, `Welcome to Learnrithm AI, ${first}`, html, text, call || dash, { from: `${founder.name} <${developerSender().email}>`, replyTo: founder.email });
}

const money = (usd: number): string => `$${usd.toFixed(2)}`;

/** The wording of the credits letter, kept apart from sending so it can be read and tested. */
export function creditsLetter(input: { name: string; company: string; amountUsd: number; balanceUsd: number; kind: 'gift' | 'payment'; note?: string | null; hasReceipt?: boolean }): { subject: string; paragraphs: string[] } {
  const founder = founderIdentity();
  const given = input.name.trim().split(/\s+/)[0] || '';
  const first = given || 'there';
  const company = input.company.trim() || 'your';
  const whose = company === 'your' ? 'your' : `${company}'s`;
  const amount = money(input.amountUsd);
  const note = (input.note ?? '').trim();
  const opening =
    input.kind === 'gift'
      ? [
          `I've just added ${amount} in credits to ${whose} Learnrithm AI account. It is on me, and it is ready to use right now: there is nothing you need to do.`,
          ...(note && !/^credit/i.test(note) ? [`Why: ${note}`] : []),
        ]
      : [`Thank you. Your payment came through, and ${amount} in credits is now in ${whose} Learnrithm AI account, ready to use.${input.hasReceipt ? ' Your receipt is attached, and you can download it again from the billing page at any time.' : ''}`];
  const paragraphs = [
    `Hi ${first},`,
    ...opening,
    `Your balance is now ${money(input.balanceUsd)}. You can see it, and every call it pays for, here: ${dashboardUrl()}/#billing`,
    input.kind === 'gift'
      ? `I am really glad you are building with us. Each student who gets a patient explanation inside your app is the reason we made this, and it matters to me that you chose us for it.`
      : `It means a lot that you are putting your own money behind what we built. I do not take that lightly, and I want every dollar of it to turn into students who understand something they did not before.`,
    `If you get stuck, or there is something you wish the API did, reply to this email. It comes straight to me, and I read every one.`,
    `${founder.name}\nFounder, Learnrithm AI`,
  ];
  return { subject: input.kind === 'gift' ? `${given ? `${given}, ` : ''}I added ${amount} to your Learnrithm AI account` : `Thank you${given ? `, ${given}` : ''}: ${amount} in credits is ready`, paragraphs };
}

/**
 * A short personal note from the founder when credits land on an account: a gift from us, or a payment of theirs.
 * Same plain-letter form and sender as the welcome email, so a reply reaches a person.
 */
export function sendCreditsEmail(to: string, input: Parameters<typeof creditsLetter>[0], receipt?: { filename: string; content: Buffer }): Promise<void> {
  const founder = founderIdentity();
  const { subject, paragraphs } = creditsLetter(input);
  const text = paragraphs.join('\n\n');
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.65;color:#0a0910;max-width:560px">${paragraphs
    .map((p) => `<p style="margin:0 0 16px">${escapeHtml(p).replace(/(https:\/\/[^\s<]+)/g, '<a href="$1" style="color:#0269e0">$1</a>').replace(/\n/g, '<br>')}</p>`)
    .join('')}</div>`;
  // A payment is a billing email; a gift is a letter from the founder on the developer address.
  const sender = input.kind === 'payment' ? { from: `${founder.name} <${billingSender().email}>`, replyTo: billingSender().email } : { from: `${founder.name} <${developerSender().email}>`, replyTo: founder.email };
  return send(to, subject, html, text, `${dashboardUrl()}/#billing`, sender, receipt ? [{ ...receipt, contentType: 'application/pdf' }] : undefined);
}

/**
 * Sent when the webhook address is set or changed with an API key (not from the dashboard, where the owner is
 * the one doing it). A stolen key could point events at someone else's server; this is how the owner finds out.
 */
export function sendWebhookChangedEmail(to: string, name: string, url: string): Promise<void> {
  const link = `${dashboardUrl()}/#webhooks`;
  const first = name.trim().split(/\s+/)[0] || 'there';
  const body = `Hi ${first}, the webhook address on your Learnrithm AI for Developers account was just set with one of your API keys. Events will now be sent to: ${url}`;
  const note = 'If you or your team did this, there is nothing to do. If not, revoke the key on the API keys page and remove the webhook, then reply to this email.';
  return send(to, 'Your Learnrithm webhook address was changed', layout('Webhook address changed', body, { label: 'Review webhooks', url: link }, note), `${body}\n\n${link}\n\n${note}`, link);
}
