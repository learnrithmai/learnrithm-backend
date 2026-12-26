/**
 * Payment receipts for developer top-ups: a one-page PDF in Learnrithm's
 * colours, attached to the thank-you email and downloadable from the billing
 * page and the API.
 *
 * A receipt is made from the ledger entry of a payment, never from anything
 * the caller sends, and only for payments (`type: 'topup'`): credits given by
 * Learnrithm are not purchases and get no receipt.
 *
 * It is a receipt for a payment, not a tax invoice. Card payments outside
 * Africa go through Polar, which is the merchant of record and issues its own
 * invoice; the receipt says so.
 */
import crypto from 'crypto';
import PDFDocument from 'pdfkit';
import { LOGO_PNG_BASE64 } from './brandLogo';
import { dashboardOrigins, founderIdentity } from './config';
import type { DevAccount, LedgerEntry, Partner } from './store';

const BLUE = '#0f67f1';
const INK = '#0a0910';
const MUTED = '#6c6b70';
const LINE = '#e4e3e8';
const PAPER = '#f6f7fb';

export interface Receipt {
  number: string;
  /** When the payment was credited (ms). */
  at: number;
  company: string;
  contactName: string | null;
  contactEmail: string | null;
  country: string | null;
  /** Credits bought, in US dollars. */
  creditUsd: number;
  /** What the payer was charged, in the currency they paid in. */
  paid: { amount: number; currency: string } | null;
  /** Naira per dollar used at checkout, when paid in naira. */
  rate: number | null;
  provider: 'paystack' | 'polar';
  reference: string;
}

/** The receipt number: stable for a payment, and not guessable from another one. */
export function receiptNumber(entry: Pick<LedgerEntry, '_id' | 'at'>): string {
  const day = new Date(entry.at).toISOString().slice(0, 10).replace(/-/g, '');
  return `LRN-${day}-${crypto.createHash('sha256').update(entry._id).digest('hex').slice(0, 8).toUpperCase()}`;
}

/** "NG" -> "Nigeria". The code itself when the name is not known. */
function countryName(code: string | null | undefined): string | null {
  if (!code) return null;
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' }).of(code.toUpperCase()) ?? code;
  } catch {
    return code;
  }
}

/** Null for anything that is not a payment. */
export function receiptFor(entry: LedgerEntry, partner: Partner, account: DevAccount | null): Receipt | null {
  if (entry.type !== 'topup' || (entry.provider !== 'paystack' && entry.provider !== 'polar') || entry.amountMicros <= 0) return null;
  const creditUsd = entry.amountMicros / 1_000_000;
  const paidMinor = Number(entry.paidMinor);
  const askedMinor = Number(entry.askedMinor);
  const currency = (entry.paidCurrency ?? (entry.provider === 'paystack' ? 'NGN' : 'USD')).toUpperCase();
  return {
    number: receiptNumber(entry),
    at: entry.at,
    company: partner.name,
    contactName: account?.name ?? null,
    contactEmail: account?.email ?? partner.email ?? null,
    country: countryName(partner.country),
    creditUsd,
    paid: Number.isFinite(paidMinor) && paidMinor > 0 ? { amount: paidMinor / 100, currency } : entry.provider === 'polar' ? { amount: creditUsd, currency: 'USD' } : null,
    rate: entry.provider === 'paystack' && Number.isFinite(askedMinor) && askedMinor > 0 && creditUsd > 0 ? Math.round(askedMinor / creditUsd) / 100 : null,
    provider: entry.provider,
    reference: entry.reference ?? entry._id.replace(/^(paystack|polar):/, ''),
  };
}

const money = (amount: number, currency: string): string =>
  `${currency === 'USD' ? '$' : `${currency} `}${amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export const receiptFileName = (receipt: Receipt): string => `Learnrithm-AI-receipt-${receipt.number}.pdf`;

/**
 * Who the receipt is from. DEVELOPER_RECEIPT_SELLER can hold the registered name, address and tax number, one
 * line per `|`; until it is set the receipt carries the trading name and how to reach us, and nothing invented.
 */
function sellerLines(): string[] {
  const set = (process.env.DEVELOPER_RECEIPT_SELLER ?? '').split('|').map((l) => l.trim()).filter(Boolean).slice(0, 6);
  if (set.length) return set;
  return ['Learnrithm AI', (dashboardOrigins()[0] || 'https://developers.learnrithm.com').replace(/^https?:\/\//, ''), founderIdentity().email];
}

/** The fields shown on the receipt, in order, so the wording can be tested without reading a PDF. */
export function receiptLines(receipt: Receipt): Array<[string, string]> {
  const date = new Date(receipt.at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  const fee = receipt.paid && receipt.rate ? receipt.paid.amount - receipt.creditUsd * receipt.rate : 0;
  return [
    ['Receipt number', receipt.number],
    ['Date paid', `${date} (UTC)`],
    ['Paid with', receipt.provider === 'paystack' ? 'Paystack' : 'Card, through Polar'],
    ['Payment reference', receipt.reference],
    ...(receipt.rate ? ([['Exchange rate', `NGN ${receipt.rate.toLocaleString('en-US', { maximumFractionDigits: 2 })} per $1`]] as Array<[string, string]>) : []),
    ...(fee >= 0.01 && receipt.paid ? ([['Payment processing fee', money(fee, receipt.paid.currency)]] as Array<[string, string]>) : []),
  ];
}

/** Draws the receipt. Standard fonts only (no naira sign in them, hence "NGN"). */
export function renderReceiptPdf(receipt: Receipt): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margin: 56,
      info: { Title: `Receipt ${receipt.number}`, Author: 'Learnrithm AI', Subject: 'Payment receipt for Learnrithm AI API credits' },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const left = 56;
    const right = doc.page.width - 56;
    const width = right - left;

    // Header: mark and name on the left, "Receipt" and its number on the right.
    doc.rect(0, 0, doc.page.width, 8).fill(BLUE);
    doc.image(Buffer.from(LOGO_PNG_BASE64, 'base64'), left, 44, { width: 36 });
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(17).text('Learnrithm AI', left + 48, 48, { lineBreak: false });
    doc.fillColor(MUTED).font('Helvetica').fontSize(9.5).text('for Developers', left + 48, 68, { lineBreak: false });
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(24).text('Receipt', left, 44, { width, align: 'right' });
    doc.fillColor(MUTED).font('Helvetica').fontSize(9.5).text(receipt.number, left, 74, { width, align: 'right' });

    // Paid banner.
    const paidText = receipt.paid ? money(receipt.paid.amount, receipt.paid.currency) : money(receipt.creditUsd, 'USD');
    doc.roundedRect(left, 112, width, 74, 10).fill(PAPER);
    doc.fillColor(MUTED).font('Helvetica').fontSize(9.5).text('AMOUNT PAID', left + 20, 128, { characterSpacing: 0.6 });
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(26).text(paidText, left + 20, 143, { lineBreak: false });
    doc.roundedRect(right - 92, 136, 72, 26, 13).fill(BLUE);
    doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(11).text('PAID', right - 92, 144, { width: 72, align: 'center', characterSpacing: 1 });

    // From / to.
    const half = width / 2 - 12;
    let y = 214;
    doc.fillColor(MUTED).font('Helvetica').fontSize(9).text('FROM', left, y, { characterSpacing: 0.6 });
    doc.text('RECEIVED FROM', left + half + 24, y, { characterSpacing: 0.6 });
    y += 16;
    const seller = sellerLines();
    const buyer = [receipt.company || 'Developer account', receipt.contactName, receipt.contactEmail, receipt.country].filter((v): v is string => !!v);
    const column = (lines: string[], x: number): number => {
      let cy = y;
      lines.forEach((line, i) => {
        doc.fillColor(i === 0 ? INK : MUTED).font(i === 0 ? 'Helvetica-Bold' : 'Helvetica').fontSize(i === 0 ? 11.5 : 10).text(line, x, cy, { width: half, ellipsis: true, height: 14 });
        cy += i === 0 ? 17 : 14;
      });
      return cy;
    };
    y = Math.max(column(seller, left), column(Array.from(new Set(buyer)), left + half + 24)) + 22;

    // The one line bought.
    doc.moveTo(left, y).lineTo(right, y).lineWidth(1).strokeColor(LINE).stroke();
    y += 12;
    doc.fillColor(MUTED).font('Helvetica').fontSize(9).text('DESCRIPTION', left, y, { characterSpacing: 0.6 });
    doc.text('AMOUNT', left, y, { width, align: 'right', characterSpacing: 0.6 });
    y += 20;
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(11.5).text('Learnrithm AI API credits', left, y, { width: width - 120 });
    doc.font('Helvetica-Bold').text(money(receipt.creditUsd, 'USD'), left, y, { width, align: 'right' });
    y += 17;
    doc.fillColor(MUTED).font('Helvetica').fontSize(10).text('Prepaid credits, used as your students learn. Added to your balance in full.', left, y, { width: width - 120 });
    y += 34;
    doc.moveTo(left, y).lineTo(right, y).strokeColor(LINE).stroke();
    y += 18;

    // Details.
    for (const [label, value] of receiptLines(receipt)) {
      doc.fillColor(MUTED).font('Helvetica').fontSize(10).text(label, left, y, { width: 170 });
      doc.fillColor(INK).font('Helvetica').fontSize(10).text(value, left + 170, y, { width: width - 170, align: 'right' });
      y += 19;
    }
    y += 6;
    doc.moveTo(left, y).lineTo(right, y).strokeColor(LINE).stroke();
    y += 16;
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(12).text('Total paid', left, y);
    doc.text(paidText, left, y, { width, align: 'right' });
    y += 20;
    doc.fillColor(MUTED).font('Helvetica').fontSize(10).text('Credits added to your balance', left, y);
    doc.text(money(receipt.creditUsd, 'USD'), left, y, { width, align: 'right' });

    // Footer.
    const note =
      receipt.provider === 'polar'
        ? 'This confirms your payment. Card payments are processed by Polar, the merchant of record, which sends its own tax invoice.'
        : 'This is a receipt for your payment. It is not a tax invoice.';
    doc.fillColor(MUTED).font('Helvetica').fontSize(9).text(`${note} Questions about this payment? Reply to the email it came with, or write to ${founderIdentity().email}.`, left, doc.page.height - 112, { width, align: 'center', lineGap: 2 });
    doc.fillColor(BLUE).font('Helvetica-Bold').fontSize(9).text('Thank you for building with Learnrithm AI.', left, doc.page.height - 76, { width, align: 'center' });

    doc.end();
  });
}
