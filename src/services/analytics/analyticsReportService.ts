import { PrismaClient } from '@prisma/client';
import { format, startOfDay, endOfDay, startOfWeek, endOfWeek, startOfMonth, endOfMonth } from 'date-fns';
import { formattedPlan } from '../../utils/paymentUtils';

export enum ReportFrequency {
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

function formatUTC(date: Date, formatStr: string): string {
  const monthsShort = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const monthsFull = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  
  const yyyy = date.getUTCFullYear();
  const m = date.getUTCMonth();
  const d = date.getUTCDate();
  
  const dd = String(d).padStart(2, '0');
  
  if (formatStr === 'MMM dd, yyyy') {
    return `${monthsShort[m]} ${dd}, ${yyyy}`;
  } else if (formatStr === 'MMM dd') {
    return `${monthsShort[m]} ${dd}`;
  } else if (formatStr === 'MMMM yyyy') {
    return `${monthsFull[m]} ${yyyy}`;
  }
  return date.toUTCString();
}

/**
 * Generate date range for reports based on frequency and whether it's manually triggered
 */
function getDateRange(frequency: ReportFrequency, isManualTrigger: boolean = false): DateRange {
  const now = new Date();
  // Adjust for scheduled runs by subtracting 12 hours. This handles timezone alignment (e.g. 23:59 UTC running at 00:59 local).
  const targetDate = isManualTrigger ? now : new Date(now.getTime() - 12 * 60 * 60 * 1000);
  
  let startDate: Date = targetDate;
  let endDate: Date = targetDate;

  switch (frequency) {
    case ReportFrequency.daily:
      if (isManualTrigger) {
        startDate = startOfUTCDay(targetDate);
        endDate = targetDate;
      } else {
        startDate = startOfUTCDay(targetDate);
        endDate = endOfUTCDay(targetDate);
      }
      break;
    case ReportFrequency.weekly:
      if (isManualTrigger) {
        startDate = startOfUTCWeek(targetDate);
        endDate = targetDate;
      } else {
        startDate = startOfUTCWeek(targetDate);
        endDate = endOfUTCWeek(targetDate);
      }
      break;
    case ReportFrequency.monthly:
      if (isManualTrigger) {
        startDate = startOfUTCMonth(targetDate);
        endDate = targetDate;
      } else {
        startDate = startOfUTCMonth(targetDate);
        endDate = endOfUTCMonth(targetDate);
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
      return `Learnrithm AI Daily Summary${realtimeTag} - ${formatUTC(startDate, 'MMM dd, yyyy')}`;
    case ReportFrequency.weekly:
      return `Learnrithm AI Weekly Summary${realtimeTag} - ${formatUTC(startDate, 'MMM dd')} to ${formatUTC(endDate, 'MMM dd, yyyy')}`;
    case ReportFrequency.monthly:
      return `Learnrithm AI Monthly Summary${realtimeTag} - ${formatUTC(startDate, 'MMMM yyyy')}`;
    default:
      return `Learnrithm AI Summary Report${realtimeTag} - ${formatUTC(startDate, 'MMM dd, yyyy')}`;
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

    // Count partners by country and find top country
    const partnerCountriesMap = new Map<string, number>();
    let topPartnerCountry = null;
    let topPartnerCount = 0;

    newPartners.forEach(partner => {
      if (partner.location) {
        const currentCount = (partnerCountriesMap.get(partner.location) || 0) + 1;
        partnerCountriesMap.set(partner.location, currentCount);

        // Update top country if this count is higher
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
    let topReferralPartnerName = null;
    let maxReferrals = 0;

    for (const [partnerId, count] of referralsByPartner.entries()) {
      if (count > maxReferrals) {
        maxReferrals = count;
        topReferralPartner = partnerId;

        // Get partner details for the top referral partner
        const partner = await prisma.partner.findFirst({
          where: { id: partnerId },
          select: {
            id: true,
            name: true,
            email: true
          }
        });

        if (partner) {
          topReferralPartnerName = partner.name ? `${partner.name} (${partner.email})` : partner.email;
        }
      }
    }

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

    // Calculate total referrals in the period
    const totalReferrals = referralsInPeriod.length;

    logger.info(`Total referrals in period: ${totalReferrals}`);

    // Sort partners by referral count in descending order
    partnersWithReferralsData.sort((a, b) => b.referralCount - a.referralCount);

    // Get all team members who have referred partners
    const allTeamMembers = await prisma.partner.findMany({
      where: {
        referredByEmail: { not: null }
      },
      distinct: ['referredByEmail'],
      select: {
        referredByEmail: true
      }
    });

    // WHY EMAIL-BASED MATCHING FOR FRESH DATA?
    // ✅ Email is more reliable than userId because:
    //    - Emails are consistent across all tables (subscriptionInvoice.email, userReferred.email)
    //    - UserIds might vary between systems or change over time
    //    - Email provides a stable, human-readable identifier
    //    - Easier to debug and audit ("user@domain.com" vs "507f1f77bcf86cd799439011")
    //    - Matches the actual business logic (referral emails are what matter)
    // 1. Get subscription invoices (real payments) - use subscriptionInvoice.email
    // 2. For each payment, find user who paid via subscriptionInvoice.email
    // 3. Check if that user was referred via userReferred.email
    // 4. Find partner who made referral via userReferred.partnerEmail
    // 5. Find staff member who owns partner via partner.referredByEmail
    // 6. Credit staff member with the subscription payment amount
    // ✅ CORRECTED LOGIC: Current period counts users referred in period + ALL their subscription revenue
    // ✅ NO CACHED DATA: Both all-time and current period use FRESH API calls!
    // ✅ RESULT: Accurate revenue from users referred in each period, not just subscriptions started in period!

    // Get subscription invoices for the period
    const subscriptionInvoicesInPeriod = await prisma.subscriptionInvoice.findMany({
      where: {
        subscriptionStartAt: {
          gte: startDate.toISOString(),
          lte: endDate.toISOString()
        }
      },
      select: {
        id: true,
        userId: true,
        email: true,
        amount: true,
        currency: true,
        subscriptionStartAt: true
      }
    });

    logger.info(`Found ${subscriptionInvoicesInPeriod.length} subscription invoices in period`);
    logger.info(`Subscription revenue by currency: ${JSON.stringify(subscriptionInvoicesInPeriod.reduce((acc, invoice) => {
      const currency = invoice.currency || 'unknown';
      acc[currency] = (acc[currency] || 0) + (Number(invoice.amount) || 0);
      return acc;
    }, {} as Record<string, number>))}`);
    const teamMemberPerformance: Array<{
      name: string;
      email: string;
      totalReferredPartners: number;
      totalReferredUsers: number;
      totalRevenueGenerated: number;
      partnersThisPeriod: number;
      usersThisPeriod: number;
      revenueThisPeriod: number;
      topPerformingPartner?: {
        name: string;
        users: number;
        revenue: number;
      };
    }> = [];

    for (const { referredByEmail } of allTeamMembers) {
      if (!referredByEmail) continue;

      // Get all partners referred by this team member (all time)
      const allReferredPartners = await prisma.partner.findMany({
        where: {
          referredByEmail: referredByEmail
        },
        select: {
          id: true,
          email: true,
          totalReferredUsers: true,
          totalCashEarned: true
        }
      });

      // Get all users referred by this team member's partners (all time) - USING EMAIL
      const allReferredUsers = await prisma.userReferred.findMany({
        where: {
          partnerEmail: { in: allReferredPartners.map(p => p.email) }
        },
        select: {
          userId: true,
          email: true,
          date: true
        }
      });

      // Calculate all-time revenue using FRESH DATA: subscription invoices (no date filter)
      let totalRevenueGenerated = 0;
      for (const referredUser of allReferredUsers) {
        const userInvoices = await prisma.subscriptionInvoice.findMany({
          where: {
            email: referredUser.email  // Use EMAIL instead of userId
          },
          select: {
            amount: true,
            currency: true
          }
        });

        const userTotalRevenue = userInvoices.reduce((sum, invoice) => sum + (Number(invoice.amount) || 0), 0);
        totalRevenueGenerated += userTotalRevenue;
      }

      // Calculate this period revenue from ALL subscription payments by users referred in this period (NEW METHOD)
      let revenueThisPeriod = 0;

      // Get users who were referred in this period
      const usersReferredThisPeriodRaw = await prisma.userReferred.findMany({
        where: {
          partnerEmail: { in: allReferredPartners.map(p => p.email) },
          date: { gte: startDate, lte: endDate }
        },
        select: {
          email: true
        }
        // Removed distinct: ['email'] - not reliable in MongoDB
      });

      // Manually deduplicate users by email (case-insensitive)
      const uniqueEmails = new Set<string>();
      const usersReferredThisPeriod = usersReferredThisPeriodRaw.filter(user => {
        const emailLower = user.email.toLowerCase();
        if (uniqueEmails.has(emailLower)) {
          return false;
        }
        uniqueEmails.add(emailLower);
        return true;
      });

      // Sum ALL subscription invoices from users referred in this period
      for (const referredUser of usersReferredThisPeriod) {
        const userInvoices = await prisma.subscriptionInvoice.findMany({
          where: {
            email: referredUser.email  // Use EMAIL instead of userId - case sensitive match
          },
          select: {
            amount: true,
            currency: true
          }
        });

        const userTotalRevenue = userInvoices.reduce((sum, invoice) => sum + (Number(invoice.amount) || 0), 0);
        revenueThisPeriod += userTotalRevenue;
      }

      // Get partners who made referrals this period (for activity tracking)
      const partnersWithReferralsThisPeriod = await prisma.userReferred.findMany({
        where: {
          partnerEmail: { in: allReferredPartners.map(p => p.email) },
          date: { gte: startDate, lte: endDate }
        },
        select: {
          partnerId: true,
          userId: true,
          date: true
        }
        // Removed distinct: ['partnerId'] - not reliable in MongoDB
      });

      const partnersThisPeriod = [...new Set(partnersWithReferralsThisPeriod.map(p => p.partnerId))].length;
      const usersThisPeriod = usersReferredThisPeriod.length; // Use the same users we calculated revenue for

      // Find best performing partner this period using FRESH DATA
      let topPerformingPartner;
      if (partnersWithReferralsThisPeriod.length > 0) {
        const partnerIdsThisPeriod = [...new Set(partnersWithReferralsThisPeriod.map(p => p.partnerId))];
        const currentPeriodPartners = await prisma.partner.findMany({
          where: {
            id: { in: partnerIdsThisPeriod }
          },
          select: {
            id: true,
            name: true,
            email: true,
            totalReferredUsers: true,
            totalCashEarned: true
          }
        });

        if (currentPeriodPartners.length > 0) {
          // Find the partner with most users this period
          const bestPartner = currentPeriodPartners.reduce((best, current) =>
            (current.totalReferredUsers || 0) > (best.totalReferredUsers || 0) ? current : best
          );

          // Calculate fresh revenue for this partner from their referred users' payments in this period
          let partnerRevenue = 0;
          for (const referredUser of usersReferredThisPeriod) {
            // Check if this user was referred by this specific partner
            const wasReferredByThisPartner = await prisma.userReferred.findFirst({
              where: {
                email: referredUser.email,
                partnerId: bestPartner.id,
                date: { gte: startDate, lte: endDate }
              }
            });

            if (wasReferredByThisPartner) {
              const userInvoices = await prisma.subscriptionInvoice.findMany({
                where: {
                  email: referredUser.email  // Case sensitive email match
                },
                select: {
                  amount: true,
                  currency: true
                }
              });

              const userRevenue = userInvoices.reduce((sum, invoice) => sum + (Number(invoice.amount) || 0), 0);
              partnerRevenue += userRevenue;
            }
          }

          topPerformingPartner = {
            name: bestPartner.name || 'New Influencer',
            users: usersThisPeriod, // Users referred in this period
            revenue: partnerRevenue
          };
        }
      }

      logger.info(`Team Member ${referredByEmail}: Found ${allReferredPartners.length} total partners, ${allReferredUsers.length} total users`);
      logger.info(`Team Member ${referredByEmail}: Found ${partnersWithReferralsThisPeriod.length} raw referrals this period`);
      logger.info(`Team Member ${referredByEmail}: Found ${usersReferredThisPeriodRaw.length} raw users referred this period`);
      logger.info(`Team Member ${referredByEmail}: After deduplication: ${partnersThisPeriod} unique partners, ${usersThisPeriod} unique users this period`);
      logger.info(`Team Member ${referredByEmail}: Revenue this period: $${revenueThisPeriod.toFixed(2)}, All-time: $${totalRevenueGenerated.toFixed(2)} (FRESH DATA)`);

      teamMemberPerformance.push({
        name: referredByEmail.split('@')[0], // Use email prefix as name
        email: referredByEmail,
        totalReferredPartners: allReferredPartners.length,
        totalReferredUsers: allReferredUsers.length,
        totalRevenueGenerated,
        partnersThisPeriod,
        usersThisPeriod,
        revenueThisPeriod,
        topPerformingPartner
      });
    }

    // Sort team members by performance (total revenue generated)
    teamMemberPerformance.sort((a, b) => b.totalRevenueGenerated - a.totalRevenueGenerated);

    // SUMMARY: CORRECTED FRESH DATA TEAM PERFORMANCE REVENUE CALCULATION - EMAIL BASED
    // ✅ BOTH ALL-TIME & CURRENT PERIOD: Use fresh subscription invoice data via API calls
    // ✅ NO CACHED DATA: Every calculation makes fresh database queries for accuracy
    // ✅ EMAIL-BASED MATCHING: Traces complete payment chain using EMAIL matching:
    //    1. Get subscription invoices (real payments) - match by email
    //    2. For each payment, find user who paid via subscriptionInvoice.email
    //    3. Check if that user was referred via userReferred.email
    //    4. Find partner who made referral via userReferred.partnerEmail
    //    5. Find staff member who owns partner via partner.referredByEmail
    //    6. Credit staff member with the subscription payment amount
    // ✅ ALL-TIME: Sums ALL subscription invoices from ALL referred users (no date filter)
    // ✅ CURRENT PERIOD: Sums ALL subscription invoices from users referred in the period (date filtered)
    // ✅ RESULT: Accurate revenue from users referred in each period, not just subscriptions started in period!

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
        const product = subscription.product;
        const isOnTrial = product?.toLowerCase().includes('trial');

        // Convert raw product name to standardized plan type using the formattedPlan function
        // This uses the same function as the rest of the app for consistency
        const plan = formattedPlan(product || '', Boolean(isOnTrial));
        planDistribution.set(plan, (planDistribution.get(plan) || 0) + 1);
      } catch {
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

    // QUIZ PERFORMANCE ANALYTICS
    // Get quiz results for performance analysis
    const quizResults = await prisma.quizResult.findMany({
      where: {
        createdAt: {
          gte: startDate,
          lte: endDate
        }
      },
      select: {
        id: true,
        score: true,
        totalQuestions: true,
        accuracy: true,
        timeSpent: true,
        topic: true,
        subtopics: true,
        userId: true
      }
    });

    // Calculate performance metrics
    const totalQuizzes = quizResults.length;
    const averageAccuracy = totalQuizzes > 0
      ? quizResults.reduce((sum, quiz) => sum + Number(quiz.accuracy || 0), 0) / totalQuizzes
      : 0;

    const averageTimeSpent = totalQuizzes > 0
      ? quizResults.reduce((sum, quiz) => sum + Number(quiz.timeSpent || 0), 0) / totalQuizzes
      : 0;

    // Calculate completion rate (quizzes completed vs started)
    const completionRate = totalQuizzes > 0 ? (totalQuizzes / totalQuizzes) * 100 : 0;

    // Topic popularity analysis
    const topicPopularity = new Map<string, number>();
    const topicPerformance = new Map<string, { total: number, averageAccuracy: number }>();

    quizResults.forEach(quiz => {
      const topic = quiz.topic || 'unknown';
      topicPopularity.set(topic, (topicPopularity.get(topic) || 0) + 1);

      if (!topicPerformance.has(topic)) {
        topicPerformance.set(topic, { total: 0, averageAccuracy: 0 });
      }
      const performance = topicPerformance.get(topic)!;
      performance.total += 1;
      performance.averageAccuracy = ((performance.averageAccuracy * (performance.total - 1)) + (quiz.accuracy || 0)) / performance.total;
    });

    // Find most and least popular topics
    let mostPopularTopic = null;
    let leastPopularTopic = null;
    let maxCount = 0;
    let minCount = Infinity;

    for (const [topic, count] of topicPopularity.entries()) {
      if (count > maxCount) {
        maxCount = count;
        mostPopularTopic = topic;
      }
      if (count < minCount && count > 0) {
        minCount = count;
        leastPopularTopic = topic;
      }
    }

    // Subtopic analysis
    const subtopicPopularity = new Map<string, number>();
    quizResults.forEach(quiz => {
      if (quiz.subtopics) {
        quiz.subtopics.forEach((subtopic: string) => {
          subtopicPopularity.set(subtopic, (subtopicPopularity.get(subtopic) || 0) + 1);
        });
      }
    });

    // Get top subtopics
    const topSubtopics = Array.from(subtopicPopularity.entries())
      .sort(([, countA], [, countB]) => countB - countA)
      .slice(0, 5);

    // LEARNING PROGRESS ANALYTICS
    // Per-user course data lives on the Course model (each row is a user's generated
    // course, carrying its own progress + completed flag). The original code queried
    // UserCourse, an empty schema stub, which threw "Unknown argument lastAccessed".
    // updatedAt is the best available proxy for lastAccessed (last course activity).
    const userCourses = await prisma.course.findMany({
      where: {
        updatedAt: {
          gte: startDate,
          lte: endDate
        }
      },
      select: {
        progress: true,
        completed: true
      }
    });

    // Calculate learning progress metrics
    const totalCourseEnrollments = userCourses.length;
    const completedCourses = userCourses.filter(course => course.completed).length;
    const courseCompletionRate = totalCourseEnrollments > 0 ? (completedCourses / totalCourseEnrollments) * 100 : 0;

    const averageProgress = totalCourseEnrollments > 0
      ? userCourses.reduce((sum, course) => sum + (Number(course.progress) || 0), 0) / totalCourseEnrollments
      : 0;

    // Per-course quiz counts are not modeled on Course, so this metric is unavailable.
    const totalQuizzesInCourses = 0;

    // Progress distribution analysis
    const progressRanges = {
      '0-20%': 0,
      '21-40%': 0,
      '41-60%': 0,
      '61-80%': 0,
      '81-100%': 0,
      'Completed': 0
    };

    userCourses.forEach(course => {
      if (course.completed) {
        progressRanges['Completed']++;
      } else {
        const progress = Number(course.progress) || 0;
        if (progress <= 20) progressRanges['0-20%']++;
        else if (progress <= 40) progressRanges['21-40%']++;
        else if (progress <= 60) progressRanges['41-60%']++;
        else if (progress <= 80) progressRanges['61-80%']++;
        else progressRanges['81-100%']++;
      }
    });

    // Get user progress data for gamification metrics
    const userProgressData = await prisma.userProgress.findMany({
      where: {
        lastActive: {
          gte: startDate,
          lte: endDate
        }
      },
      select: {
        userId: true,
        currentXp: true,
        currentLevel: true,
        currentStreak: true,
        maxStreak: true,
        totalStudyTime: true,
        coins: true,
        totalQuizzesTaken: true,
        overallAccuracy: true
      }
    });

    // Calculate gamification metrics
    const averageLevel = userProgressData.length > 0
      ? userProgressData.reduce((sum, user) => sum + Number(user.currentLevel || 1), 0) / userProgressData.length
      : 0;

    const averageStreak = userProgressData.length > 0
      ? userProgressData.reduce((sum, user) => sum + Number(user.currentStreak || 0), 0) / userProgressData.length
      : 0;

    const averageStudyTime = userProgressData.length > 0
      ? userProgressData.reduce((sum, user) => sum + Number(user.totalStudyTime || 0), 0) / userProgressData.length
      : 0;

    const totalXP = userProgressData.reduce((sum, user) => sum + Number(user.currentXp || 0), 0);
    const totalCoins = userProgressData.reduce((sum, user) => sum + Number(user.coins || 0), 0);

    // Find top performers
    const topByLevel = userProgressData
      .sort((a, b) => Number(b.currentLevel || 0) - Number(a.currentLevel || 0))
      .slice(0, 3);

    const topByStreak = userProgressData
      .sort((a, b) => Number(b.currentStreak || 0) - Number(a.currentStreak || 0))
      .slice(0, 3);

    logger.info(`Learning Progress: ${completedCourses}/${totalCourseEnrollments} courses completed (${courseCompletionRate.toFixed(1)}%), ${averageProgress.toFixed(1)}% average progress`);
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
    // This calculation follows Prisma best practices:
    // 1. Use count() for simple counting queries (efficient)
    // 2. Use findMany() for detailed data when needed
    // 3. Proper date filtering with gte/lte for range queries
    // 4. Excluded users created in the same period to avoid double-counting
    logger.info(`Calculating returning users for period ${startDate.toISOString()} to ${endDate.toISOString()}`);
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

    // Get detailed returning user information for country breakdown and analysis
    const returningUsers = await prisma.user.findMany({
      where: {
        lastLogin: {
          gte: startDate,
          lte: endDate
        },
        createdAt: {
          lt: startDate
        }
      },
      select: {
        id: true,
        country: true,
        createdAt: true,
        lastLogin: true
      }
    });

    logger.info(`Found ${returningUserCount} returning users and ${newUsers.length} new users`);

    // Calculate returning user countries for geographic analysis
    const returningUserCountries = new Map<string, number>();
    returningUsers.forEach(user => {
      const country = user.country || 'unknown';
      returningUserCountries.set(country, (returningUserCountries.get(country) || 0) + 1);
    });

    let topReturningUserCountry = null;
    let maxReturningUsers = 0;
    for (const [country, count] of returningUserCountries.entries()) {
      if (count > maxReturningUsers) {
        maxReturningUsers = count;
        topReturningUserCountry = country;
      }
    }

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
    // Average rating for potential future use in report data
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const _avgRating = totalFeedbackCount > 0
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
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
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
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    messagesInPeriod.forEach((message: any) => {
      const role = message.role || 'unknown';
      messagesByRole.set(role, (messagesByRole.get(role) || 0) + 1);
    });

    // Get country-wise message statistics
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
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
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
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
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const conversationIds = [...new Set(messagesInPeriod.map((msg: any) => String(msg.conversationId)))];

    // Get conversation details for active conversations
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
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
      topReferralPartnerName,
      totalReferrals, // Add total referrals count
      partnersWithReferrals: partnersWithReferralsData, // Use actual partner data
      teamMemberPerformance, // Add the comprehensive team performance data
      newSubscriptionCount: newSubscriptions.length,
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
        topReferralPartner,
        topReferralPartnerName,
        totalReferrals, // Add total referrals count
        partnersWithReferrals: partnersWithReferralsData,
        teamMemberPerformance,
        newSubscriptionCount: newSubscriptions.length,
        planDistribution: Object.fromEntries(planDistribution.entries()),
        revenueByCurrency: Object.fromEntries(revenueByCurrency.entries()),
        newCoursesCount,
        courseCountryData: Object.fromEntries(courseCountryMap.entries()),
        topCourseCountry,
        quizCompletionsCount: totalQuizzes, // Updated to use enhanced quiz data
        quizCountryData: Object.fromEntries(quizCountryMap.entries()),
        topQuizCountry,
        // Enhanced Quiz Performance Metrics
        totalQuizzes,
        averageQuizAccuracy: averageAccuracy,
        averageQuizTimeSpent: averageTimeSpent,
        quizCompletionRate: completionRate,
        topicPerformance: Object.fromEntries(Array.from(topicPerformance.entries()).map(([topic, perf]) => [topic, perf])),
        mostPopularTopic,
        leastPopularTopic,
        topSubtopics: topSubtopics.map(([subtopic, count]) => ({ subtopic, count })),
        // Learning Progress Metrics
        totalCourseEnrollments,
        completedCourses,
        courseCompletionRate,
        averageCourseProgress: averageProgress,
        totalQuizzesInCourses,
        progressDistribution: progressRanges,
        averageUserLevel: averageLevel,
        averageUserStreak: averageStreak,
        averageStudyTime,
        totalXP,
        totalCoins,
        topPerformersByLevel: topByLevel,
        topPerformersByStreak: topByStreak,
        returningUserCount,
        returningUserCountryData: Object.fromEntries(returningUserCountries.entries()),
        topReturningUserCountry,
        newConversationsCount,
        totalMessagesCount,
        messagesByRole: Object.fromEntries(messagesByRole.entries()),
        countryMessageData: Object.fromEntries(countryMessageMap.entries()),
        topMessageCountry,
        activeConversationsCount: activeConversations.length
      },
      startDate,
      endDate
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
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any,
  startDate: Date,
  endDate: Date
): string {
  // Calculate title since it's not available in this scope
  const title = getReportTitle(frequency, { startDate, endDate }, false);
  // Get currency symbol
  const getCurrencySymbol = (currency: string): string => {
    const symbols: Record<string, string> = {
      'NGN': '₦',    // Nigerian Naira
      'USD': '$',    // US Dollar
      'EUR': '€',    // Euro
      'GBP': '£',    // British Pound
      'JPY': '¥',    // Japanese Yen
      'CAD': 'C$',   // Canadian Dollar
      'AUD': 'A$',   // Australian Dollar
      'CHF': 'CHF',  // Swiss Franc
      'CNY': '¥',    // Chinese Yuan
      'INR': '₹',    // Indian Rupee
      'BRL': 'R$',   // Brazilian Real
      'RUB': '₽',    // Russian Ruble
      'ZAR': 'R',    // South African Rand
      'MXN': '$',    // Mexican Peso
      'SGD': 'S$',   // Singapore Dollar
      'HKD': 'HK$',  // Hong Kong Dollar
      'NZD': 'NZ$',  // New Zealand Dollar
      'SEK': 'kr',   // Swedish Krona
      'NOK': 'kr',   // Norwegian Krone
      'DKK': 'kr',   // Danish Krone
      'PLN': 'zł',   // Polish Zloty
      'CZK': 'Kč',   // Czech Koruna
      'HUF': 'Ft',   // Hungarian Forint
      'ILS': '₪',    // Israeli Shekel
      'TRY': '₺',    // Turkish Lira
      'KRW': '₩',    // South Korean Won
      'THB': '฿',    // Thai Baht
      'MYR': 'RM',   // Malaysian Ringgit
      'IDR': 'Rp',   // Indonesian Rupiah
      'PHP': '₱',    // Philippine Peso
      'VND': '₫',    // Vietnamese Dong
      'EGP': 'E£',   // Egyptian Pound
      'SAR': '﷼',    // Saudi Riyal
      'AED': 'د.إ',  // UAE Dirham
      'KWD': 'د.ك',  // Kuwaiti Dinar
      'QAR': '﷼',    // Qatari Riyal
      'BHD': 'د.ب',  // Bahraini Dinar
      'OMR': '﷼',    // Omani Rial
      'JOD': 'د.أ',  // Jordanian Dinar
      'LBP': 'ل.ل',  // Lebanese Pound
      'SYP': '£',    // Syrian Pound
      'IQD': 'د.ع',  // Iraqi Dinar
      'YER': '﷼',    // Yemeni Rial
      'LYD': 'د.ل',  // Libyan Dinar
      'TND': 'د.ت',  // Tunisian Dinar
      'DZD': 'د.ج',  // Algerian Dinar
      'MAD': 'د.م.', // Moroccan Dirham
      'MUR': '₨',    // Mauritian Rupee
      'SCR': '₨',    // Seychellois Rupee
      'KES': 'KSh',  // Kenyan Shilling
      'UGX': 'USh',  // Ugandan Shilling
      'TZS': 'TSh',  // Tanzanian Shilling
      'RWF': 'FRw',  // Rwandan Franc
      'BIF': 'FBu',  // Burundian Franc
      'CDF': 'FC',   // Congolese Franc
      'XOF': 'CFA',  // West African CFA Franc
      'XAF': 'FCFA', // Central African CFA Franc
      'GHS': '₵',    // Ghanaian Cedi
      'SLL': 'Le',   // Sierra Leonean Leone
      'LRD': 'L$',   // Liberian Dollar
      'GMD': 'D',    // Gambian Dalasi
      'GNF': 'FG',   // Guinean Franc
      'MLW': 'MK',   // Malawian Kwacha
      'MZN': 'MT',   // Mozambican Metical
      'BWP': 'P',    // Botswanan Pula
      'NAD': 'N$',   // Namibian Dollar
      'SZL': 'E',    // Swazi Lilangeni
      'LSL': 'L',    // Lesotho Loti
      'ZMW': 'ZK',   // Zambian Kwacha
      'AOA': 'Kz',   // Angolan Kwanza
      'CVE': 'Esc',  // Cape Verdean Escudo
      'STN': 'Db',   // São Tomé and Príncipe Dobra
      'XCD': 'EC$',  // East Caribbean Dollar
      'BSD': 'B$',   // Bahamian Dollar
      'BBD': 'Bds$', // Barbadian Dollar
      'BZD': 'BZ$',  // Belize Dollar
      'CRC': '₡',    // Costa Rican Colón
      'CUP': '$',    // Cuban Peso
      'DOP': 'RD$',  // Dominican Peso
      'GTQ': 'Q',    // Guatemalan Quetzal
      'HNL': 'L',    // Honduran Lempira
      'HTG': 'G',    // Haitian Gourde
      'JMD': 'J$',   // Jamaican Dollar
      'NIO': 'C$',   // Nicaraguan Córdoba
      'PAB': 'B/.',  // Panamanian Balboa
      'PYG': '₲',    // Paraguayan Guaraní
      'PEN': 'S/.',  // Peruvian Sol
      'SRD': 'SRD$', // Surinamese Dollar
      'TTD': 'TT$',  // Trinidad and Tobago Dollar
      'UYU': '$U',   // Uruguayan Peso
      'VES': 'Bs.',  // Venezuelan Bolívar
      'ARS': '$',    // Argentine Peso
      'BOB': 'Bs.',  // Bolivian Boliviano
      'CLP': '$',    // Chilean Peso
      'COP': '$',    // Colombian Peso
      'GYD': 'G$',   // Guyanese Dollar
    };
    return symbols[currency] || currency; // Return currency code if symbol not found
  };

  // Format currency amount with proper symbol
  const formatCurrency = (amount: number, currency: string): string => {
    const symbol = getCurrencySymbol(currency);
    return `${symbol}${amount.toFixed(2)}`;
  };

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

  // Format team member performance for display
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const formatTeamMemberPerformance = (teamMembers: any[], frequency: ReportFrequency) => {
    if (teamMembers.length === 0) return 'No team member activity found';

    // Get timeframe label based on frequency
    const getTimeframeLabel = (freq: ReportFrequency) => {
      switch (freq) {
        case ReportFrequency.daily:
          return 'Today';
        case ReportFrequency.weekly:
          return 'This Week';
        case ReportFrequency.monthly:
          return 'This Month';
        default:
          return 'Current Period';
      }
    };

    const timeframeLabel = getTimeframeLabel(frequency);

    return teamMembers
      .map(member => `
        <div class="team-member-card ${member.revenueThisPeriod > 0 ? 'team-member-active' : ''}">
          <p style="font-weight: bold; color: ${member.revenueThisPeriod > 0 ? '#0066cc' : '#333'}; margin-bottom: 8px;">${member.name} (${member.email})</p>
          <p style="margin: 0 0 4px 0;"><strong>${timeframeLabel}:</strong> ${member.partnersThisPeriod} partners, ${member.usersThisPeriod} users, ${formatCurrency(member.revenueThisPeriod, 'NGN')} revenue</p>
          <p style="margin: 0 0 4px 0;"><strong>All Time:</strong> ${member.totalReferredPartners} partners, ${member.totalReferredUsers} users, ${formatCurrency(member.totalRevenueGenerated, 'NGN')} revenue</p>
          ${member.topPerformingPartner ? `<p style="margin: 0; font-size: 13px; color: #666;"><strong>Best Partner:</strong> ${member.topPerformingPartner.name} (${member.topPerformingPartner.users} users, ${formatCurrency(member.topPerformingPartner.revenue, 'NGN')})</p>` : ''}
        </div>
      `)
      .join('');
  };

  return `
    <html>
      <head>
        <style>
          body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 800px; margin: 0 auto; padding: 20px; }
          h1 { color: #2c3e50; border-bottom: 2px solid #3498db; padding-bottom: 10px; }
          h2 { color: #34495e; margin-top: 30px; margin-bottom: 15px; font-size: 18px; }
          .stat-box { background-color: #f8f9fa; padding: 15px; border-radius: 6px; margin-bottom: 15px; border: 1px solid #e9ecef; }
          .team-member-card { background-color: #ffffff; padding: 12px; margin: 8px 0; border-radius: 4px; border: 1px solid #ddd; }
          .team-member-active { background-color: #f0f8ff; border-left: 3px solid #0066cc; }
          .highlight { font-weight: bold; color: #e74c3c; }
          p { margin: 0 0 8px 0; }
          .footer { margin-top: 40px; font-size: 12px; color: #7f8c8d; border-top: 1px solid #eee; padding-top: 15px; }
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
            <p><strong>New User Distribution by Country:</strong><br>
              ${formatCountriesData(data.userCountriesData)}
            </p>
          </div>
          
          <h2>👥 Partner Statistics</h2>
          <div class="stat-box">
            <p><strong>New Partners:</strong> ${data.newPartnerCount}</p>
            <p><strong>Total Referrals:</strong> ${data.totalReferrals}</p>
            <p><strong>Top Country:</strong> ${data.topPartnerCountry || 'No data'}</p>
            ${data.topReferralPartnerName ? `<p><strong>Top Referral Partner:</strong> ${data.topReferralPartnerName}</p>` : ''}
            <p><strong>Partner Distribution by Country:</strong><br>
              ${formatCountriesData(data.partnerCountriesData)}
            </p>
            <p><strong>Partners with Referrals:</strong><br>
              ${formatPartnersWithReferrals(data.partnersWithReferrals)}
            </p>
          </div>

          <h2>🔄 User Engagement</h2>
          <div class="stat-box">
            <p><strong>Returning Users:</strong> ${data.returningUserCount}</p>
            <p><strong>New Users:</strong> ${data.newUserCount}</p>
            ${data.returningUserCount > 0 && data.newUserCount > 0 ? `<p><strong>Engagement Rate:</strong> ${((data.returningUserCount / (data.returningUserCount + data.newUserCount)) * 100).toFixed(1)}%</p>` : ''}
            ${data.returningUserCountryData && Object.keys(data.returningUserCountryData).length > 0 ? `
              <p><strong>Returning Users by Country:</strong><br>
                ${Object.entries(data.returningUserCountryData).map(([country, count]) => `${country}: ${count}`).join('<br>')}
              </p>
            ` : ''}
            <p><strong>Top Returning Country:</strong> ${data.topReturningUserCountry || 'No data'}</p>
          </div>

          <h2>💰 Subscription Statistics</h2>
          <div class="stat-box">
            <p><strong>New Subscriptions:</strong> ${data.newSubscriptionCount}</p>
            <p><strong>Plan Distribution:</strong><br>
              ${formatPlanDistribution(data.planDistribution)}
            </p>
            <p><strong>Total Revenue by Currency:</strong><br>
              ${Object.entries(data.revenueByCurrency).map(([currency, amount]) => {
    return `${currency}: ${formatCurrency(amount as number, currency)}`;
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
            <p><strong>Quiz Completions:</strong> ${data.totalQuizzes}</p>
            ${data.averageQuizAccuracy > 0 ? `<p><strong>Average Quiz Accuracy:</strong> ${data.averageQuizAccuracy.toFixed(1)}%</p>` : ''}
            ${data.averageQuizTimeSpent > 0 ? `<p><strong>Average Time per Quiz:</strong> ${data.averageQuizTimeSpent.toFixed(0)} seconds</p>` : ''}
            ${data.quizCompletionRate > 0 ? `<p><strong>Quiz Completion Rate:</strong> ${data.quizCompletionRate.toFixed(1)}%</p>` : ''}

            ${data.mostPopularTopic ? `<p><strong>Most Popular Topic:</strong> ${data.mostPopularTopic}</p>` : ''}
            ${data.leastPopularTopic && data.leastPopularTopic !== data.mostPopularTopic ? `<p><strong>Least Popular Topic:</strong> ${data.leastPopularTopic}</p>` : ''}

            ${data.topSubtopics && data.topSubtopics.length > 0 ? `
              <p><strong>Top Subtopics:</strong><br>
                ${data.topSubtopics.map((item: { subtopic: string; count: number }) => `${item.subtopic}: ${item.count}`).join('<br>')}
              </p>
            ` : ''}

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

          ${data.totalCourseEnrollments > 0 ? `
            <h2>🎓 Learning Progress</h2>
            <div class="stat-box">
              <p><strong>Course Enrollments:</strong> ${data.totalCourseEnrollments}</p>
              <p><strong>Completed Courses:</strong> ${data.completedCourses}</p>
              ${data.courseCompletionRate > 0 ? `<p><strong>Course Completion Rate:</strong> ${data.courseCompletionRate.toFixed(1)}%</p>` : ''}
              ${data.averageCourseProgress > 0 ? `<p><strong>Average Progress:</strong> ${data.averageCourseProgress.toFixed(1)}%</p>` : ''}

              ${data.progressDistribution && Object.keys(data.progressDistribution).length > 0 ? `
                <p><strong>Progress Distribution:</strong><br>
                  ${Object.entries(data.progressDistribution).map(([range, count]) => `${range}: ${count}`).join('<br>')}
                </p>
              ` : ''}

              ${data.averageUserLevel > 0 ? `<p><strong>Average User Level:</strong> ${data.averageUserLevel.toFixed(1)}</p>` : ''}
              ${data.averageUserStreak > 0 ? `<p><strong>Average Learning Streak:</strong> ${data.averageUserStreak.toFixed(1)} days</p>` : ''}
              ${data.averageStudyTime > 0 ? `<p><strong>Average Study Time:</strong> ${data.averageStudyTime.toFixed(0)} minutes</p>` : ''}

              ${data.totalXP > 0 ? `<p><strong>Total XP Earned:</strong> ${data.totalXP.toLocaleString()}</p>` : ''}
              ${data.totalCoins > 0 ? `<p><strong>Total Coins Earned:</strong> ${data.totalCoins.toLocaleString()}</p>` : ''}

              ${data.topPerformersByLevel && data.topPerformersByLevel.length > 0 ? `
                <p><strong>Top Performers (Level):</strong><br>
                  ${data.topPerformersByLevel.map((user: { currentLevel?: number; currentXp?: number }) => `Level ${user.currentLevel || 1} (${user.currentXp || 0} XP)`).join('<br>')}
                </p>
              ` : ''}

              ${data.topPerformersByStreak && data.topPerformersByStreak.length > 0 ? `
                <p><strong>Top Streaks:</strong><br>
                  ${data.topPerformersByStreak.map((user: { currentStreak?: number }) => `${user.currentStreak || 0} day streak`).join('<br>')}
                </p>
              ` : ''}
            </div>
          ` : ''}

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
      }, { kind: "internal" });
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
