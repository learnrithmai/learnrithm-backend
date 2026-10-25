/* One-off deliverability test: send through the production ZeptoMail path. */
const nodemailer = require('nodemailer');
const fs = require('fs');
const path = require('path');

const env = {};
fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split('\n').forEach((l) => {
  const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*"?([^"\r\n#]*)"?\s*$/);
  if (m && m[1]) env[m[1]] = m[2];
});

if (!env.EMAIL_SMTP_PASSWORD) {
  console.error('NO SMTP PASSWORD IN .env — aborting');
  process.exit(1);
}
console.log('host:', env.EMAIL_SMTP_HOST || 'smtp.zeptomail.com', '| port:', env.EMAIL_SMTP_PORT || 587, '| user:', env.EMAIL_SMTP_USERNAME || 'emailapikey', '| pass: <set>');

const transport = nodemailer.createTransport({
  host: env.EMAIL_SMTP_HOST || 'smtp.zeptomail.com',
  port: parseInt(env.EMAIL_SMTP_PORT || '587', 10),
  secure: false,
  requireTLS: true,
  auth: { user: env.EMAIL_SMTP_USERNAME || 'emailapikey', pass: env.EMAIL_SMTP_PASSWORD },
  connectionTimeout: 30000,
});

transport
  .sendMail({
    from: '"Learnrithm AI" <noreply@learnrithm.com>',
    to: process.argv[2],
    subject: 'Learnrithm deliverability test (app path)',
    text: 'Testing the production ZeptoMail sending path. You can ignore this email.',
    html: '<p>Testing the production ZeptoMail sending path. You can ignore this email.</p>',
  })
  .then((i) => {
    console.log('SENT:', i.messageId, '|', i.response);
    process.exit(0);
  })
  .catch((e) => {
    console.error('SEND FAILED:', e.message);
    process.exit(1);
  });
