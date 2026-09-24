import crypto from 'crypto';
import { ENV } from '@/validations/envSchema';

/**
 * Paystack utility service for the Backend.
 *
 * Provides webhook signature verification, amount conversion, and
 * Paystack API helpers (manage link generation, etc.).
 */
class PaystackService {
  private readonly baseUrl = 'https://api.paystack.co';

  private get secretKey(): string {
    return ENV.PAYSTACK_SECRET_KEY ?? '';
  }

  // ── Webhook signature verification ───────────────────────────────
  verifyWebhookSignature(payload: string, signature: string): boolean {
    try {
      const secret = this.secretKey;

      if (!secret) {
        console.error('PAYSTACK_SECRET_KEY environment variable is not set');
        return false;
      }

      if (!signature) {
        console.error('No signature provided in webhook request');
        return false;
      }

      const expectedSignature = crypto
        .createHmac('sha512', secret)
        .update(payload)
        .digest('hex');

      const expectedBuffer = Buffer.from(expectedSignature, 'hex');
      const receivedBuffer = Buffer.from(signature, 'hex');

      if (expectedBuffer.length !== receivedBuffer.length) {
        console.error('Invalid webhook signature — length mismatch');
        return false;
      }

      const isValid = crypto.timingSafeEqual(expectedBuffer, receivedBuffer);

      if (!isValid) {
        console.error('Invalid webhook signature received');
      }

      return isValid;
    } catch (error) {
      console.error('Webhook signature verification failed:', error);
      return false;
    }
  }

  // ── Paystack API helpers ─────────────────────────────────────────
  async generateManageLink(subscriptionCode: string) {
    const response = await fetch(
      `${this.baseUrl}/subscription/${subscriptionCode}/manage/link`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.secretKey}`,
          'Content-Type': 'application/json',
        },
      },
    );

    if (!response.ok) {
      const errorData = await response.json();
      throw new Error(errorData.message || `HTTP ${response.status}`);
    }

    return response.json();
  }

  // ── Amount conversion helpers ────────────────────────────────────
  /**
   * Currency-aware minor-unit → major-unit conversion.
   * Paystack reports amounts in the currency's minor units (kobo for NGN,
   * cents for USD/GHS/ZAR/KES). See the module-level `convertFromMinorUnits`.
   */
  convertFromMinorUnits(amountInMinorUnits: number, currency?: string | null): number {
    return convertFromMinorUnits(amountInMinorUnits, currency);
  }

  /**
   * @deprecated NGN-only alias kept for older call sites — use
   * `convertFromMinorUnits(amount, currency)` so USD/GHS/etc. charges convert
   * with their own subunit.
   */
  convertFromKobo(amountInKobo: number): number {
    return amountInKobo / 100;
  }

  convertToKobo(amountInNaira: number): number {
    return Math.round(amountInNaira * 100);
  }
}

export const paystackService = new PaystackService();

// ── Currency-aware conversion (module-level, unit-testable) ─────────

/**
 * Minor units per major unit for currencies Paystack supports. NGN uses
 * kobo, USD/GHS/ZAR/KES use cents — all ×100 today, but the map makes the
 * per-currency subunit explicit and extensible (the live account transacts
 * in both NGN and USD: plans PLN_eyvleu5pikwqa55, PLN_fy2fwmvqy3z0ffl, …).
 */
export const PAYSTACK_CURRENCY_SUBUNITS: Record<string, number> = {
  NGN: 100,
  USD: 100,
  GHS: 100,
  ZAR: 100,
  KES: 100,
};

/**
 * Convert a Paystack amount in minor units (kobo/cents/…) to major units
 * using the transaction's own currency. Unknown currencies default to the
 * 100-subunit convention Paystack uses across its supported set.
 */
export function convertFromMinorUnits(
  amount: number,
  currency?: string | null,
): number {
  const code = (currency || 'NGN').trim().toUpperCase();
  const subunits = PAYSTACK_CURRENCY_SUBUNITS[code] ?? 100;
  return amount / subunits;
}
