# Invoice Registration Implementation

## Overview

Enhanced the Polar webhook controller to automatically create and manage `SubscriptionInvoice` records in the database for all payment-related events.

## Database Schema

Uses the existing `SubscriptionInvoice` model with the following fields:

- `id`: Unique invoice identifier (uses Polar event ID)
- `subscriptionId`: Reference to the subscription
- `userId`: User who made the payment
- `email`: Customer email
- `status`: Payment status (paid, active, failed, refunded, pending)
- `product`: Product/plan name
- `billingReason`: Reason for billing (purchase, subscription_create, subscription_cycle, etc.)
- `amount`: Payment amount in decimal format
- `currency`: Currency code (USD, EUR, etc.)
- `subscriptionStartAt`: Subscription period start
- `subscriptionEndAt`: Subscription period end

## Enhanced Webhook Handlers

### 1. `handleOrderCreated`

**Event**: `order.created`

- ✅ Creates invoice record for one-time purchases
- ✅ Sets status to 'paid'
- ✅ Sets billingReason to 'purchase'
- ✅ Sends payment confirmation email

### 2. `handleSubscriptionCreated`

**Event**: `subscription.created`

- ✅ Creates invoice record for new subscriptions
- ✅ Sets status to 'active'
- ✅ Sets billingReason to 'subscription_create'
- ✅ Sends welcome email

### 3. `handlePaymentSucceeded` (NEW)

**Events**: `payment.succeeded`, `invoice.payment_succeeded`

- ✅ Creates invoice record for recurring payments/renewals
- ✅ Sets status to 'paid'
- ✅ Sets billingReason to 'subscription_cycle'
- ✅ Sends payment success email

### 4. `handleSubscriptionActive`

**Event**: `subscription.active`

- ✅ Updates existing pending invoices to 'active' status
- ✅ Creates new invoice if none exists
- ✅ Sets billingReason to 'subscription_activate'
- ✅ Sends activation email

### 5. `handleRefund`

**Events**: `subscription.refund`, `payment.refunded`, `order.refunded`

- ✅ Updates original invoice status to 'refunded'
- ✅ Creates new refund record with negative amount
- ✅ Sets billingReason to 'refund'
- ✅ Sends refund notification email

### 6. `handlePaymentFailed`

**Event**: `payment.failed`

- ✅ Updates pending invoices to 'failed' status
- ✅ Creates failed payment record for tracking
- ✅ Sets billingReason to 'payment_failed'
- ✅ Sends payment failure email

## Invoice Status Lifecycle

```
pending → processing → paid/active
pending → processing → failed
paid/active → refunded
```

## Error Handling

- All invoice operations are wrapped in try-catch blocks
- Failures in invoice creation/updates don't stop email notifications
- Detailed logging for debugging and monitoring
- Graceful fallbacks for missing data

## Logging

Enhanced logging includes:

- ✅ Invoice creation success/failure messages
- ✅ Number of records updated for bulk operations
- ✅ Detailed error messages for debugging
- ✅ Payment amounts and customer information

## Benefits

1. **Complete Payment Tracking**: Every payment event now creates a database record
2. **Financial Audit Trail**: Full history of payments, refunds, and failures
3. **Customer Support**: Easy lookup of customer payment history
4. **Reporting**: Comprehensive data for revenue analytics
5. **Reconciliation**: Ability to match payments with Polar's records
6. **Compliance**: Proper invoice records for accounting/tax purposes

## Usage Examples

### Query all paid invoices for a user:

```typescript
const paidInvoices = await prisma.subscriptionInvoice.findMany({
  where: {
    userId: 'user_id',
    status: 'paid',
  },
});
```

### Get refund history:

```typescript
const refunds = await prisma.subscriptionInvoice.findMany({
  where: {
    status: 'refunded',
    billingReason: 'refund',
  },
});
```

### Calculate total revenue:

```typescript
const revenue = await prisma.subscriptionInvoice.aggregate({
  where: {
    status: { in: ['paid', 'active'] },
  },
  _sum: {
    amount: true,
  },
});
```

## Testing

All webhook handlers have been enhanced while maintaining backward compatibility. The system continues to function normally even if invoice operations fail, ensuring robust payment processing.
