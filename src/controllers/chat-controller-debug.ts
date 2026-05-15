// ---------------------------------------------------------------------------
// GET /conversations — list user conversations
// ---------------------------------------------------------------------------
export const listConversations = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const userId = getUserId(req);

  console.log('=== LIST CONVERSATIONS REQUEST ===');
  console.log('User ID:', userId);
  console.log('Request headers:', JSON.stringify({
    authorization: req.headers.authorization,
    'user-agent': req.headers['user-agent'],
  }));

  try {
    console.log('Querying MongoDB for conversations...');
    const conversations = await prisma.conversation.findMany({
      where: { userId, isDeleted: false },
      select: {
        id: true,
        title: true,
        createdAt: true,
        updatedAt: true,
        _count: { select: { messages: true } },
      },
      orderBy: { updatedAt: "desc" },
      take: 50,
    });

    console.log('Raw MongoDB result:', conversations);
    console.log('Number of conversations found:', conversations.length);
    console.log('Conversation details:');
    conversations.forEach((conv, index) => {
      console.log(`  [${index}] ID: ${conv.id}`);
      console.log(`      Title: ${conv.title}`);
      console.log(`      Created: ${conv.createdAt}`);
      console.log(`      Updated: ${conv.updatedAt}`);
      console.log(`      IsDeleted: ${conv.isDeleted}`);
      console.log(`      Message Count: ${conv._count.messages}`);
    });

    res.json(
      conversations.map((c) => ({
        id: c.id,
        title: c.title,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
        messageCount: c._count.messages,
      })),
    );
  } catch (error) {
    console.error('❌ ERROR in listConversations:', error);
    console.error('Error details:', {
      message: error.message,
      stack: error.stack,
    });

    res.status(500).json({
      success: false,
      error: 'Failed to load conversations',
      details: process.env.NODE_ENV === 'development' ? {
        message: error.message,
        stack: error.stack,
      } : { message: 'Failed to load conversations' }
    });
  }
};