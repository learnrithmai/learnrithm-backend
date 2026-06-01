// src/utils/schedulerMonitoring.ts
import * as Sentry from '@sentry/node';
import { SPAN_STATUS_OK, SPAN_STATUS_ERROR } from '@sentry/core';

/**
 * Job Execution Metrics
 */
interface JobMetrics {
  successCount: number;
  failureCount: number;
  lastExecutionTime: number;
  averageExecutionTime: number;
}

const jobMetrics: Map<string, JobMetrics> = new Map();

/**
 * Wrap a scheduler job with Sentry monitoring
 */
export const monitoredJob = (
  jobName: string,
  jobFunction: () => Promise<void>
) => {
  return async () => {
    const startTime = Date.now();

    await Sentry.startSpan(
      {
        op: 'scheduled_job',
        name: `Job: ${jobName}`,
      },
      async (span) => {
        try {
          // Add job execution breadcrumb
          Sentry.addBreadcrumb({
            category: 'cron_job',
            message: `Starting job: ${jobName}`,
            level: 'info',
            data: {
              job_name: jobName,
              timestamp: new Date().toISOString(),
            },
          });

          // Execute the job
          await jobFunction();

          // Record success metrics
          const duration = Date.now() - startTime;
          updateJobMetrics(jobName, true, duration);

          span?.setStatus({ code: SPAN_STATUS_OK });
          span?.setAttribute('duration_ms', duration);
          span?.setAttribute('success', true);

          // Log successful completion
          console.log(`[Scheduler] ✅ Job completed: ${jobName} (${duration}ms)`);
        } catch (error) {
          // Record failure metrics
          const duration = Date.now() - startTime;
          updateJobMetrics(jobName, false, duration);

          span?.setStatus({ code: SPAN_STATUS_ERROR });
          span?.setAttribute('duration_ms', duration);
          span?.setAttribute('success', false);

          // Capture job failure
          Sentry.captureException(error, {
            tags: {
              job_name: jobName,
              job_type: 'scheduled_task',
            },
            extra: {
              duration_ms: duration,
              error_message: error instanceof Error ? error.message : String(error),
              job_metrics: getJobMetrics(jobName),
            },
            contexts: {
              job_execution: {
                job_name: jobName,
                duration_ms: duration,
                timestamp: new Date().toISOString(),
                metrics: getJobMetrics(jobName),
              },
            },
          });

          console.error(`[Scheduler] ❌ Job failed: ${jobName}`, error);

          // Re-throw error if you want jobs to fail loudly
          // or swallow if you want jobs to continue running
          throw error;
        }
      }
    );
  };
};

/**
 * Update job execution metrics
 */
const updateJobMetrics = (
  jobName: string,
  success: boolean,
  duration: number
) => {
  const current = jobMetrics.get(jobName) || {
    successCount: 0,
    failureCount: 0,
    lastExecutionTime: 0,
    averageExecutionTime: 0,
  };

  const updated = {
    successCount: success ? current.successCount + 1 : current.successCount,
    failureCount: success ? current.failureCount : current.failureCount + 1,
    lastExecutionTime: Date.now(),
    averageExecutionTime: (
      (current.averageExecutionTime * (current.successCount + current.failureCount) + duration) /
      (current.successCount + current.failureCount + 1)
    ),
  };

  jobMetrics.set(jobName, updated);
};

/**
 * Get current job metrics
 */
export const getJobMetrics = (jobName: string): JobMetrics | undefined => {
  return jobMetrics.get(jobName);
};

/**
 * Get all job metrics
 */
export const getAllJobMetrics = (): Record<string, JobMetrics> => {
  return Object.fromEntries(jobMetrics);
};

/**
 * Monitor job health and alert on patterns
 */
export const checkJobHealth = (jobName: string) => {
  const metrics = jobMetrics.get(jobName);
  if (!metrics) return;

  const totalJobs = metrics.successCount + metrics.failureCount;
  const failureRate = metrics.failureCount / totalJobs;

  // Alert if failure rate is high
  if (totalJobs >= 5 && failureRate > 0.5) {
    Sentry.captureMessage(`High failure rate for job: ${jobName}`, {
      level: 'warning',
      tags: {
        job_name: jobName,
        alert_type: 'high_failure_rate',
      },
      extra: {
        failure_rate: failureRate,
        total_executions: totalJobs,
        metrics,
      },
    });
  }

  // Alert if job is running too slowly
  if (metrics.averageExecutionTime > 30000) { // 30 seconds
    Sentry.captureMessage(`Slow job performance: ${jobName}`, {
      level: 'warning',
      tags: {
        job_name: jobName,
        alert_type: 'slow_performance',
      },
      extra: {
        average_execution_time_ms: metrics.averageExecutionTime,
        metrics,
      },
    });
  }
};

/**
 * Setup periodic job health checks
 */
export const setupJobHealthMonitoring = () => {
  // Check job health every 5 minutes
  setInterval(() => {
    for (const jobName of jobMetrics.keys()) {
      checkJobHealth(jobName);
    }
  }, 5 * 60 * 1000);
};

/**
 * Create a health check endpoint for jobs
 */
export const getJobHealthStatus = () => {
  const jobs = Array.from(jobMetrics.entries()).map(([name, metrics]) => ({
    name,
    ...metrics,
    health: getIndividualJobHealthStatus(metrics),
  }));

  return {
    total_jobs: jobs.length,
    jobs,
    timestamp: new Date().toISOString(),
  };
};

/**
 * Determine individual job health status
 */
const getIndividualJobHealthStatus = (metrics: JobMetrics): 'healthy' | 'degraded' | 'unhealthy' => {
  const totalJobs = metrics.successCount + metrics.failureCount;
  if (totalJobs < 3) return 'healthy'; // Not enough data

  const failureRate = metrics.failureCount / totalJobs;

  if (failureRate > 0.5) return 'unhealthy';
  if (failureRate > 0.2) return 'degraded';
  return 'healthy';
};
