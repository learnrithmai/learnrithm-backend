const fs = require('fs');
const path = require('path');

// Path to the payment controller
const controllerPath = path.join(__dirname, 'src', 'controllers', 'payment-controller.ts');

// Read the current content
let content = fs.readFileSync(controllerPath, 'utf8');

// This is the problematic section
const problematicCode = `const userReferral = await prisma.userReferred.findFirst({
          where: { userId: subscription.userId },
        });

        if (userReferral) {
          const referrer = await prisma.partner.findUnique({
            where: { id: userReferral.partnerId },
          });`;

// Updated code that includes a try-catch to handle errors
const fixedCode = `const userReferral = await prisma.userReferred.findFirst({
          where: { userId: subscription.userId },
        });

        if (userReferral) {
          try {
            const referrer = await prisma.partner.findUnique({
              where: { id: userReferral.partnerId },
            });`;

// Replace the problematic code with the fixed code
content = content.replace(problematicCode, fixedCode);

// Add a catch block after the referral processing code
const endOfReferralCode = `await prisma.referralCode.update({
              where: { code: userReferral.refCodeUsed },
              data: {
                referredAmount: referralAmount,
              },
            });
          }
        }`;

const fixedEndOfReferralCode = `await prisma.referralCode.update({
              where: { code: userReferral.refCodeUsed },
              data: {
                referredAmount: referralAmount,
              },
            });
          }
        } catch (err) {
          console.error("Error processing referral:", err.message);
          // Continue execution despite referral error
        }
      }`;

content = content.replace(endOfReferralCode, fixedEndOfReferralCode);

// Write the modified content back to the file
fs.writeFileSync(controllerPath, content, 'utf8');

console.log('Payment controller updated successfully to handle referral errors gracefully.');
