import { Request, Response } from 'express';
import { generateAnalyticsReport, ReportFrequency } from '../services/analytics/analyticsReportService';
import { pinoLog as logger } from '../config/logging/pinoConfig';

/**
 * Manual trigger for analytics report generation and sending
 */
export const generateReport = async (req: Request, res: Response) => {
  try {
    const { frequency = 'daily' } = req.body;

    if (!['daily', 'weekly', 'monthly'].includes(frequency)) {
      return res.status(400).json({ 
        success: false, 
        message: 'Invalid frequency. Must be one of: daily, weekly, monthly' 
      });
    }

    // Generate and send the report with current day data (manual trigger)
    await generateAnalyticsReport(frequency as ReportFrequency, true);

    logger.info(`Analytics ${frequency} report manually triggered via API`);
    
    return res.status(200).json({ 
      success: true, 
      message: `Analytics ${frequency} report generation triggered successfully` 
    });
  } catch (error) {
    logger.error({ error }, 'Error generating analytics report');
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to generate analytics report',
      error: error instanceof Error ? error.message : String(error)
    });
  }
};

/**
 * Get status of the analytics system
 */
export const getAnalyticsStatus = async (_req: Request, res: Response) => {
  try {
    // For now this just returns a simple status, but could be enhanced to show
    // last report times, scheduled times, etc.
    return res.status(200).json({
      success: true,
      status: 'active',
      scheduledReports: {
        daily: '23:59 every day',
        weekly: '02:00 on Sundays',
        monthly: '03:00 on the 1st of each month'
      }
    });
  } catch (error) {
    logger.error({ error }, 'Error getting analytics status');
    return res.status(500).json({
      success: false,
      message: 'Failed to get analytics status',
      error: error instanceof Error ? error.message : String(error)
    });
  }
};
