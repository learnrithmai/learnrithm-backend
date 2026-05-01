/**
 * Scheduler Utilities
 *
 * Standardized utilities for initializing and managing background schedulers
 * to prevent startup issues and provide consistent error handling.
 */

import logger from "./chalkLogger";

export interface SchedulerInitResult {
  name: string;
  success: boolean;
  message: string;
  error?: string;
}

export interface SchedulerConfig {
  name: string;
  initFunction: () => void | Promise<void>;
  requiredForProduction?: boolean;
}

/**
 * Initialize a single scheduler with error handling
 */
export async function initializeScheduler(config: SchedulerConfig): Promise<SchedulerInitResult> {
  const { name, initFunction, requiredForProduction = false } = config;

  try {
    await Promise.resolve(initFunction());
    return {
      name,
      success: true,
      message: `${name} initialized successfully`
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.error(`Scheduler ${name}`, `Failed to initialize: ${errorMessage}`);

    return {
      name,
      success: false,
      message: `${name} failed to initialize`,
      error: errorMessage
    };
  }
}

/**
 * Initialize multiple schedulers in parallel
 * Returns summary of initialization results
 */
export async function initializeSchedulers(configs: SchedulerConfig[]): Promise<{
  successful: number;
  failed: number;
  results: SchedulerInitResult[];
}> {
  logger.info("Schedulers", "Initializing background schedulers...");

  const results = await Promise.all(
    configs.map(config => initializeScheduler(config))
  );

  const successful = results.filter(r => r.success).length;
  const failed = results.filter(r => !r.success).length;

  // Log summary
  if (failed === 0) {
    logger.success("Schedulers", `All ${successful} schedulers initialized successfully ✓`);
  } else {
    logger.warn("Schedulers", `${successful} successful, ${failed} failed`);

    // Log failed schedulers
    results.filter(r => !r.success).forEach(result => {
      logger.error(`Scheduler ${result.name}`, result.error || "Unknown error");
    });
  }

  return { successful, failed, results };
}

/**
 * Validate that required production schedulers are running
 */
export function validateRequiredSchedulers(
  results: SchedulerInitResult[],
  requiredSchedulers: string[]
): { valid: boolean; missing: string[] } {
  const missing = requiredSchedulers.filter(requiredName => {
    const result = results.find(r => r.name === requiredName);
    return !result || !result.success;
  });

  return {
    valid: missing.length === 0,
    missing
  };
}