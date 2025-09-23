// Test script for sending analytics reports
require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const { format } = require('date-fns');

// Function to send an email
async function sendEmail({ to, subject, html }) {
  console.log(`Sending email to: ${to}`);
  console.log(`Subject: ${subject}`);
  
  // Check which email provider configuration exists in .env
  if (process.env.ZEPTOMAIL_KEY) {
    console.log('Using ZeptoMail for email delivery');
    await sendZeptoMail(to, subject, html);
  } else if (process.env.GMAIL_APP_PASSWORD) {
    console.log('Using Gmail for email delivery');
    await sendGmail(to, subject, html);
  } else {
    console.log('No email configuration found. Please set up ZeptoMail or Gmail credentials.');
    console.log('Would have sent:');
    console.log(html);
  }
}

// Function to send email via ZeptoMail
async function sendZeptoMail(to, subject, html) {
  try {
    const url = 'https://emailapi.netcorecloud.net/v5/mail/send';
    const headers = {
      'Content-Type': 'application/json',
      'Authorization': `${process.env.ZEPTOMAIL_KEY}`
    };

    const data = {
      from: {
        address: process.env.EMAIL_FROM || 'notifications@learnrithm.com',
        name: process.env.EMAIL_NAME || 'Learnrithm AI'
      },
      to: [{ email_address: { address: to } }],
      subject,
      htmlbody: html
    };

    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(data)
    });

    const result = await response.json();
    console.log('ZeptoMail response:', result);
    
    if (!response.ok) {
      throw new Error(`ZeptoMail API error: ${JSON.stringify(result)}`);
    }
    
    console.log('Email sent successfully via ZeptoMail');
    return result;
  } catch (error) {
    console.error('Error sending email via ZeptoMail:', error);
    throw error;
  }
}

// Function to send email via Gmail
async function sendGmail(to, subject, html) {
  try {
    const nodemailer = require('nodemailer');
    
    const transporter = nodemailer.createTransport({
      service: 'gmail',
      auth: {
        user: process.env.GMAIL_EMAIL,
        pass: process.env.GMAIL_APP_PASSWORD
      }
    });
    
    const mailOptions = {
      from: `"${process.env.EMAIL_NAME || 'Learnrithm AI'}" <${process.env.GMAIL_EMAIL}>`,
      to,
      subject,
      html
    };
    
    const info = await transporter.sendMail(mailOptions);
    console.log('Email sent successfully via Gmail:', info.response);
    return info;
  } catch (error) {
    console.error('Error sending email via Gmail:', error);
    throw error;
  }
}

async function main() {
  const to = process.argv[2] || 'peter@learnrithm.com';
  console.log(`Testing analytics report email to: ${to}`);
  
  // Generate a simple test report
  const now = new Date();
  const startDate = new Date(now);
  startDate.setDate(startDate.getDate() - 1);
  
  // Prepare test data for the email
  const testData = {
    newUserCount: 15,
    userCountriesData: {
      'United States': 5,
      'India': 4,
      'United Kingdom': 3,
      'Canada': 2,
      'Australia': 1
    },
    topUserCountry: 'United States',
    newPartnerCount: 3,
    partnerCountriesData: {
      'United States': 1,
      'India': 1,
      'Canada': 1
    },
    topPartnerCountry: 'United States',
    partnersWithReferrals: [
      { name: 'John Doe', email: 'john@example.com', referralCount: 3 },
      { name: 'Jane Smith', email: 'jane@example.com', referralCount: 2 },
      { name: 'Bob Johnson', email: 'bob@example.com', referralCount: 1 }
    ],
    newSubscriptionCount: 8,
    planDistribution: {
      'charged_monthly': 5,
      'charged_yearly': 3
    },
    totalRevenue: 279.97,
    newCoursesCount: 12,
    newQuestionsCount: 45,
    returningUserCount: 78
  };
  
  // Generate email HTML
  const emailHtml = generateTestEmailContent('daily', { startDate, endDate: now }, testData);
  
  // Send test email
  await sendEmail({
    to,
    subject: `Learnrithm AI Daily Summary - ${format(startDate, 'MMM dd, yyyy')}`,
    html: emailHtml
  });
  
  console.log('Test email process completed');
}

function generateTestEmailContent(frequency, dateRange, data) {
  const { startDate, endDate } = dateRange;
  const title = `Learnrithm AI ${frequency.charAt(0).toUpperCase() + frequency.slice(1)} Summary`;
  
  // Format countries data for display
  const formatCountriesData = (countriesData) => {
    return Object.entries(countriesData)
      .sort(([, countA], [, countB]) => countB - countA)
      .map(([country, count]) => `${country}: ${count}`)
      .join('<br>');
  };

  // Format partners with referrals for display
  const formatPartnersWithReferrals = (partners) => {
    if (partners.length === 0) return 'None';
    
    return partners
      .map(p => `${p.name || 'Unnamed'} (${p.email}) - ${p.referralCount} referrals`)
      .join('<br>');
  };

  // Format plan distribution for display
  const formatPlanDistribution = (planDist) => {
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
            <p><strong>Total Revenue:</strong> $${data.totalRevenue.toFixed(2)}</p>
          </div>
          
          <h2>📊 Platform Engagement</h2>
          <div class="stat-box">
            <p><strong>New Courses Created:</strong> ${data.newCoursesCount}</p>
            <p><strong>New Quiz Questions Created:</strong> ${data.newQuestionsCount}</p>
            <p><strong>Returning Users:</strong> ${data.returningUserCount}</p>
          </div>
          
          <div class="footer">
            <p>This is an automated test report from Learnrithm AI Analytics System.</p>
            <p>Generated on ${format(new Date(), 'MMM dd, yyyy HH:mm:ss')}</p>
          </div>
        </div>
      </body>
    </html>
  `;
}

// Run the main function
main().catch(console.error);
