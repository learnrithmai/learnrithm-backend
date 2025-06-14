// Custom types to match Prisma schema
export enum TokenType {
  email_validation = 'email_validation',
  password_reset = 'password_reset',
  access = 'access',
  refresh = 'refresh'
}

export interface SubscriptionInvoice {
  id: string;
  subscriptionId: string;
  userId: string;
  email: string;
  status: string;
  product: string;
  billingReason: string;
  subscriptionStartAt: string;
  subscriptionEndAt: string;
}

export interface Token {
  id: string;
  token: string;
  email: string;
  userId: string;
  tokenExpires: Date;
  tokenType: TokenType;
}
