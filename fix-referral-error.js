const fs = require('fs');
const path = require('path');

// Path to the payment controller
const controllerPath = path.join(__dirname, 'src', 'controllers', 'payment-controller.ts');

// Read the current content
let content = fs.readFileSync(controllerPath, 'utf8');

// Find the problematic referral section
const referralCode = `// Referral system logic
        const userReferral = await prisma.userReferred.findFirst({
          where: { userId: subscription.userId },
        });

        if (userReferral) {
          const referrer = await prisma.partner.findUnique({
            where: { id: userReferral.partnerId },
          });

          if (referrer) {
            const referralAmount = attributes.total * 0.6; // 60% of the subscription price

            await prisma.partner.update({
              where: { id: referrer.id },
              data: {
                totalCashEarned: referrer.totalCashEarned + referralAmount,
                totalReferredUsers: referrer.totalReferredUsers + 1,
              },
            });

            await prisma.referralCode.update({
              where: { code: userReferral.refCodeUsed },
              data: {
                referredAmount: referralAmount,
              },
            });
          }
        }`;

// Replace with robust error handling version
const fixedReferralCode = `// Referral system logic
        try {
          const userReferral = await prisma.userReferred.findFirst({
            where: { userId: subscription.userId },
          });
  
          if (userReferral) {
            try {
              const referrer = await prisma.partner.findUnique({
                where: { id: userReferral.partnerId },
              });
    
              if (referrer) {
                const referralAmount = attributes.total * 0.6; // 60% of the subscription price
    
                await prisma.partner.update({
                  where: { id: referrer.id },
                  data: {
                    totalCashEarned: referrer.totalCashEarned + referralAmount,
                    totalReferredUsers: referrer.totalReferredUsers + 1,
                  },
                });
    
                await prisma.referralCode.update({
                  where: { code: userReferral.refCodeUsed },
                  data: {
                    referredAmount: referralAmount,
                  },
                });
              }
            } catch (err) {
              console.error("Error processing partner referral:", err.message);
              // Continue execution despite partner error
            }
          }
        } catch (err) {
          console.error("Error in referral system:", err.message);
          // Continue execution despite referral error
        }`;

// Replace the problematic code with the fixed code
content = content.replace(referralCode, fixedReferralCode);

// Write the modified content back to the file
fs.writeFileSync(controllerPath, content, 'utf8');

console.log('Payment controller updated with robust referral error handling.');
