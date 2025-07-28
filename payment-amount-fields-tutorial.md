# Payment Amount Fields Migration Tutorial

## Overview

This tutorial guides you through migrating payment amount fields from integer cents to decimal dollars in the database. This change affects:

1. `SubscriptionInvoice.amount`: Changed from `Int` to `Float` to store direct monetary values (e.g., 12.50 instead of 1250 cents)
2. `partner.totalCashEarned`: Changed from `Int` to `Float` 
3. `referralCode.referredAmount`: Changed from `Int` to `Float`

> **Note:** We're using `Float` instead of `Decimal` because MongoDB (your database provider) doesn't support the Prisma `Decimal` type. `Float` is suitable for storing monetary values when proper rounding is handled in your application code.

## Migration Steps

### Step 1: Update the Prisma Schema

The schema has already been updated to use `Float` types for monetary values:

```prisma
// In SubscriptionInvoice model
amount               Float?  // Total payment amount as decimal (e.g., 12.50)

// In partner model
totalCashEarned     Float    @default(0)

// In referralCode model
referredAmount     Float     @default(0)
```

### Step 2: Generate Prisma Client

Since you're using MongoDB, which doesn't support Prisma Migrate, you'll need to regenerate the Prisma client after schema changes:

```bash
npx prisma generate
```

This will update your Prisma client with the new field types.



### Step 3: Update Your Code

The following changes have already been made to your code:

1. Updated the Prisma schema to use `Float` types (which are suitable for MongoDB)
2. Modified the payment controller to convert amounts from cents to dollars
3. Updated the referral logic to handle decimal calculations
4. Updated email notifications to display decimal amounts

### Step 4: Test the Changes

We've created a script to verify that Float amount fields work correctly with MongoDB:

```bash
node test-float-amount.js
```

The test script:
1. Creates a test invoice with a decimal amount (12.99)
2. Retrieves the invoice to verify the amount is stored correctly
3. Confirms the amount is stored as a JavaScript number with correct precision

Additionally, test these scenarios:

1. **Payment Webhook Processing**: Ensure the controller correctly converts integer cents to decimal dollars
2. **Referral Calculation**: Verify that referral amounts are correctly calculated and stored
3. **Email Notifications**: Confirm that emails display proper decimal amounts with currency symbols

### Step 5: Deploy to Production

When ready to deploy to production:

1. Update your schema file in the production environment
2. Run the Prisma generate command:

```bash
npx prisma generate
```

3. Deploy the data conversion script to transform your existing data

## Considerations

- **Existing Data**: This migration will convert integer values to floating point. Existing integer amounts in cents will need a separate migration script to divide by 100 if you want to preserve their actual monetary value.
- **Calculation Logic**: Any code that previously assumed integer cents must be updated to handle floating point dollars.
- **Floating Point Precision**: Be aware that `Float` can have precision issues with exact monetary values. Consider rounding to 2 decimal places when displaying values and for critical calculations.
- **MongoDB Storage**: MongoDB stores floating point numbers in IEEE 754 64-bit format, which is precise for most financial calculations but may require careful handling for edge cases.

## Data Conversion Script (Optional)

If you need to convert existing data, you can use this script after the migration:

```typescript
async function convertAmounts() {
  // Utility function to ensure we get exact 2-decimal place values
  const toDollars = (cents) => {
    // Convert to dollars and round to 2 decimal places
    return Math.round((Number(cents) / 100) * 100) / 100;
  };

  const invoices = await prisma.subscriptionInvoice.findMany();
  for (const invoice of invoices) {
    if (invoice.amount) {
      await prisma.subscriptionInvoice.update({
        where: { id: invoice.id },
        data: { amount: toDollars(invoice.amount) }
      });
    }
  }
  
  const partners = await prisma.partner.findMany();
  for (const partner of partners) {
    await prisma.partner.update({
      where: { id: partner.id },
      data: { totalCashEarned: toDollars(partner.totalCashEarned) }
    });
  }
  
  const referralCodes = await prisma.referralCode.findMany();
  for (const code of referralCodes) {
    await prisma.referralCode.update({
      where: { id: code.id },
      data: { referredAmount: toDollars(code.referredAmount) }
    });
  }
  
  console.log('Data conversion complete!');
}

// Run the function
convertAmounts().catch(console.error);
```

You can save this as `scripts/convert-amounts.ts` and run it with:

```bash
npx ts-node scripts/convert-amounts.ts
```

## Working with Floating Point Money Values

Since MongoDB doesn't support Prisma's Decimal type, we're using Float for monetary values. Here are some best practices for handling money with floating-point numbers:

1. **Always Round for Display**: When showing monetary values to users, always round to 2 decimal places:
   ```typescript
   const formattedAmount = `$${amount.toFixed(2)}`;
   ```

2. **Use Helper Functions**: Consider creating helper functions for monetary calculations:
   ```typescript
   // Add two monetary values
   function addMoney(a: number, b: number): number {
     return Math.round((a + b) * 100) / 100;
   }
   
   // Multiply a monetary value (e.g., for tax or discount)
   function multiplyMoney(amount: number, factor: number): number {
     return Math.round((amount * factor) * 100) / 100;
   }
   ```

3. **Store in Integers for Critical Applications**: If you're building financial applications requiring absolute precision, you might consider keeping amounts as integers (cents) in your application logic, only converting to decimals for display.

4. **Testing**: Write tests that verify your monetary calculations produce expected results, especially for edge cases.
