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
  convertFromKobo(amountInKobo: number): number {
    return amountInKobo / 100;
  }

  convertToKobo(amountInNaira: number): number {
    return Math.round(amountInNaira * 100);
  }
}

export const paystackService = new PaystackService();
