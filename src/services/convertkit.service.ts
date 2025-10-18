import { ENV } from '@/validations/envSchema';
import { pinoLog as logger } from '@/config/logging/pinoConfig';

// ConvertKit API Types
interface ConvertKitSubscriber {
  email_address: string;
  first_name?: string;
  state?: 'active' | 'inactive';
  tags?: string[];
}

interface ConvertKitSubscriberResponse {
  subscriber: {
    id: number;
    email_address: string;
    first_name?: string;
    state: string;
    created_at: string;
    fields?: Record<string, any>;
  };
}

interface ConvertKitFormResponse {
  success: boolean;
  message?: string;
}

interface ConvertKitError {
  message: string;
  status?: number;
}

class ConvertKitService {
  private readonly baseUrl = 'https://api.kit.com/v4';
  private readonly apiKey: string;
  private readonly formId?: string;
  private readonly sequenceId?: string;
  private readonly rateLimitDelay = 1000; // 1 second between requests
  private lastRequestTime = 0;

  constructor() {
    this.apiKey = ENV.CONVERTKIT_API_KEY || '';
    this.formId = ENV.CONVERTKIT_FORM_ID;
    this.sequenceId = ENV.CONVERTKIT_SEQUENCE_ID;

    if (!this.apiKey) {
      logger.warn('ConvertKit API key not configured. Newsletter integration will be skipped.');
    }
  }

  /**
   * Implement rate limiting for ConvertKit API calls
   * ConvertKit allows 120 requests per 60 seconds per API key
   */
  private async enforceRateLimit(): Promise<void> {
    const now = Date.now();
    const timeSinceLastRequest = now - this.lastRequestTime;

    if (timeSinceLastRequest < this.rateLimitDelay) {
      const waitTime = this.rateLimitDelay - timeSinceLastRequest;
      logger.debug(`ConvertKit - Rate limiting: waiting ${waitTime}ms`);
      await new Promise(resolve => setTimeout(resolve, waitTime));
    }

    this.lastRequestTime = Date.now();
  }

  /**
   * Retry logic with exponential backoff for ConvertKit API calls
   */
  private async retryWithBackoff<T>(
    operation: () => Promise<T>,
    maxRetries: number = 3,
    initialDelay: number = 1000
  ): Promise<T> {
    let lastError: Error;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await operation();
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));

        // Don't retry on certain errors
        if (error instanceof Error) {
          const status = (error as any).status;
          if (status === 401 || status === 403 || status === 422) {
            throw error; // Invalid API key, forbidden, or bad request - don't retry
          }
        }

        if (attempt === maxRetries) {
          throw lastError;
        }

        // Exponential backoff: 1s, 2s, 4s
        const delay = initialDelay * Math.pow(2, attempt);
        logger.warn(`ConvertKit - Retry attempt ${attempt + 1}/${maxRetries + 1} after ${delay}ms delay:`, {
          error: lastError.message,
        });

        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }

    throw lastError!;
  }

  /**
   * Create a subscriber in ConvertKit (Step 1 of the process)
   * @param email - User's email address
   * @param firstName - User's first name (optional)
   * @returns Promise that resolves when subscriber is created
   */
  private async createSubscriber(email: string, firstName?: string): Promise<number> {
    if (!this.apiKey) {
      throw new Error('ConvertKit API key not configured');
    }

    const subscriberData: ConvertKitSubscriber = {
      email_address: email.toLowerCase(),
      first_name: firstName || '',
      state: 'active', // Set to active for immediate confirmation (no email confirmation needed)
    };

    return this.retryWithBackoff(async () => {
      await this.enforceRateLimit();

      try {
        logger.info(`ConvertKit - Creating subscriber: ${email}`);

        const response = await fetch(`${this.baseUrl}/subscribers`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Kit-Api-Key': this.apiKey,
          },
          body: JSON.stringify(subscriberData),
        });

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({}));
          const error = new Error(`ConvertKit API error: ${response.status} ${response.statusText} - ${errorData.message || 'Unknown error'}`);
          (error as any).status = response.status;
          throw error;
        }

        const data: ConvertKitSubscriberResponse = await response.json();
        logger.info(`ConvertKit - Subscriber created successfully: ${email} (ID: ${data.subscriber.id})`);

        return data.subscriber.id;
      } catch (error) {
        logger.error(`ConvertKit - Error creating subscriber ${email}:`, error);
        throw error;
      }
    });
  }

  /**
   * Add a subscriber to a form (Step 2 of the process - preferred for newsletters)
   * @param email - User's email address
   * @param firstName - User's first name (optional)
   * @param referrer - Optional referrer URL for tracking
   * @returns Promise that resolves when subscriber is added to form
   */
  private async addSubscriberToForm(email: string, firstName?: string, referrer?: string): Promise<void> {
    if (!this.apiKey || !this.formId) {
      throw new Error('ConvertKit API key and form ID are required');
    }

    const formData = {
      email_address: email.toLowerCase(),
      first_name: firstName || '',
      referrer: referrer || 'https://learnrithm.ai/signup',
    };

    return this.retryWithBackoff(async () => {
      await this.enforceRateLimit();

      try {
        logger.info(`ConvertKit - Adding subscriber to form: ${email}`);

        const response = await fetch(`${this.baseUrl}/forms/${this.formId}/subscribers`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Kit-Api-Key': this.apiKey,
          },
          body: JSON.stringify(formData),
        });

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({}));
          const error = new Error(`ConvertKit API error: ${response.status} ${response.statusText} - ${errorData.message || 'Unknown error'}`);
          (error as any).status = response.status;
          throw error;
        }

        const data: ConvertKitFormResponse = await response.json();
        logger.info(`ConvertKit - Subscriber added to form successfully: ${email}`);
      } catch (error) {
        logger.error(`ConvertKit - Error adding subscriber to form ${email}:`, error);
        throw error;
      }
    });
  }

  /**
   * Add a subscriber to a sequence (Alternative approach)
   * @param email - User's email address
   * @param firstName - User's first name (optional)
   * @returns Promise that resolves when subscriber is added to sequence
   */
  private async addSubscriberToSequence(email: string, firstName?: string): Promise<void> {
    if (!this.apiKey || !this.sequenceId) {
      throw new Error('ConvertKit API key and sequence ID are required');
    }

    const sequenceData = {
      email_address: email.toLowerCase(),
      first_name: firstName || '',
    };

    return this.retryWithBackoff(async () => {
      await this.enforceRateLimit();

      try {
        logger.info(`ConvertKit - Adding subscriber to sequence: ${email}`);

        const response = await fetch(`${this.baseUrl}/sequences/${this.sequenceId}/subscribers`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Kit-Api-Key': this.apiKey,
          },
          body: JSON.stringify(sequenceData),
        });

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({}));
          const error = new Error(`ConvertKit API error: ${response.status} ${response.statusText} - ${errorData.message || 'Unknown error'}`);
          (error as any).status = response.status;
          throw error;
        }

        const data: ConvertKitFormResponse = await response.json();
        logger.info(`ConvertKit - Subscriber added to sequence successfully: ${email}`);
      } catch (error) {
        logger.error(`ConvertKit - Error adding subscriber to sequence ${email}:`, error);
        throw error;
      }
    });
  }

  /**
   * Main method to add a user to the ConvertKit newsletter
   * This method handles the complete ConvertKit integration process
   * @param email - User's email address
   * @param firstName - User's first name (optional)
   * @param referrer - Optional referrer URL for tracking
   * @returns Promise that resolves when the operation completes (success or failure)
   */
  async addSubscriberToNewsletter(email: string, firstName?: string, referrer?: string): Promise<void> {
    // Early return if ConvertKit is not configured
    if (!this.apiKey) {
      logger.info('ConvertKit - API key not configured, skipping newsletter subscription');
      return;
    }

    // Validate email format
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      logger.warn(`ConvertKit - Invalid email format: ${email}`);
      throw new Error('Invalid email format');
    }

    try {
      // Determine which integration method to use (form vs sequence)
      if (this.formId) {
        // Use form-based approach (recommended for newsletters)
        await this.createSubscriber(email, firstName);
        await this.addSubscriberToForm(email, firstName, referrer);
      } else if (this.sequenceId) {
        // Use sequence-based approach
        await this.createSubscriber(email, firstName);
        await this.addSubscriberToSequence(email, firstName);
      } else {
        logger.warn('ConvertKit - Neither form ID nor sequence ID configured, skipping newsletter subscription');
        return;
      }

      logger.info(`ConvertKit - Successfully subscribed ${email} to newsletter`);
    } catch (error) {
      // Log the error but don't throw - this is a non-blocking operation
      logger.error(`ConvertKit - Failed to subscribe ${email} to newsletter:`, {
        error: error instanceof Error ? error.message : String(error),
        email,
        firstName,
        formId: this.formId,
        sequenceId: this.sequenceId,
      });

      // Re-throw for caller to handle if needed
      throw error;
    }
  }

  /**
   * Check if ConvertKit integration is properly configured
   * @returns Boolean indicating if the service is ready to use
   */
  isConfigured(): boolean {
    return Boolean(this.apiKey && (this.formId || this.sequenceId));
  }

  /**
   * Get the current configuration status for debugging
   * @returns Object with configuration details (without sensitive data)
   */
  getConfigurationStatus(): {
    configured: boolean;
    hasApiKey: boolean;
    hasFormId: boolean;
    hasSequenceId: boolean;
    integrationMethod: string | null;
  } {
    return {
      configured: this.isConfigured(),
      hasApiKey: Boolean(this.apiKey),
      hasFormId: Boolean(this.formId),
      hasSequenceId: Boolean(this.sequenceId),
      integrationMethod: this.formId ? 'form' : this.sequenceId ? 'sequence' : null,
    };
  }
}

// Export singleton instance
export const convertKitService = new ConvertKitService();

// Export the class for testing purposes
export { ConvertKitService };
