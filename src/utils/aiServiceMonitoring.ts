// src/utils/aiServiceMonitoring.ts
import * as Sentry from '@sentry/node';

/**
 * AI Service Performance Thresholds
 */
const AI_SLOW_THRESHOLD_MS = 10000; // 10 seconds
const AI_WARNING_THRESHOLD_MS = 5000; // 5 seconds

/**
 * AI Service Types
 */
export type AIServiceType = 'openai' | 'langchain' | 'respan';
export type AIOperationType =
  | 'chat_completion'
  | 'stream_chat'
  | 'course_generation'
  | 'quiz_generation'
  | 'content_generation'
  | 'analysis'
  | 'chain_of_thought'
  | 'title_generation'
  | 'suggestions';

/**
 * Monitor AI service call with performance tracking and error handling
 */
export const monitoredAICall = async <T>(
  service: AIServiceType,
  operation: AIOperationType,
  aiFunction: () => Promise<T>,
  metadata?: Record<string, any>
): Promise<T> => {
  const startTime = Date.now();

  return await Sentry.startSpan(
    {
      op: `ai.${service}`,
      name: `AI: ${operation}`,
      attributes: {
        service,
        operation,
        ...metadata,
      },
    },
    async (span) => {
      try {
        // Add AI call breadcrumb
        Sentry.addBreadcrumb({
          category: 'ai_service',
          message: `Starting AI call: ${service}.${operation}`,
          level: 'info',
          data: {
            service,
            operation,
            ...metadata,
          },
        });

        // Execute the AI function
        const result = await aiFunction();

        const duration = Date.now() - startTime;
        span?.setAttribute('duration_ms', duration);
        span?.setAttribute('success', true);

        // Log slow AI calls
        if (duration > AI_SLOW_THRESHOLD_MS) {
          span?.setStatus({ code: 2, message: 'internal_error' }); // SpanStatus.INTERNAL_ERROR
          Sentry.captureMessage(`Slow AI Call: ${service}.${operation} took ${duration}ms`, {
            level: 'warning',
            tags: {
              service,
              operation,
              duration_ms: duration,
            },
            extra: {
              metadata,
              duration_ms: duration,
            },
          });
        } else if (duration > AI_WARNING_THRESHOLD_MS) {
          span?.setStatus({ code: 1, message: 'ok' }); // SpanStatus.OK
          // Add breadcrumb for warning-level calls
          Sentry.addBreadcrumb({
            category: 'ai_service',
            message: `AI call warning: ${service}.${operation} took ${duration}ms`,
            level: 'warning',
            data: {
              service,
              operation,
              duration_ms: duration,
            },
          });
        } else {
          span?.setStatus({ code: 1, message: 'ok' }); // SpanStatus.OK
        }

        return result;
      } catch (error) {
        const duration = Date.now() - startTime;

        // Capture AI errors
        Sentry.captureException(error, {
          tags: {
            service,
            operation,
            error_type: 'ai_service_error',
          },
          extra: {
            metadata,
            duration_ms: duration,
            error_message: error instanceof Error ? error.message : String(error),
            error_stack: error instanceof Error ? error.stack : undefined,
          },
          contexts: {
            ai_service_call: {
              service,
              operation,
              duration_ms: duration,
              metadata,
            },
          },
        });

        span?.setStatus({ code: 2, message: 'internal_error' }); // SpanStatus.INTERNAL_ERROR
        span?.setAttribute('duration_ms', duration);
        span?.setAttribute('success', false);

        throw error;
      }
    }
  );
};

/**
 * Monitor AI token usage
 */
export const trackTokenUsage = (
  service: AIServiceType,
  operation: AIOperationType,
  usage: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  }
) => {
  try {
    Sentry.addBreadcrumb({
      category: 'ai_usage',
      message: `Token usage: ${service}.${operation}`,
      level: 'info',
      data: {
        service,
        operation,
        prompt_tokens: usage.prompt_tokens || 0,
        completion_tokens: usage.completion_tokens || 0,
        total_tokens: usage.total_tokens || 0,
      },
    });

    // Send custom metric for token usage
    // Note: Metrics API changed in Sentry v10 - temporarily disabled
    // TODO: Update to use the new Sentry v10 metrics API when available
    // Sentry.metrics.increment('ai.tokens.total', usage.total_tokens || 0, {
    //   service,
    //   operation,
    // });
    //
    // Sentry.metrics.increment('ai.tokens.prompt', usage.prompt_tokens || 0, {
    //   service,
    //   operation,
    // });
    //
    // Sentry.metrics.increment('ai.tokens.completion', usage.completion_tokens || 0, {
    //   service,
    //   operation,
    // });
  } catch (error) {
    console.error('[Sentry] Failed to track token usage:', error);
  }
};

/**
 * Monitor AI service health and availability
 */
export const checkAIServiceHealth = async (
  service: AIServiceType,
  healthCheck: () => Promise<boolean>
) => {
  return await Sentry.startSpan(
    {
      op: 'ai.health_check',
      name: `AI Health Check: ${service}`,
    },
    async (span) => {
      try {
        const isHealthy = await healthCheck();

        span?.setStatus(isHealthy ? { code: 1, message: 'ok' } : { code: 2, message: 'internal_error' });
        span?.setAttribute('healthy', isHealthy);

        if (!isHealthy) {
          Sentry.captureMessage(`AI Service Health Check Failed: ${service}`, {
            level: 'error',
            tags: {
              service,
              health_check: 'failed',
            },
          });
        }

        return isHealthy;
      } catch (error) {
        span?.setStatus({ code: 2, message: 'internal_error' });

        Sentry.captureException(error, {
          tags: {
            service,
            health_check: 'error',
          },
        });

        return false;
      }
    }
  );
};

/**
 * Monitor AI rate limiting
 */
export const trackRateLimit = (
  service: AIServiceType,
  operation: AIOperationType,
  limitInfo: {
    limit: number;
    remaining: number;
    reset: string;
  }
) => {
  try {
    const usagePercentage = ((limitInfo.limit - limitInfo.remaining) / limitInfo.limit) * 100;

    // Add breadcrumb for rate limit info
    Sentry.addBreadcrumb({
      category: 'ai_rate_limit',
      message: `Rate limit info: ${service}`,
      level: usagePercentage > 80 ? 'warning' : 'info',
      data: {
        service,
        operation,
        limit: limitInfo.limit,
        remaining: limitInfo.remaining,
        usage_percentage: usagePercentage.toFixed(2),
        reset: limitInfo.reset,
      },
    });

    // Alert if rate limit is high
    if (usagePercentage > 90) {
      Sentry.captureMessage(`High Rate Limit Usage: ${service} (${usagePercentage.toFixed(1)}%)`, {
        level: 'warning',
        tags: {
          service,
          rate_limit_alert: 'high_usage',
        },
        extra: {
          limit_info: limitInfo,
          usage_percentage: usagePercentage,
        },
      });
    }
  } catch (error) {
    console.error('[Sentry] Failed to track rate limit:', error);
  }
};

/**
 * Monitor AI streaming operations
 */
export const monitorAIStreaming = (
  service: AIServiceType,
  operation: AIOperationType,
  onToken?: (token: string) => void,
  onError?: (error: Error) => void,
  onDone?: () => void
) => {
  let tokenCount = 0;
  const startTime = Date.now();
  let firstTokenTime: number | null = null;

  const wrappedCallbacks = {
    onToken: (token: string) => {
      if (!firstTokenTime) {
        firstTokenTime = Date.now();
        const timeToFirstToken = firstTokenTime - startTime;

        // Track time to first token
        Sentry.addBreadcrumb({
          category: 'ai_streaming',
          message: `First token received: ${service}.${operation}`,
          level: 'info',
          data: {
            service,
            operation,
            time_to_first_token_ms: timeToFirstToken,
          },
        });
      }

      tokenCount++;
      onToken?.(token);
    },

    onError: (error: Error) => {
      const duration = Date.now() - startTime;

      // Capture streaming errors
      Sentry.captureException(error, {
        tags: {
          service,
          operation,
          error_type: 'streaming_error',
        },
        extra: {
          duration_ms: duration,
          tokens_received: tokenCount,
          time_to_first_token_ms: firstTokenTime ? firstTokenTime - startTime : null,
        },
      });

      onError?.(error);
    },

    onDone: () => {
      const duration = Date.now() - startTime;

      // Track streaming completion
      Sentry.addBreadcrumb({
        category: 'ai_streaming',
        message: `Streaming completed: ${service}.${operation}`,
        level: 'info',
        data: {
          service,
          operation,
          duration_ms: duration,
          tokens_received: tokenCount,
          time_to_first_token_ms: firstTokenTime ? firstTokenTime - startTime : null,
        },
      });

      onDone?.();
    },
  };

  return wrappedCallbacks;
};

/**
 * Get AI service performance metrics
 */
export const getAIServiceMetrics = () => {
  return {
    total_calls: 0, // This would be tracked by a metrics store
    failed_calls: 0,
    average_duration_ms: 0,
    slow_calls: 0,
    total_tokens_used: 0,
  };
};
