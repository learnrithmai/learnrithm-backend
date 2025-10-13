import { PrismaClient } from '@prisma/client';
import { format, subDays, startOfDay, endOfDay, startOfWeek, endOfWeek, startOfMonth, endOfMonth } from 'date-fns';
import { formattedPlan } from '../../utils/paymentUtils';

enum ReportFrequency {
  daily = 'daily',
  weekly = 'weekly',
  monthly = 'monthly'
}
import { sendEmail } from '../../utils/emailUtils';
import { pinoLog as logger } from '../../config/logging/pinoConfig';

const prisma = new PrismaClient();
const RECIPIENT_EMAILS = ['peter@learnrithm.com', 'iayvob@learnrithm.com'];

interface DateRange {
  startDate: Date;
  endDate: Date;
}

interface PartnerReferralData {
  id: string;
  name: string | null;
  email: string;
  referralCount: number;
}

/**
 * Generate date range for reports based on frequency and whether it's manually triggered
 */
function getDateRange(frequency: ReportFrequency, isManualTrigger: boolean = false): DateRange {
  const now = new Date();
  let startDate: Date = now; // Initialize with default
  let endDate: Date = now;

  switch (frequency) {
    case ReportFrequency.daily:
      if (isManualTrigger) {
        // For manual triggers, use current day up to now
        startDate = startOfDay(now);
        endDate = now;
      } else {
        // For scheduled reports (running at 23:59), use current day
        // Since it runs at the end of the day, it covers the full current day
        startDate = startOfDay(now);
        endDate = endOfDay(now);
      }
      break;
    case ReportFrequency.weekly:
      if (isManualTrigger) {
        // For manual triggers, use current week up to now
        startDate = startOfWeek(now, { weekStartsOn: 1 }); // Week starts on Monday
        endDate = now;
      } else {
        // For scheduled reports (running on Sunday at 2 AM), use the current week
        // This will be the week that just ended at midnight
        startDate = startOfWeek(now, { weekStartsOn: 1 });
        endDate = endOfWeek(now, { weekStartsOn: 1 });
      }
      break;
    case ReportFrequency.monthly:
      if (isManualTrigger) {
        // For manual triggers, use current month up to now
        startDate = startOfMonth(now);
        endDate = now;
      } else {
        // For scheduled reports (running on 1st of month at 3 AM), use the current month
        // This will be the month that just ended at midnight
        startDate = startOfMonth(now);
        endDate = endOfMonth(now);
      }
      break;
  }

  return { startDate, endDate };
}

/**
 * Generate report title based on frequency and date range
 */
function getReportTitle(frequency: ReportFrequency, { startDate, endDate }: DateRange, isManualTrigger: boolean = false): string {
  const realtimeTag = isManualTrigger ? ' (Real-Time)' : '';
  
  switch (frequency) {
    case ReportFrequency.daily:
      return `Learnrithm AI Daily Summary${realtimeTag} - ${format(startDate, 'MMM dd, yyyy')}`;
    case ReportFrequency.weekly:
      return `Learnrithm AI Weekly Summary${realtimeTag} - ${format(startDate, 'MMM dd')} to ${format(endDate, 'MMM dd, yyyy')}`;
    case ReportFrequency.monthly:
      return `Learnrithm AI Monthly Summary${realtimeTag} - ${format(startDate, 'MMMM yyyy')}`;
    default:
      return `Learnrithm AI Summary Report${realtimeTag} - ${format(startDate, 'MMM dd, yyyy')}`;
  }
}

/**
 * Generate and save analytics report
 * @param frequency - The frequency of the report (daily, weekly, monthly)
 * @param isManualTrigger - Whether this report is being manually triggered via API
 */
export async function generateAnalyticsReport(
  frequency: ReportFrequency, 
  isManualTrigger: boolean = true
): Promise<void> {
  try {
    const dateRange = getDateRange(frequency, isManualTrigger);
    const { startDate, endDate } = dateRange;
    
    logger.info(`Generating ${frequency} report for period: ${startDate.toISOString()} to ${endDate.toISOString()}`);

    // USER STATISTICS
    // Get new users in the period
    const newUsers = await prisma.user.findMany({
      where: {
        createdAt: {
          gte: startDate,
          lte: endDate
        }
      },
      select: {
        id: true,
        country: true
      }
    });

    // Count users by country
    const userCountriesMap = new Map<string, number>();
    let topUserCountry = null;
    let topUserCount = 0;

    newUsers.forEach(user => {
      if (user.country) {
        const currentCount = (userCountriesMap.get(user.country) || 0) + 1;
        userCountriesMap.set(user.country, currentCount);
        
        if (currentCount > topUserCount) {
          topUserCount = currentCount;
          topUserCountry = user.country;
        }
      }
    });

    const userCountriesData = Object.fromEntries(userCountriesMap.entries());

    // PARTNER STATISTICS
    // Get new partners in the period
    const newPartners = await prisma.partner.findMany({
      where: {
        startDate: {
          gte: startDate,
          lte: endDate
        }
      },
      select: {
        id: true,
        email: true,
        name: true,
        location: true
      }
    });

    // Count partners by country
    const partnerCountriesMap = new Map<string, number>();
    let topPartnerCountry = null;
    let topPartnerCount = 0;

    newPartners.forEach(partner => {
      if (partner.location) {
        const currentCount = (partnerCountriesMap.get(partner.location) || 0) + 1;
        partnerCountriesMap.set(partner.location, currentCount);
        
        if (currentCount > topPartnerCount) {
          topPartnerCount = currentCount;
          topPartnerCountry = partner.location;
        }
      }
    });

    const partnerCountriesData = Object.fromEntries(partnerCountriesMap.entries());

    // Get partners with referrals in this period
    const referralsInPeriod = await prisma.userReferred.findMany({
      where: {
        date: {
          gte: startDate,
          lte: endDate
        }
      },
      select: {
        partnerId: true,
        partnerEmail: true
      }
    });

    // Group referrals by partner
    const referralsByPartner = new Map<string, number>();
    referralsInPeriod.forEach(referral => {
      const currentCount = (referralsByPartner.get(referral.partnerId) || 0) + 1;
      referralsByPartner.set(referral.partnerId, currentCount);
    });

    // Find partner with most referrals
    let topReferralPartner = null;
    let maxReferrals = 0;
    
    for (const [partnerId, count] of referralsByPartner.entries()) {
      if (count > maxReferrals) {
        maxReferrals = count;
        topReferralPartner = partnerId;
      }
    }

    // Get detailed info for partners with referrals
    const partnersWithReferralsData: PartnerReferralData[] = [];

    for (const [partnerId, referralCount] of referralsByPartner.entries()) {
      const partner = await prisma.partner.findFirst({
        where: { id: partnerId },
        select: {
          id: true,
          name: true,
          email: true
        }
      });

      if (partner) {
        partnersWithReferralsData.push({
          id: partner.id,
          name: partner.name,
          email: partner.email,
          referralCount
        });
      }
    }

    // Sort partners by referral count in descending order
    partnersWithReferralsData.sort((a, b) => b.referralCount - a.referralCount);

    // SUBSCRIPTION STATISTICS
    // Get new subscriptions in the period
    const newSubscriptions = await prisma.subscription.findMany({
      where: {
        subscriptionCreatedAt: {
          // Note: subscriptionCreatedAt is a string in the schema, so we need to convert dates
          gte: startDate.toISOString(),
          lte: endDate.toISOString()
        }
      },
      select: {
        id: true,
        product: true
      }
    });

    // Get subscription invoices for revenue data
    const subscriptionInvoices = await prisma.subscriptionInvoice.findMany({
      where: {
        subscriptionStartAt: {
          // Note: subscriptionStartAt is a string in the schema, so we need to convert dates
          gte: startDate.toISOString(),
          lte: endDate.toISOString()
        }
      },
      select: {
        amount: true,
        currency: true,
        product: true
      }
    });

    // Calculate plan distribution
    const planDistribution = new Map<string, number>();
    newSubscriptions.forEach(subscription => {
      try {
        // Determine if the subscription is on trial based on product name
        const product = subscription.product as any;
        const isOnTrial = product?.toLowerCase().includes('trial');
        
        // Convert raw product name to standardized plan type using the formattedPlan function
        // This uses the same function as the rest of the app for consistency
        const plan = formattedPlan(product, isOnTrial);
        planDistribution.set(plan, (planDistribution.get(plan) || 0) + 1);
      } catch (error) {
        // If we can't parse the plan type, use the raw product name as fallback
        const plan = subscription.product || 'unknown';
        planDistribution.set(plan, (planDistribution.get(plan) || 0) + 1);
        logger.warn(`Could not format plan type for product: ${subscription.product}, using raw value`);
      }
    });

    // Calculate total revenue by currency
    const revenueByCurrency = new Map<string, number>();
    subscriptionInvoices.forEach(invoice => {
      const currency = invoice.currency || 'unknown';
      const amount = Number(invoice.amount) || 0;
      revenueByCurrency.set(currency, (revenueByCurrency.get(currency) || 0) + amount);
    });

    // PLATFORM ENGAGEMENT
    // Get new courses in the period with user data for country stats
    const newCourses = await prisma.course.findMany({
      where: {
        createdAt: {
          gte: startDate,
          lte: endDate
        }
      },
      select: {
        id: true,
        userId: true
      }
    });

    const newCoursesCount = newCourses.length;

    // Get users for courses to aggregate by country
    const courseUserIds = [...new Set(newCourses.map(course => course.userId).filter(Boolean))];
    const courseUsers = await prisma.user.findMany({
      where: {
        id: { in: courseUserIds as string[] }
      },
      select: {
        id: true,
        country: true
      }
    });

    const courseCountryMap = new Map<string, number>();
    newCourses.forEach(course => {
      const user = courseUsers.find(u => u.id === course.userId);
      const country = user?.country || 'unknown';
      courseCountryMap.set(country, (courseCountryMap.get(country) || 0) + 1);
    });

    let topCourseCountry = null;
    let maxCourses = 0;
    for (const [country, count] of courseCountryMap.entries()) {
      if (count > maxCourses) {
        maxCourses = count;
        topCourseCountry = country;
      }
    }

    // Get quiz completions in the period with user data for country stats
    const quizResults = await prisma.quizResult.findMany({
      where: {
        createdAt: {
          gte: startDate,
          lte: endDate
        }
      },
      select: {
        id: true,
        userId: true
      }
    });

    const quizCompletionsCount = quizResults.length;

    // Get users for quiz results to aggregate by country
    const quizUserIds = [...new Set(quizResults.map(quiz => quiz.userId).filter(Boolean))];
    const quizUsers = await prisma.user.findMany({
      where: {
        id: { in: quizUserIds as string[] }
      },
      select: {
        id: true,
        country: true
      }
    });

    const quizCountryMap = new Map<string, number>();
    quizResults.forEach(quiz => {
      const user = quizUsers.find(u => u.id === quiz.userId);
      const country = user?.country || 'unknown';
      quizCountryMap.set(country, (quizCountryMap.get(country) || 0) + 1);
    });

    let topQuizCountry = null;
    let maxQuizzes = 0;
    for (const [country, count] of quizCountryMap.entries()) {
      if (count > maxQuizzes) {
        maxQuizzes = count;
        topQuizCountry = country;
      }
    }

    // Get returning users (users who logged in during the period, but weren't created during the period)
    const returningUserCount = await prisma.user.count({
      where: {
        lastLogin: {
          gte: startDate,
          lte: endDate
        },
        createdAt: {
          lt: startDate
        }
      }
    });

    // FEEDBACK STATISTICS
    // Get feedback in the period
    const feedbackInPeriod = await prisma.feedback.findMany({
      where: {
        createdAt: {
          gte: startDate,
          lte: endDate
        }
      },
      select: {
        id: true,
        rating: true,
        comment: true,
        email: true,
        userId: true,
        country: true,
        source: true,
        createdAt: true
      }
    });

    // Calculate feedback statistics
    const totalFeedbackCount = feedbackInPeriod.length;
    const averageRating = totalFeedbackCount > 0
      ? feedbackInPeriod.reduce((sum, feedback) => sum + (Number(feedback.rating) || 0), 0) / totalFeedbackCount
      : 0;

    // Count feedback by rating
    const feedbackByRating = new Map<number, number>();
    feedbackInPeriod.forEach(feedback => {
      const rating = Number(feedback.rating) || 0;
      feedbackByRating.set(rating, (feedbackByRating.get(rating) || 0) + 1);
    });

    // Count feedback by source
    const feedbackBySource = new Map<string, number>();
    feedbackInPeriod.forEach(feedback => {
      const source = feedback.source || 'unknown';
      feedbackBySource.set(source, (feedbackBySource.get(source) || 0) + 1);
    });

    // Get recent feedback (last 5) for display in email
    const recentFeedback = feedbackInPeriod
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, 5)
      .map(feedback => ({
        rating: feedback.rating,
        comment: feedback.comment,
        email: feedback.email,
        source: feedback.source,
        createdAt: feedback.createdAt
      }));

    // MESSAGING STATISTICS
    // Get conversations created in the period
    const newConversationsCount = await prisma.conversation.count({
      where: {
        createdAt: {
          gte: startDate,
          lte: endDate
        },
        isDeleted: false
      }
    });

    // Get messages sent in the period with conversation and user data
    const messagesInPeriod = await (prisma as any).message.findMany({
      where: {
        timestamp: {
          gte: startDate,
          lte: endDate
        }
      },
      select: {
        id: true,
        role: true,
        timestamp: true,
        conversationId: true,
        conversation: {
          select: {
            userId: true
          }
        }
      }
    });

    const totalMessagesCount = messagesInPeriod.length;

    // Count messages by role (user vs assistant)
    const messagesByRole = new Map<string, number>();
    messagesInPeriod.forEach((message: any) => {
      const role = message.role || 'unknown';
      messagesByRole.set(role, (messagesByRole.get(role) || 0) + 1);
    });

    // Get country-wise message statistics
    const userIds = [...new Set(messagesInPeriod.map((msg: any) => msg.conversation?.userId as string).filter((id: string) => Boolean(id)))] as string[];
    const users = await prisma.user.findMany({
      where: {
        id: { in: userIds as string[] }
      },
      select: {
        id: true,
        country: true
      }
    });

    const countryMessageMap = new Map<string, number>();
    messagesInPeriod.forEach((message: any) => {
      const userId = message.conversation?.userId;
      const user = users.find(u => u.id === userId);
      const country = user?.country || 'unknown';
      countryMessageMap.set(country, (countryMessageMap.get(country) || 0) + 1);
    });

    // Find top country by message count
    let topMessageCountry = null;
    let maxMessages = 0;
    for (const [country, count] of countryMessageMap.entries()) {
      if (count > maxMessages) {
        maxMessages = count;
        topMessageCountry = country;
      }
    }

    // Get active conversations (conversations that had messages in the period)
    // Use the existing messagesInPeriod to extract unique conversation IDs
    const conversationIds = [...new Set(messagesInPeriod.map((msg: any) => String(msg.conversationId)))];

    // Get conversation details for active conversations
    const activeConversations = await (prisma as any).conversation.findMany({
      where: {
        id: {
          in: conversationIds
        },
        isDeleted: false
      },
      select: {
        id: true,
        userId: true,
        title: true,
        createdAt: true
      }
    });
    // Note: We're using a workaround due to the Prisma client not being updated yet
    // This will be stored in memory until the database is properly connected
    const report = {
      id: `report-${Date.now()}`,
      reportType: frequency,
      startDate,
      endDate,
      newUserCount: newUsers.length,
      userCountriesData: userCountriesData,
      topUserCountry: topUserCountry,
      newPartnerCount: newPartners.length,
      partnerCountriesData: partnerCountriesData,
      topPartnerCountry: topPartnerCountry,
      topReferralPartner,
      partnersWithReferrals: partnersWithReferralsData,
      newSubscriptionCount: newSubscriptions.length,
      planDistribution: Object.fromEntries(planDistribution.entries()),
      revenueByCurrency: Object.fromEntries(revenueByCurrency.entries()),
      newCoursesCount,
      courseCountryData: Object.fromEntries(courseCountryMap.entries()),
      topCourseCountry,
      quizCompletionsCount,
      quizCountryData: Object.fromEntries(quizCountryMap.entries()),
      topQuizCountry,
      returningUserCount,
      totalFeedbackCount,
      averageRating,
      feedbackByRating: Object.fromEntries(feedbackByRating.entries()),
      feedbackBySource: Object.fromEntries(feedbackBySource.entries()),
      recentFeedback,
      newConversationsCount,
      totalMessagesCount,
      messagesByRole: Object.fromEntries(messagesByRole.entries()),
      countryMessageData: Object.fromEntries(countryMessageMap.entries()),
      topMessageCountry,
      activeConversationsCount: activeConversations.length,
      recipientEmail: RECIPIENT_EMAILS.join(', ')
    };

    // Generate email content
    const emailContent = generateEmailContent(
      frequency,
      dateRange,
      {
        newUserCount: newUsers.length,
        userCountriesData,
        topUserCountry,
        newPartnerCount: newPartners.length,
        partnerCountriesData,
        topPartnerCountry,
        partnersWithReferrals: partnersWithReferralsData,
        newSubscriptionCount: newSubscriptions.length,
        planDistribution: Object.fromEntries(planDistribution.entries()),
        revenueByCurrency: Object.fromEntries(revenueByCurrency.entries()),
        newCoursesCount,
        courseCountryData: Object.fromEntries(courseCountryMap.entries()),
        topCourseCountry,
        quizCompletionsCount,
        quizCountryData: Object.fromEntries(quizCountryMap.entries()),
        topQuizCountry,
        returningUserCount,
        totalFeedbackCount,
        averageRating,
        feedbackByRating: Object.fromEntries(feedbackByRating.entries()),
        feedbackBySource: Object.fromEntries(feedbackBySource.entries()),
        recentFeedback,
        newConversationsCount,
        totalMessagesCount,
        messagesByRole: Object.fromEntries(messagesByRole.entries()),
        countryMessageData: Object.fromEntries(countryMessageMap.entries()),
        topMessageCountry,
        activeConversationsCount: activeConversations.length
      }
    );

    // Send email
    await sendAnalyticsEmail(frequency, dateRange, emailContent, report.id, isManualTrigger);

  } catch (error) {
    logger.error(`Error generating analytics report: ${error instanceof Error ? error.message : 'Unknown error'}`);
    throw error;
  }
}

/**
 * Generate email content for analytics report
 */
function generateEmailContent(
  frequency: ReportFrequency,
  dateRange: DateRange,
  data: any
): string {
  const { startDate, endDate } = dateRange;
  const title = getReportTitle(frequency, dateRange);
  
  // Format countries data for display
  const formatCountriesData = (countriesData: Record<string, number>) => {
    return Object.entries(countriesData)
      .sort(([, countA], [, countB]) => countB - countA)
      .map(([country, count]) => `${country}: ${count}`)
      .join('<br>');
  };

  // Format partners with referrals for display
  const formatPartnersWithReferrals = (partners: PartnerReferralData[]) => {
    if (partners.length === 0) return 'None';
    
    return partners
      .map(p => `${p.name || 'Unnamed'} (${p.email}) - ${p.referralCount} referrals`)
      .join('<br>');
  };

  // Format plan distribution for display
  const formatPlanDistribution = (planDist: Record<string, number>) => {
    return Object.entries(planDist)
      .map(([plan, count]) => `${plan}: ${count}`)
      .join('<br>');
  };

  return `
    <html>
      <head>
        <style>
          body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
          .container { max-width: 800px; margin: 0 auto; padding: 20px; }
          h1 { color: #2c3e50; }
          h2 { color: #3498db; margin-top: 30px; border-bottom: 1px solid #eee; padding-bottom: 10px; }
          .stat-box { background-color: #f9f9f9; padding: 15px; border-radius: 5px; margin-bottom: 10px; }
          .highlight { font-weight: bold; color: #e74c3c; }
          .footer { margin-top: 40px; font-size: 12px; color: #7f8c8d; }
        </style>
      </head>
      <body>
        <div class="container">
          <h1>${title}</h1>
          <p>Period: ${format(startDate, 'MMM dd, yyyy')} to ${format(endDate, 'MMM dd, yyyy')}</p>
          
          <h2>🧑‍💼 User Statistics</h2>
          <div class="stat-box">
            <p><strong>New Users:</strong> ${data.newUserCount}</p>
            <p><strong>Top Country:</strong> ${data.topUserCountry || 'No data'}</p>
            <p><strong>User Distribution by Country:</strong><br>
              ${formatCountriesData(data.userCountriesData)}
            </p>
          </div>
          
          <h2>🤝 Partner Statistics</h2>
          <div class="stat-box">
            <p><strong>New Partners:</strong> ${data.newPartnerCount}</p>
            <p><strong>Top Country:</strong> ${data.topPartnerCountry || 'No data'}</p>
            <p><strong>Partner Distribution by Country:</strong><br>
              ${formatCountriesData(data.partnerCountriesData)}
            </p>
            <p><strong>Partners with Referrals:</strong><br>
              ${formatPartnersWithReferrals(data.partnersWithReferrals)}
            </p>
          </div>
          
          <h2>💰 Subscription Statistics</h2>
          <div class="stat-box">
            <p><strong>New Subscriptions:</strong> ${data.newSubscriptionCount}</p>
            <p><strong>Plan Distribution:</strong><br>
              ${formatPlanDistribution(data.planDistribution)}
            </p>
            <p><strong>Total Revenue by Currency:</strong><br>
              ${Object.entries(data.revenueByCurrency).map(([currency, amount]) => {
                const symbol = currency === 'NGN' ? '₦' : '$';
                return `${currency}: ${symbol}${(amount as number).toFixed(2)}`;
              }).join('<br>')}
            </p>
          </div>
          
          <h2>📝 User Feedback</h2>
          <div class="stat-box">
            <p><strong>Total Feedback:</strong> ${data.totalFeedbackCount}</p>
            <p><strong>Average Rating:</strong> ${data.averageRating ? data.averageRating.toFixed(1) : 'No ratings'}</p>
            ${data.feedbackByRating && Object.keys(data.feedbackByRating).length > 0 ? `
              <p><strong>Rating Distribution:</strong><br>
                ${Object.entries(data.feedbackByRating).map(([rating, count]) => `${rating}⭐: ${count}`).join('<br>')}
              </p>
            ` : ''}
            ${data.feedbackBySource && Object.keys(data.feedbackBySource).length > 0 ? `
              <p><strong>Feedback by Source:</strong><br>
                ${Object.entries(data.feedbackBySource).map(([source, count]) => `${source}: ${count}`).join('<br>')}
              </p>
            ` : ''}
            ${data.recentFeedback && data.recentFeedback.length > 0 ? `
              <h3>Recent Feedback</h3>
              ${data.recentFeedback.map((feedback: { rating: number; comment?: string; email: string; source: string; createdAt: Date }) => `
                <div style="border: 1px solid #ddd; padding: 10px; margin: 5px 0; border-radius: 3px;">
                  <p><strong>${feedback.rating}⭐</strong> - ${feedback.email} (${feedback.source})</p>
                  ${feedback.comment ? `<p><em>"${feedback.comment}"</em></p>` : ''}
                </div>
              `).join('')}
            ` : '<p>No recent feedback</p>'}
          <h2>📚 Course and Quiz Statistics</h2>
          <div class="stat-box">
            <p><strong>New Courses Generated:</strong> ${data.newCoursesCount}</p>
            <p><strong>Quiz Completions:</strong> ${data.quizCompletionsCount}</p>
            <p><strong>Top Country by Courses:</strong> ${data.topCourseCountry || 'No data'}</p>
            ${data.courseCountryData && Object.keys(data.courseCountryData).length > 0 ? `
              <p><strong>Courses by Country:</strong><br>
                ${Object.entries(data.courseCountryData).map(([country, count]) => `${country}: ${count}`).join('<br>')}
              </p>
            ` : ''}
            <p><strong>Top Country by Quizzes:</strong> ${data.topQuizCountry || 'No data'}</p>
            ${data.quizCountryData && Object.keys(data.quizCountryData).length > 0 ? `
              <p><strong>Quizzes by Country:</strong><br>
                ${Object.entries(data.quizCountryData).map(([country, count]) => `${country}: ${count}`).join('<br>')}
              </p>
            ` : ''}
          </div>

          <h2>💬 Messaging Activity</h2>
          <div class="stat-box">
            <p><strong>New Conversations:</strong> ${data.newConversationsCount}</p>
            <p><strong>Total Messages:</strong> ${data.totalMessagesCount}</p>
            <p><strong>Active Conversations:</strong> ${data.activeConversationsCount}</p>
            ${data.messagesByRole && Object.keys(data.messagesByRole).length > 0 ? `
              <p><strong>Messages by Role:</strong><br>
                ${Object.entries(data.messagesByRole).map(([role, count]) => `${role}: ${count}`).join('<br>')}
              </p>
            ` : ''}
            <p><strong>Top Country by Messages:</strong> ${data.topMessageCountry || 'No data'}</p>
            ${data.countryMessageData && Object.keys(data.countryMessageData).length > 0 ? `
              <p><strong>Messages by Country:</strong><br>
                ${Object.entries(data.countryMessageData).map(([country, count]) => `${country}: ${count}`).join('<br>')}
              </p>
            ` : ''}
          </div>
          
          <div class="footer">
            <p>This is an automated report from Learnrithm AI Analytics System.</p>
            <p>Generated on ${format(new Date(), 'MMM dd, yyyy HH:mm:ss')}</p>
          </div>
        </div>
      </body>
    </html>
  `;
}

/**
 * Send analytics email report
 */
async function sendAnalyticsEmail(
  frequency: ReportFrequency,
  dateRange: DateRange,
  emailContent: string,
  reportId: string,
  isManualTrigger: boolean = false
): Promise<void> {
  try {
    const title = getReportTitle(frequency, dateRange, isManualTrigger);
    
    // Send email to each recipient
    for (const email of RECIPIENT_EMAILS) {
      await sendEmail({
        to: email,
        subject: title,
        html: emailContent
      });
    }
    
    // Update report as sent - using console log until Prisma client is updated
    // In the actual implementation, we would update the report in the database
    logger.info(`Report ${reportId} marked as sent at ${new Date().toISOString()}`);
    
    logger.info(`Successfully sent ${frequency} analytics report to ${RECIPIENT_EMAILS.join(', ')}`);
  } catch (error) {
    logger.error(`Failed to send analytics email: ${error instanceof Error ? error.message : 'Unknown error'}`);
    throw error;
  }
}
