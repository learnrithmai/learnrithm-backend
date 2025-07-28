// Script to convert amount fields from integer cents to floating-point dollars
// Run this after the migration with: npx ts-node convert-amounts.ts

import prisma from "./src/config/db/prisma";

async function convertAmounts() {
  console.log('Starting data conversion from cents to dollars...');
  
  // Utility function to ensure we get exact 2-decimal place values
  const toDollars = (cents: number) => {
    // Convert to dollars and round to 2 decimal places
    return Math.round((Number(cents) / 100) * 100) / 100;
  };
  
  // Convert SubscriptionInvoice amounts
  console.log('Converting SubscriptionInvoice amounts...');
  const invoices = await prisma.subscriptionInvoice.findMany();
  let invoiceCount = 0;
  
  for (const invoice of invoices) {
    if (invoice.amount) {
      await prisma.subscriptionInvoice.update({
        where: { id: invoice.id },
        data: { amount: toDollars(invoice.amount) }
      });
      invoiceCount++;
    }
  }
  
  // Convert Partner totalCashEarned amounts
  console.log('Converting Partner totalCashEarned amounts...');
  const partners = await prisma.partner.findMany();
  let partnerCount = 0;
  
  for (const partner of partners) {
    await prisma.partner.update({
      where: { id: partner.id },
      data: { totalCashEarned: toDollars(partner.totalCashEarned) }
    });
    partnerCount++;
  }
  
  // Convert ReferralCode referredAmount amounts
  console.log('Converting ReferralCode referredAmount amounts...');
  const referralCodes = await prisma.referralCode.findMany();
  let codeCount = 0;
  
  for (const code of referralCodes) {
    await prisma.referralCode.update({
      where: { id: code.id },
      data: { referredAmount: toDollars(code.referredAmount) }
    });
    codeCount++;
  }
  
  console.log(`Data conversion complete!`);
  console.log(`- Converted ${invoiceCount} invoice amounts`);
  console.log(`- Converted ${partnerCount} partner earnings amounts`);
  console.log(`- Converted ${codeCount} referral code amounts`);
}

// Run the function
convertAmounts()
  .catch((error) => {
    console.error('Error during conversion:', error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
