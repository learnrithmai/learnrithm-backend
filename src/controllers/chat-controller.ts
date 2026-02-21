/**
 * Chat Controller
 *
 * Full chat lifecycle: SSE streaming with LangChain conversation memory,
 * conversation CRUD, and message storage.
 *
 * LangChain's RunnableWithMessageHistory automatically loads/saves
 * conversation history from MongoDB -- the client only sends the latest
 * user message (the full messages array is accepted for backward compat
 * but only the last user message is forwarded to LangChain).
 */

import { Request, Response } from "express";
import prisma from "../config/db/prisma";
import { langchainService } from "../services/langchain/langchain-chat-service";
import openaiService, { ChatMessage } from "../services/openai/openaiService";
import costTracker from "../services/openai/costTracker";
import logger from "../utils/chalkLogger";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getUserId(req: Request): string {
  const user = req.user as { id?: string } | undefined;
  return user?.id || "anonymous";
}

function getUserInfo(req: Request): { id: string; email?: string; name?: string } {
  const user = req.user as { id?: string; email?: string; name?: string } | undefined;
  return {
    id: user?.id || "anonymous",
    email: user?.email,
    name: user?.name,
  };
}

// ---------------------------------------------------------------------------
// POST /chat/stream — SSE streaming chat with conversation context
// ---------------------------------------------------------------------------

export const streamChat = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const {
    messages,
    mode,
    conversationId: inputConvId,
    extra,
  } = req.body as {
    messages?: ChatMessage[];
    mode?: string;
    conversationId?: string;
    extra?: {
      sourceContext?: string;
      selectedQuote?: string | null;
    };
  };

  if (!messages || !Array.isArray(messages) || messages.length === 0) {
    res.status(400).json({ error: "messages array is required" });
    return;
  }

  const { id: userId } = getUserInfo(req);
  const startTime = Date.now();

  // ---- Resolve or create conversation ----
  let conversationId = inputConvId;
  try {
    if (conversationId) {
      // Verify ownership
      const existing = await prisma.conversation.findFirst({
        where: { id: conversationId, userId, isDeleted: false },
        select: { id: true },
      });
      if (!existing) conversationId = undefined;
    }

    if (!conversationId) {
      // Auto-create conversation
      const lastUserMsg = messages.filter((m) => m.role === "user").pop();
      const title = lastUserMsg?.content?.substring(0, 30) || "New Conversation";

      const conv = await prisma.conversation.create({
        data: { userId, title },
      });
      conversationId = conv.id;
    }
  } catch (err) {
    logger.error("ChatStream", `Conversation error: ${err}`);
    // Continue without conversation persistence
  }

  // ---- Save user message (fire-and-forget) ----
  const lastUserMsg = messages.filter((m) => m.role === "user").pop();
  if (conversationId && lastUserMsg) {
    prisma.message
      .create({
        data: {
          conversationId,
          role: "user",
          content: lastUserMsg.content,
        },
      })
      .catch((e: Error) => logger.error("ChatStream", `Save user msg: ${e.message}`));
  }

  // ---- Build final messages ----
  let finalMessages = mode
    ? openaiService.addSystemPrompt(messages, mode)
    : messages;

  // Inject source context if provided
  if (extra?.sourceContext) {
    finalMessages = [
      finalMessages[0], // system prompt
      { role: "system" as const, content: `Reference material:\n${extra.sourceContext}` },
      ...finalMessages.slice(1),
    ];
  }

  // ---- Set SSE headers ----
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    "X-Conversation-Id": conversationId || "",
  });

  let aborted = false;
  req.on("close", () => {
    aborted = true;
  });

  // ---- Stream ----
  await openaiService.streamChatCompletion(finalMessages, {
    onToken: (token) => {
      if (!aborted) {
        res.write(`data: ${JSON.stringify({ type: "text", delta: token })}\n\n`);
      }
    },
    onDone: async (fullText) => {
      // Save assistant message
      if (conversationId) {
        try {
          await prisma.message.create({
            data: {
              conversationId,
              role: "assistant",
              content: fullText,
            },
          });
        } catch (e) {
          logger.error("ChatStream", `Save assistant msg: ${e}`);
        }
      }

      if (!aborted) {
        res.write(
          `data: ${JSON.stringify({
            type: "done",
            fullContent: fullText,
            conversationId,
            ttftMs: Date.now() - startTime,
          })}\n\n`,
        );
        res.end();
      }

      // Cost tracking (fire-and-forget)
      costTracker.track({
        userId,
        endpoint: "chat/stream",
        model: openaiService.getModel(),
        durationMs: Date.now() - startTime,
      });
    },
    onError: (error) => {
      logger.error("ChatStream", error.message);
      if (!aborted) {
        res.write(
          `data: ${JSON.stringify({ type: "error", message: "Stream error occurred" })}\n\n`,
        );
        res.end();
      }

      costTracker.track({
        userId,
        endpoint: "chat/stream",
        model: openaiService.getModel(),
        durationMs: Date.now() - startTime,
        success: false,
        errorMessage: error.message,
      });
    },
  });
};

// ---------------------------------------------------------------------------
// GET /conversations — list user conversations
// ---------------------------------------------------------------------------

export const listConversations = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const userId = getUserId(req);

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

  res.json(
    conversations.map((c) => ({
      id: c.id,
      title: c.title,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
      messageCount: c._count.messages,
    })),
  );
};

// ---------------------------------------------------------------------------
// POST /conversations — create conversation
// ---------------------------------------------------------------------------

export const createConversation = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const userId = getUserId(req);
  const { title } = req.body;

  const conversation = await prisma.conversation.create({
    data: {
      userId,
      title: title || "New Conversation",
    },
  });

  res.status(201).json({
    id: conversation.id,
    title: conversation.title,
    createdAt: conversation.createdAt,
  });
};

// ---------------------------------------------------------------------------
// GET /conversations/:id — get conversation with messages
// ---------------------------------------------------------------------------

export const getConversation = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const userId = getUserId(req);
  const { id } = req.params;

  const conversation = await prisma.conversation.findFirst({
    where: { id, userId, isDeleted: false },
    include: {
      messages: {
        orderBy: { timestamp: "asc" },
      },
    },
  });

  if (!conversation) {
    res.status(404).json({ error: "Conversation not found" });
    return;
  }

  res.json(conversation);
};

// ---------------------------------------------------------------------------
// PATCH /conversations/:id — rename
// ---------------------------------------------------------------------------

export const updateConversation = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const userId = getUserId(req);
  const { id } = req.params;
  const { title } = req.body;

  if (!title || typeof title !== "string") {
    res.status(400).json({ error: "title is required" });
    return;
  }

  // Verify ownership
  const existing = await prisma.conversation.findFirst({
    where: { id, userId, isDeleted: false },
    select: { id: true },
  });

  if (!existing) {
    res.status(404).json({ error: "Conversation not found" });
    return;
  }

  const updated = await prisma.conversation.update({
    where: { id },
    data: { title },
  });

  res.json({ id: updated.id, title: updated.title });
};

// ---------------------------------------------------------------------------
// DELETE /conversations/:id — soft delete
// ---------------------------------------------------------------------------

export const deleteConversation = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const userId = getUserId(req);
  const { id } = req.params;

  const existing = await prisma.conversation.findFirst({
    where: { id, userId, isDeleted: false },
    select: { id: true },
  });

  if (!existing) {
    res.status(404).json({ error: "Conversation not found" });
    return;
  }

  const now = new Date();
  const permanentDeletionDate = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

  await prisma.conversation.update({
    where: { id },
    data: {
      isDeleted: true,
      deletedAt: now,
      permanentDeletionDate,
    },
  });

  res.json({ success: true, message: "Conversation deleted" });
};

// ---------------------------------------------------------------------------
// GET /conversations/:id/messages — get messages
// ---------------------------------------------------------------------------

export const getMessages = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const userId = getUserId(req);
  const { id } = req.params;

  // Verify ownership
  const conversation = await prisma.conversation.findFirst({
    where: { id, userId, isDeleted: false },
    select: { id: true },
  });

  if (!conversation) {
    res.status(404).json({ error: "Conversation not found" });
    return;
  }

  const messages = await prisma.message.findMany({
    where: { conversationId: id },
    orderBy: { timestamp: "asc" },
  });

  res.json(messages);
};

// ---------------------------------------------------------------------------
// POST /conversations/:id/title — generate title from first message
// ---------------------------------------------------------------------------

export const generateTitle = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const userId = getUserId(req);
  const { id } = req.params;

  const conversation = await prisma.conversation.findFirst({
    where: { id, userId, isDeleted: false },
    include: {
      messages: {
        orderBy: { timestamp: "asc" },
        take: 1,
        where: { role: "user" },
      },
    },
  });

  if (!conversation) {
    res.status(404).json({ error: "Conversation not found" });
    return;
  }

  const firstMessage = conversation.messages[0]?.content || "";
  const title = await openaiService.generateConversationTitle(firstMessage);

  await prisma.conversation.update({
    where: { id },
    data: { title },
  });

  costTracker.track({
    userId,
    endpoint: "conversation-title",
    model: openaiService.getModel(),
  });

  res.json({ id, title });
};
