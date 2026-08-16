import { PrismaClient } from '@prisma/client';
import { format, startOfDay, endOfDay, startOfWeek, endOfWeek, startOfMonth, endOfMonth, startOfYear, endOfYear } from 'date-fns';
import { pinoLog as logger } from '../../config/logging/pinoConfig';
import { sendEmail } from '../../utils/emailUtils';

export enum ReportFrequency {
  daily = 'daily',
  weekly = 'weekly',
  monthly = 'monthly',
  yearly = 'yearly'
}

interface DateRange {
  startDate: Date;
  endDate: Date;
}

interface ReferredPartner {
  id: string;
  email: string;
  name: string | null;
  totalReferredUsers: number;
  totalCashEarned: number;
  joinedAt: Date;
}

interface PartnerReferralData {
  referringPartner: {
    id: string;
    name: string | null;
    email: string;
  };
  referredPartners: Array<ReferredPartner>;
  totalReferredPartners: number;
  totalReferredUsers: number;
  totalCashEarned: number;
  // Trend analysis
  trendAnalysis?: {
    previousPeriodPartners: number;
    previousPeriodUsers: number;
    previousPeriodRevenue: number;
    partnerChange: number;
    userChange: number;
    revenueChange: number;
    partnerChangePercent: number;
    userChangePercent: number;
    revenueChangePercent: number;
  };
  // Personal insights
  insights?: {
    bestPerformingPartner?: {
      name: string;
      users: number;
      revenue: number;
    };
    powerDays?: string[];
    topPerformingDay?: string;
  };
}

/**
 * Get previous period date range for trend analysis
 */
function getPreviousPeriodDateRange(frequency: ReportFrequency, currentStartDate: Date): DateRange {
  switch (frequency) {
    case ReportFrequency.daily: {
      const prevDay = new Date(currentStartDate);
      prevDay.setUTCDate(prevDay.getUTCDate() - 1);
      return {
        startDate: startOfUTCDay(prevDay),
        endDate: endOfUTCDay(prevDay)
      };
    }
    case ReportFrequency.weekly: {
      const prevWeek = new Date(currentStartDate);
      prevWeek.setUTCDate(prevWeek.getUTCDate() - 7);
      return {
        startDate: startOfUTCWeek(prevWeek),
        endDate: endOfUTCWeek(prevWeek)
      };
    }
    case ReportFrequency.monthly: {
      const prevMonth = new Date(currentStartDate);
      prevMonth.setUTCMonth(prevMonth.getUTCMonth() - 1);
      return {
        startDate: startOfUTCMonth(prevMonth),
        endDate: endOfUTCMonth(prevMonth)
      };
    }
    case ReportFrequency.yearly: {
      const prevYear = new Date(currentStartDate);
      prevYear.setUTCFullYear(prevYear.getUTCFullYear() - 1);
      return {
        startDate: startOfUTCYear(prevYear),
        endDate: endOfUTCYear(prevYear)
      };
    }
    default:
      throw new Error(`Unsupported frequency: ${frequency}`);
  }
}

/**
 * Calculate trend analysis comparing current vs previous period
 */
function calculateTrendAnalysis(
  current: { partners: number; users: number; revenue: number },
  previous: { partners: number; users: number; revenue: number }
) {
  return {
    previousPeriodPartners: previous.partners,
    previousPeriodUsers: previous.users,
    previousPeriodRevenue: previous.revenue,
    partnerChange: current.partners - previous.partners,
    userChange: current.users - previous.users,
    revenueChange: current.revenue - previous.revenue,
    partnerChangePercent: previous.partners > 0 ? ((current.partners - previous.partners) / previous.partners) * 100 : (current.partners > 0 ? 100 : 0),
    userChangePercent: previous.users > 0 ? ((current.users - previous.users) / previous.users) * 100 : (current.users > 0 ? 100 : 0),
    revenueChangePercent: previous.revenue > 0 ? ((current.revenue - previous.revenue) / previous.revenue) * 100 : (current.revenue > 0 ? 100 : 0)
  };
}

/**
 * Generate actionable insights for a team member
 */
function generateInsights(referredPartners: ReferredPartner[]) {
  if (referredPartners.length === 0) return {};

  // Find best performing partner
  const bestPerformingPartner = referredPartners.reduce((best, current) => {
    const currentScore = current.totalReferredUsers * 1 + current.totalCashEarned * 0.1;
    const bestScore = best.totalReferredUsers * 1 + best.totalCashEarned * 0.1;
    return currentScore > bestScore ? current : best;
  });

  // Analyze day of week patterns
  const dayOfWeekCounts: { [key: string]: number } = {};
  const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

  referredPartners.forEach(partner => {
    const dayOfWeek = dayNames[new Date(partner.joinedAt).getDay()];
    dayOfWeekCounts[dayOfWeek] = (dayOfWeekCounts[dayOfWeek] || 0) + 1;
  });

  const powerDays = Object.entries(dayOfWeekCounts)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 2)
    .map(([day]) => day);

  const topPerformingDay = Object.entries(dayOfWeekCounts)
    .sort(([, a], [, b]) => b - a)[0]?.[0];

  return {
    bestPerformingPartner: {
      name: bestPerformingPartner.name || 'New Influencer',
      users: bestPerformingPartner.totalReferredUsers,
      revenue: bestPerformingPartner.totalCashEarned
    },
    powerDays,
    topPerformingDay
  };
}

const prisma = new PrismaClient();

// Helper functions for UTC date calculations to avoid timezone shifts
function startOfUTCDay(date: Date): Date {
  const d = new Date(date);
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

function endOfUTCDay(date: Date): Date {
  const d = new Date(date);
  d.setUTCHours(23, 59, 59, 999);
  return d;
}

function startOfUTCWeek(date: Date): Date {
  const d = new Date(date);
  const day = d.getUTCDay();
  const diff = d.getUTCDate() - day + (day === 0 ? -6 : 1);
  d.setUTCDate(diff);
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

function endOfUTCWeek(date: Date): Date {
  const d = new Date(date);
  const day = d.getUTCDay();
  const diff = d.getUTCDate() - day + (day === 0 ? 0 : 7);
  d.setUTCDate(diff);
  d.setUTCHours(23, 59, 59, 999);
  return d;
}

function startOfUTCMonth(date: Date): Date {
  const d = new Date(date);
  d.setUTCMonth(d.getUTCMonth(), 1);
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

function endOfUTCMonth(date: Date): Date {
  const d = new Date(date);
  d.setUTCMonth(d.getUTCMonth() + 1, 0);
  d.setUTCHours(23, 59, 59, 999);
  return d;
}

function startOfUTCYear(date: Date): Date {
  const d = new Date(date);
  d.setUTCMonth(0, 1);
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

function endOfUTCYear(date: Date): Date {
  const d = new Date(date);
  d.setUTCMonth(11, 31);
  d.setUTCHours(23, 59, 59, 999);
  return d;
}

function formatUTC(date: Date, formatStr: string): string {
  const monthsShort = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const monthsFull = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  
  const yyyy = date.getUTCFullYear();
  const m = date.getUTCMonth();
  const d = date.getUTCDate();
  
  if (formatStr === 'MMMM d, yyyy') {
    return `${monthsFull[m]} ${d}, ${yyyy}`;
  } else if (formatStr === 'MMM d, yyyy') {
    return `${monthsShort[m]} ${d}, ${yyyy}`;
  } else if (formatStr === 'MMM d') {
    return `${monthsShort[m]} ${d}`;
  } else if (formatStr === 'MMMM yyyy') {
    return `${monthsFull[m]} ${yyyy}`;
  } else if (formatStr === 'yyyy') {
    return `${yyyy}`;
  }
  return date.toUTCString();
}

function getDateRange(frequency: ReportFrequency, isManualTrigger: boolean = false): DateRange {
  const now = new Date();
  // Adjust for scheduled runs by subtracting 12 hours. This handles timezone alignment (e.g. 23:59 UTC running at 00:59 local).
  const targetDate = isManualTrigger ? now : new Date(now.getTime() - 12 * 60 * 60 * 1000);

  switch (frequency) {
    case ReportFrequency.daily:
      return {
        startDate: startOfUTCDay(targetDate),
        endDate: isManualTrigger ? targetDate : endOfUTCDay(targetDate)
      };
    case ReportFrequency.weekly:
      return {
        startDate: startOfUTCWeek(targetDate),
        endDate: isManualTrigger ? targetDate : endOfUTCWeek(targetDate)
      };
    case ReportFrequency.monthly:
      return {
        startDate: startOfUTCMonth(targetDate),
        endDate: isManualTrigger ? targetDate : endOfUTCMonth(targetDate)
      };
    case ReportFrequency.yearly:
      return {
        startDate: startOfUTCYear(targetDate),
        endDate: isManualTrigger ? targetDate : endOfUTCYear(targetDate)
      };
    default:
      throw new Error(`Unsupported frequency: ${frequency}`);
  }
}

/**
 * Get partner referral data for the given date range
 * Fixed: Now properly filters by when referrals occurred, not when partners were created
 */
async function getPartnerReferralData(dateRange: DateRange): Promise<PartnerReferralData[]> {
  const { startDate, endDate } = dateRange;

  logger.info(`Getting partner referral data for period: ${startDate.toISOString()} to ${endDate.toISOString()}`);

  // First, get all unique referring emails from partners who have referred others
  const allReferringEmails = await prisma.partner.findMany({
    where: {
      referredByEmail: { not: null }
    },
    distinct: ['referredByEmail'],
    select: {
      referredByEmail: true
    }
  });

  logger.info(`Found ${allReferringEmails.length} unique team members who have referred partners`);

  // Extract just the email addresses
  const referringEmails = allReferringEmails
    .filter((partner: { referredByEmail: string | null }): partner is { referredByEmail: string } =>
      partner.referredByEmail !== null
    )
    .map((partner: { referredByEmail: string }) => partner.referredByEmail);

  logger.info(`Team members: ${referringEmails.join(', ')}`);

  const result: PartnerReferralData[] = [];

  // For each referring team member, get their referral data
  for (const referringEmail of referringEmails) {
    if (!referringEmail) continue;

    logger.info(`Processing team member: ${referringEmail}`);

    // Get all partners referred by this team member whose startDate falls within the reporting period
    const referredPartners = await prisma.partner.findMany({
      where: {
        referredByEmail: referringEmail,
        startDate: { gte: startDate, lte: endDate }
      },
      select: {
        id: true,
        name: true,
        email: true,
        totalReferredUsers: true,
        totalCashEarned: true,
        startDate: true
      }
    }) as unknown as {
      id: string;
      name: string | null;
      email: string;
      totalReferredUsers: number;
      totalCashEarned: number;
      startDate: Date;
    }[];

    logger.info(`Found ${referredPartners.length} partners referred by ${referringEmail} in period ${startDate.toISOString()} to ${endDate.toISOString()}`);

    if (referredPartners.length > 0) {
      logger.info(`Referred partners: ${referredPartners.map(p => `${p.email} (${p.startDate.toISOString()})`).join(', ')}`);
    }

    // Calculate totals
    const totalReferredPartners = referredPartners.length;
    const totalReferredUsers = referredPartners.reduce(
      (sum, p) => sum + (p.totalReferredUsers || 0),
      0
    );
    const totalCashEarned = referredPartners.reduce(
      (sum, p) => sum + (p.totalCashEarned || 0),
      0
    );

    logger.info(`Totals for ${referringEmail}: ${totalReferredPartners} partners, ${totalReferredUsers} users, $${totalCashEarned}`);

    // Calculate trend analysis - get previous period data
    const previousDateRange = getPreviousPeriodDateRange(
      ReportFrequency.monthly, // Use monthly as default for trend calculation
      startDate
    );

    const previousPartners = await prisma.partner.findMany({
      where: {
        referredByEmail: referringEmail,
        startDate: { gte: previousDateRange.startDate, lte: previousDateRange.endDate }
      },
      select: {
        totalReferredUsers: true,
        totalCashEarned: true
      }
    });

    const previousTotals = {
      partners: previousPartners.length,
      users: previousPartners.reduce((sum, p) => sum + Number(p.totalReferredUsers || 0), 0),
      revenue: previousPartners.reduce((sum, p) => sum + Number(p.totalCashEarned || 0), 0)
    };

    const currentTotals = {
      partners: totalReferredPartners,
      users: totalReferredUsers,
      revenue: totalCashEarned
    };

    const trendAnalysis = calculateTrendAnalysis(currentTotals, previousTotals);
    const mappedReferredPartners = referredPartners.map(p => ({
      id: p.id,
      name: p.name,
      email: p.email,
      totalReferredUsers: p.totalReferredUsers || 0,
      totalCashEarned: p.totalCashEarned || 0,
      joinedAt: p.startDate
    }));
    const insights = generateInsights(mappedReferredPartners);

    // Always add to results - let email template handle 0 values appropriately
    result.push({
      referringPartner: {
        id: '', // Team members may not be partners in the database
        name: referringEmail.split('@')[0], // Use email prefix as name
        email: referringEmail
      },
      referredPartners: mappedReferredPartners,
      totalReferredPartners,
      totalReferredUsers,
      totalCashEarned,
      trendAnalysis,
      insights: Object.keys(insights).length > 0 ? insights : undefined
    });
  }

  logger.info(`Returning ${result.length} team members with referral data`);

  return result;
}

/**
 * Generate email content for partner referral report
 */
function generateEmailContent(
  frequency: ReportFrequency,
  dateRange: DateRange,
  data: PartnerReferralData
): string {
  const period = formatDateRange(frequency, dateRange.startDate, dateRange.endDate);
  const hasReferrals = data.totalReferredPartners > 0;

  const emailContent = `
    <div style="font-family: Arial, sans-serif; max-width: 800px; margin: 0 auto;">
      <h2>📊 Influencer Performance Report - ${frequency.charAt(0).toUpperCase() + frequency.slice(1)} Summary</h2>
      <p>Hi ${data.referringPartner.name},</p>

      <p>Here's your ${frequency} influencer performance report for ${period}:</p>

      <div style="background-color: #f5f5f5; padding: 15px; border-radius: 5px; margin: 20px 0;">
        <h3 style="margin-top: 0; color: #333;">📈 Performance Overview</h3>
        <ul style="list-style-type: none; padding: 0;">
          <li>✅ <strong>New Influencers Onboarded:</strong> ${data.totalReferredPartners}</li>
          <li>👥 <strong>Total Users Reached:</strong> ${data.totalReferredUsers}</li>
          <li>💰 <strong>Revenue Impact:</strong> $${data.totalCashEarned.toFixed(2)}</li>
        </ul>
      </div>

      ${data.trendAnalysis ? `
        <div style="background-color: ${data.trendAnalysis.partnerChange > 0 || data.trendAnalysis.userChange > 0 || data.trendAnalysis.revenueChange > 0 ? '#e8f5e8' : '#ffebee'}; padding: 15px; border-radius: 5px; margin: 20px 0; border-left: 4px solid ${data.trendAnalysis.partnerChange > 0 || data.trendAnalysis.userChange > 0 || data.trendAnalysis.revenueChange > 0 ? '#4caf50' : '#f44336'};">
          <h3 style="margin-top: 0; color: ${data.trendAnalysis.partnerChange > 0 || data.trendAnalysis.userChange > 0 || data.trendAnalysis.revenueChange > 0 ? '#2e7d32' : '#c62828'};">${data.trendAnalysis.partnerChange > 0 || data.trendAnalysis.userChange > 0 || data.trendAnalysis.revenueChange > 0 ? '📈' : '📉'} Performance Trends</h3>
          ${data.trendAnalysis.partnerChange !== 0 ? `
            <p><strong>🎯 Partner Referrals:</strong> ${data.trendAnalysis.partnerChange > 0 ? '+' : ''}${data.trendAnalysis.partnerChange} partners
            <span style="color: ${data.trendAnalysis.partnerChangePercent >= 0 ? '#2e7d32' : '#c62828'}; font-weight: bold;">
              (${data.trendAnalysis.partnerChangePercent > 0 ? '+' : ''}${data.trendAnalysis.partnerChangePercent.toFixed(1)}% vs last month)
            </span></p>
          ` : ''}
          ${data.trendAnalysis.userChange !== 0 ? `
            <p><strong>👥 User Reach:</strong> ${data.trendAnalysis.userChange > 0 ? '+' : ''}${data.trendAnalysis.userChange} users
            <span style="color: ${data.trendAnalysis.userChangePercent >= 0 ? '#2e7d32' : '#c62828'}; font-weight: bold;">
              (${data.trendAnalysis.userChangePercent > 0 ? '+' : ''}${data.trendAnalysis.userChangePercent.toFixed(1)}% vs last month)
            </span></p>
          ` : ''}
          ${data.trendAnalysis.revenueChange !== 0 ? `
            <p><strong>💰 Revenue:</strong> ${data.trendAnalysis.revenueChange > 0 ? '+' : ''}$${data.trendAnalysis.revenueChange.toFixed(2)}
            <span style="color: ${data.trendAnalysis.revenueChangePercent >= 0 ? '#2e7d32' : '#c62828'}; font-weight: bold;">
              (${data.trendAnalysis.revenueChangePercent > 0 ? '+' : ''}${data.trendAnalysis.revenueChangePercent.toFixed(1)}% vs last month)
            </span></p>
          ` : ''}
        </div>
      ` : ''}

      ${data.insights?.bestPerformingPartner ? `
        <div style="background-color: ${data.trendAnalysis && (data.trendAnalysis.partnerChange > 0 || data.trendAnalysis.userChange > 0 || data.trendAnalysis.revenueChange > 0) ? '#e3f2fd' : '#fff3e0'}; padding: 15px; border-radius: 5px; margin: 20px 0; border-left: 4px solid ${data.trendAnalysis && (data.trendAnalysis.partnerChange > 0 || data.trendAnalysis.userChange > 0 || data.trendAnalysis.revenueChange > 0) ? '#2196f3' : '#ff9800'};">
          <h3 style="margin-top: 0; color: ${data.trendAnalysis && (data.trendAnalysis.partnerChange > 0 || data.trendAnalysis.userChange > 0 || data.trendAnalysis.revenueChange > 0) ? '#1565c0' : '#e65100'};">💡 Performance Insights</h3>
          <p><strong>🏆 Top Performer:</strong> ${data.insights.bestPerformingPartner.name} brought in ${data.insights.bestPerformingPartner.users} users
          and $${data.insights.bestPerformingPartner.revenue.toFixed(2)} in revenue this period.</p>
          ${data.insights.topPerformingDay ? `
            <p><strong>📅 Power Day:</strong> Most of your referrals happened on ${data.insights.topPerformingDay}s - consider scheduling outreach on this day!</p>
          ` : ''}
          ${data.trendAnalysis && (data.trendAnalysis.partnerChange > 0 || data.trendAnalysis.userChange > 0 || data.trendAnalysis.revenueChange > 0) ? `
            <p style="color: #2e7d32; font-weight: bold;">🌟 Great progress this month! Keep up the excellent work!</p>
          ` : data.totalReferredPartners === 0 ? `
            <p style="color: #e65100;">💪 Every journey starts with a single step. Your first referral will open up many opportunities!</p>
          ` : `
            <p style="color: #1565c0;">🔄 Consider reviewing your approach - small adjustments can lead to big improvements!</p>
          `}
        </div>
      ` : ''}

      ${hasReferrals ? `
        <h3>🎯 New Influencer Details</h3>
        <table border="1" cellpadding="8" cellspacing="0" style="border-collapse: collapse; width: 100%; margin: 20px 0; font-size: 14px;">
          <thead>
            <tr style="background-color: #f2f2f2;">
              <th style="text-align: left; padding: 10px;">Influencer</th>
              <th style="text-align: left; padding: 10px;">Contact</th>
              <th style="text-align: center; padding: 10px;">Users Reached</th>
              <th style="text-align: right; padding: 10px;">Revenue</th>
              <th style="text-align: center; padding: 10px;">Onboarded</th>
            </tr>
          </thead>
          <tbody>
            ${data.referredPartners.map(partner => `
              <tr style="border-bottom: 1px solid #ddd;">
                <td style="padding: 10px;">${partner.name || 'New Influencer'}</td>
                <td style="padding: 10px;"><a href="mailto:${partner.email}">${partner.email}</a></td>
                <td style="text-align: center; padding: 10px;">${partner.totalReferredUsers}</td>
                <td style="text-align: right; padding: 10px;">$${partner.totalCashEarned.toFixed(2)}</td>
                <td style="text-align: center; padding: 10px; white-space: nowrap;">${formatUTC(new Date(partner.joinedAt), 'MMM d, yyyy')}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      ` : `
        <div style="background-color: #fff8e1; border-left: 4px solid #ffc107; padding: 15px; margin: 20px 0;">
          <h3 style="margin-top: 0; color: #e65100;">ℹ️ No New Influencers This Period</h3>
          <p>No new influencers were onboarded during this reporting period. This could be a good time to review your outreach strategy or check in with potential leads.</p>
        </div>
      `}

      <div style="margin-top: 30px; padding-top: 15px; border-top: 1px solid #eee; font-size: 13px; color: #666;">
        <p>This is an automated report from Learnrithm's Influencer Management System.</p>
        <p>Need help or have questions? Contact the Growth Team.</p>
      </div>
    </div>
  `;

  return emailContent;
}

/**
 * Format date range based on frequency
 */
function formatDateRange(frequency: ReportFrequency, startDate: Date, endDate: Date): string {
  switch (frequency) {
    case ReportFrequency.daily:
      return formatUTC(startDate, 'MMMM d, yyyy');
    case ReportFrequency.weekly:
      return `${formatUTC(startDate, 'MMM d')} - ${formatUTC(endDate, 'MMM d, yyyy')}`;
    case ReportFrequency.monthly:
      return formatUTC(startDate, 'MMMM yyyy');
    case ReportFrequency.yearly:
      return formatUTC(startDate, 'yyyy');
    default:
      return `${formatUTC(startDate, 'MMM d, yyyy')} - ${formatUTC(endDate, 'MMM d, yyyy')}`;
  }
}

/**
 * Send partner referral report email
 */
async function sendPartnerReferralEmail(
  frequency: ReportFrequency,
  partnerData: PartnerReferralData,
  dateRange: DateRange
): Promise<void> {
  try {
    const emailContent = generateEmailContent(frequency, dateRange, partnerData);
    const period = formatDateRange(frequency, dateRange.startDate, dateRange.endDate);
    const subject = `📊 Learnrithm Influencer Report - ${frequency.charAt(0).toUpperCase() + frequency.slice(1)} Update (${period})`;

    await sendEmail({
      to: partnerData.referringPartner.email,
      subject,
      html: emailContent,
    });

    logger.info(`Sent ${frequency} partner referral report to ${partnerData.referringPartner.email}`);
  } catch (error) {
    logger.error(`Failed to send ${frequency} partner referral report to ${partnerData.referringPartner.email}:`, error);
    throw error;
  }
}

/**
 * Generate and send partner referral reports
 * @param frequency The frequency of the report
 * @param isManualTrigger Whether this is a manual trigger (default: false)
 */
export async function generatePartnerReferralReports(
  frequency: ReportFrequency,
  isManualTrigger: boolean = false
): Promise<void> {
  try {
    logger.info(`Starting ${frequency} partner referral report generation (${isManualTrigger ? 'manual' : 'scheduled'})`);

    const dateRange = getDateRange(frequency, isManualTrigger);
    const partnerData = await getPartnerReferralData(dateRange);

    logger.info(`Found ${partnerData.length} team members to send ${frequency} reports to`);

    // Separate team members with activity from those without
    const activeTeamMembers = partnerData.filter(data => data.totalReferredPartners > 0);
    const inactiveTeamMembers = partnerData.filter(data => data.totalReferredPartners === 0);

    logger.info(`Found ${activeTeamMembers.length} team members with activity and ${inactiveTeamMembers.length} without activity`);

    // Send detailed reports to team members with activity
    for (const data of activeTeamMembers) {
      try {
        await sendPartnerReferralEmail(frequency, data, dateRange);
        logger.info(`Sent ${frequency} report to ${data.referringPartner.email} (${data.totalReferredPartners} referrals)`);
      } catch (emailError) {
        logger.error(`Failed to send email to ${data.referringPartner.email}:`, emailError);
      }
    }

    // Send encouraging reports to team members without activity
    for (const data of inactiveTeamMembers) {
      try {
        await sendPartnerReferralEmail(frequency, data, dateRange);
        logger.info(`Sent encouraging ${frequency} report to ${data.referringPartner.email} (no activity)`);
      } catch (emailError) {
        logger.error(`Failed to send email to ${data.referringPartner.email}:`, emailError);
      }
    }

    logger.info(`Completed ${frequency} partner referral report generation.`);
  } catch (error) {
    logger.error(`Error generating ${frequency} partner referral reports:`, error);
    throw error;
  }
}
