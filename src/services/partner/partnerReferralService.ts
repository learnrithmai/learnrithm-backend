import { PrismaClient } from '@prisma/client';
import { format, subDays, startOfDay, endOfDay, startOfWeek, endOfWeek, startOfMonth, endOfMonth, startOfYear, endOfYear } from 'date-fns';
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
}

const prisma = new PrismaClient();

/**
 * Get date range for the report based on frequency
 * @param frequency The frequency of the report
 * @param isManualTrigger Whether this is a manual trigger (default: false)
 * @returns DateRange object with start and end dates
 */
function getDateRange(frequency: ReportFrequency, isManualTrigger: boolean = false): DateRange {
  const now = new Date();
  
  switch (frequency) {
    case ReportFrequency.daily:
      return {
        startDate: startOfDay(now),
        endDate: isManualTrigger ? now : endOfDay(now)
      };
    case ReportFrequency.weekly:
      return {
        startDate: startOfWeek(now, { weekStartsOn: 1 }),
        endDate: isManualTrigger ? now : endOfWeek(now, { weekStartsOn: 1 })
      };
    case ReportFrequency.monthly:
      return {
        startDate: startOfMonth(now),
        endDate: isManualTrigger ? now : endOfMonth(now)
      };
    case ReportFrequency.yearly:
      return {
        startDate: startOfYear(now),
        endDate: isManualTrigger ? now : endOfYear(now)
      };
    default:
      throw new Error(`Unsupported frequency: ${frequency}`);
  }
}

/**
 * Get partner referral data for the given date range
 */
async function getPartnerReferralData(dateRange: DateRange): Promise<PartnerReferralData[]> {
  const { startDate, endDate } = dateRange;

  // First, find all unique referring emails from partners created in the date range
  const partners = await prisma.partner.findMany({
    where: {
      referredByEmail: { not: null },
      startDate: { gte: startDate, lte: endDate }
    },
    select: {
      referredByEmail: true
    },
    distinct: ['referredByEmail']
  });
  
  // Extract just the email addresses
  const referringPartners = partners
    .filter((partner: { referredByEmail: string | null }): partner is { referredByEmail: string } => 
      partner.referredByEmail !== null
    )
    .map((partner: { referredByEmail: string }) => ({
      referredByEmail: partner.referredByEmail
    }));

  const result: PartnerReferralData[] = [];

  // For each referring partner, get their referral data
  for (const { referredByEmail } of referringPartners) {
    if (!referredByEmail) continue;

    // Get the referring partner's info
    const referringPartner = await prisma.partner.findFirst({
      where: { email: referredByEmail },
      select: {
        id: true,
        name: true,
        email: true
      }
    });

    if (!referringPartner) continue;

    // Get all partners referred by this partner within the date range
    const referredPartners = await prisma.partner.findMany({
      where: {
        referredByEmail: referringPartner.email,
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
    }) as {
      id: string;
      name: string | null;
      email: string;
      totalReferredUsers: number;
      totalCashEarned: number;
      startDate: Date;
    }[];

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

    // Add to results
    result.push({
      referringPartner: {
        id: referringPartner.id,
        name: referringPartner.name || 'Unknown',
        email: referringPartner.email
      },
      referredPartners: referredPartners.map(p => ({
        id: p.id,
        name: p.name || 'Unknown',
        email: p.email,
        totalReferredUsers: p.totalReferredUsers || 0,
        totalCashEarned: p.totalCashEarned || 0,
        joinedAt: p.startDate
      })),
      totalReferredPartners,
      totalReferredUsers,
      totalCashEarned
    });
  }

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
  const { startDate, endDate } = dateRange;
  const dateRangeStr = formatDateRange(frequency, startDate, endDate);

  const period = formatDateRange(frequency, dateRange.startDate, dateRange.endDate);
  const hasReferrals = data.totalReferredPartners > 0;
  
  const emailContent = `
    <div style="font-family: Arial, sans-serif; max-width: 800px; margin: 0 auto;">
      <h2>📊 Influencer Performance Report - ${frequency.charAt(0).toUpperCase() + frequency.slice(1)}ly Summary</h2>
      <p>Hi Team,</p>
      
      <p>Here's your ${frequency}ly influencer performance report for ${period}:</p>
      
      <div style="background-color: #f5f5f5; padding: 15px; border-radius: 5px; margin: 20px 0;">
        <h3 style="margin-top: 0; color: #333;">📈 Performance Overview</h3>
        <ul style="list-style-type: none; padding: 0;">
          <li>✅ <strong>New Influencers Onboarded:</strong> ${data.totalReferredPartners}</li>
          <li>👥 <strong>Total Users Reached:</strong> ${data.totalReferredUsers}</li>
          <li>💰 <strong>Revenue Impact:</strong> $${data.totalCashEarned.toFixed(2)}</li>
        </ul>
      </div>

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
                <td style="text-align: center; padding: 10px; white-space: nowrap;">${format(new Date(partner.joinedAt), 'MMM d, yyyy')}</td>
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
      return format(startDate, 'MMMM d, yyyy');
    case ReportFrequency.weekly:
      return `${format(startDate, 'MMM d')} - ${format(endDate, 'MMM d, yyyy')}`;
    case ReportFrequency.monthly:
      return format(startDate, 'MMMM yyyy');
    case ReportFrequency.yearly:
      return format(startDate, 'yyyy');
    default:
      return `${format(startDate, 'MMM d, yyyy')} - ${format(endDate, 'MMM d, yyyy')}`;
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
    const subject = `📊 Learnrithm Influencer Report - ${frequency.charAt(0).toUpperCase() + frequency.slice(1)}ly Update (${period})`;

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
    
    logger.info(`Found ${partnerData.length} partners to send ${frequency} reports to`);
    
    // Get all unique referring emails from the database
    const allReferringEmails = await prisma.partner.findMany({
      where: {
        referredByEmail: { not: null }
      },
      distinct: ['referredByEmail'],
      select: {
        referredByEmail: true
      }
    });

    // Create a map of email to report data for quick lookup
    const reportDataMap = new Map(
      partnerData.map(data => [data.referringPartner.email.toLowerCase(), data])
    );

    // Send report to each referring email, including those with zero referrals
    for (const { referredByEmail } of allReferringEmails) {
      if (!referredByEmail) continue;
      
      const email = referredByEmail.toLowerCase();
      const data = reportDataMap.get(email);
      
      try {
        if (data) {
          // Send report with actual data
          await sendPartnerReferralEmail(frequency, data, dateRange);
          logger.info(`Sent ${frequency} report to ${email}`);
        } else {
          // Send zero-referral report
          const zeroReportData: PartnerReferralData = {
            referringPartner: {
              id: '', // This will be a new empty string since we don't have the partner ID
              email: email,
              name: email.split('@')[0] // Use the part before @ as a fallback name
            },
            referredPartners: [],
            totalReferredPartners: 0,
            totalReferredUsers: 0,
            totalCashEarned: 0
          };
          
          await sendPartnerReferralEmail(frequency, zeroReportData, dateRange);
          logger.info(`Sent zero-referral ${frequency} report to ${email}`);
        }
      } catch (emailError) {
        logger.error(`Failed to send email to ${email}:`, emailError);
        // Continue with other emails even if one fails
      }
    }
    
    logger.info(`Completed ${frequency} partner referral report generation. Sent reports to ${partnerData.length} partners.`);
  } catch (error) {
    logger.error(`Error generating ${frequency} partner referral reports:`, error);
    throw error;
  }
}
