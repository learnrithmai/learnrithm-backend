// Simple test script to verify that float amounts are working correctly
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

async function testFloatAmount() {
  try {
    console.log('Testing Float amount fields...');
    
    // Create a test invoice with a float amount
    const testAmount = 12.99;
    console.log(`Creating test invoice with amount: ${testAmount}`);
    
    const invoice = await prisma.subscriptionInvoice.create({
      data: {
        id: `test-${Date.now()}`, // Generate a unique ID
        subscriptionId: 'test-subscription',
        userId: 'test-user',
        email: 'test@example.com',
        status: 'paid',
        product: 'Test Product',
        billingReason: 'test',
        amount: testAmount,
        currency: 'USD',
        subscriptionStartAt: new Date().toISOString(),
        subscriptionEndAt: new Date().toISOString(),
      },
    });
    
    console.log('Created invoice with ID:', invoice.id);
    
    // Retrieve the invoice to verify the amount
    const retrievedInvoice = await prisma.subscriptionInvoice.findUnique({
      where: { id: invoice.id },
    });
    
    console.log('Retrieved invoice amount:', retrievedInvoice.amount);
    console.log('Amount type:', typeof retrievedInvoice.amount);
    
    // Clean up the test data
    await prisma.subscriptionInvoice.delete({
      where: { id: invoice.id },
    });
    
    console.log('Test complete - cleaned up test data');
    
  } catch (error) {
    console.error('Test failed:', error);
  } finally {
    await prisma.$disconnect();
  }
}

testFloatAmount();
