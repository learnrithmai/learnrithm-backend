/**
 * Chat Controller
 *
 * Full chat lifecycle: SSE streaming with LangChain conversation memory,
 * conversation CRUD, and message storage.
 *
 * LangChain's RunnableWithMessageHistory automatically loads/saves
 * conversation history from MongoDB — the client only sends the latest
 * user message (the full messages array is accepted for backward compat
 * but only the last user message is forwarded to LangChain).
 */

import { Request, Response } from "express";
import prisma from "../config/db/prisma";
import { langchainService } from "../services/langchain/langchain-chat-service";
import openaiService, { ChatMessage } from "../services/openai/openaiService";
import costTracker from "../services/openai/costTracker";
import logger from "../utils/chalkLogger";
import { getUserId, getUserInfo } from "../utils/requestUtils";
import { recordEvent } from "@/services/activityService";
import { ActivityEventType } from "@/notifications/constants";
import { emitAiTeacherSignal } from "@/services/mastery/learningEventWiring";
import { sendNotification, NotificationType } from "@/services/notificationRouter";

/**
 * The student left while Kito was replying: the reply was still generated and
 * saved, so tell them it's there. Deep link: { type: "chat", conversationId }.
 */
export function clientGone(req: Request, res: Response): boolean {
  return Boolean(req.socket?.destroyed || res.destroyed || res.writableEnded);
}

/** Request made by the Learnrithm mobile app (iOS: "LearnrithmAi/…", Android: okhttp). */
export function fromMobileApp(req: Request): boolean {
  const ua = String(req.headers["user-agent"] || "");
  return /LearnrithmAi|okhttp|Expo/i.test(ua);
}

/**
 * Whether to send "Kito replied" for this reply. App chats: always — iOS
 * keeps a backgrounded app's connection open, so "client gone" never showed
 * and no push arrived (the app hides the push itself while it's open, like
 * ChatGPT/Claude). Web chats: only when the browser actually left, so a
 * student chatting on the website isn't buzzed on their phone.
 */
export function shouldPushChatReply(req: Request, res: Response): boolean {
  return fromMobileApp(req) || clientGone(req, res);
}

export async function notifyChatReplyInBackground(
  userId: string,
  conversationId: string,
  fullText: string,
): Promise<void> {
  if (!userId || userId === "anonymous" || !fullText.trim()) return;
  const preview = fullText.replace(/\s+/g, " ").trim().slice(0, 100);
  try {
    await sendNotification(NotificationType.CHAT_REPLY, userId, "Kito replied", preview, {
      type: "chat",
      conversationId,
      // "Reply to Kito" inline action (category registered by the app).
      categoryIdentifier: "chat_reply",
    });
  } catch (e) {
    logger.warn("ChatStream", `Chat reply push failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

// ---------------------------------------------------------------------------
// Request/Response Types
// ---------------------------------------------------------------------------

interface ChatRequest {
  messages?: ChatMessage[];
  mode?: string;
  conversationId?: string;
  /**
   * Answer language (e.g. "French"). Defaults from the stored profile
   * language via the attachUserLanguage route middleware (BUG A1); an
   * explicit client value wins.
   */
  language?: string;
  extra?: {
    sourceContext?: string;
    selectedQuote?: string | null;
  };
}

// ---------------------------------------------------------------------------
// Helper Functions
// ---------------------------------------------------------------------------

/**
 * Resolve or create a conversation for the given user
 */
async function resolveOrCreateConversation(
  userId: string,
  conversationId: string | undefined,
  messages?: ChatMessage[]
): Promise<string> {
  try {
    if (conversationId) {
      const existing = await prisma.conversation.findFirst({
        where: { id: conversationId, userId, isDeleted: false },
        select: { id: true },
      });
      if (existing) return conversationId;
    }

    // Create new conversation
    const lastUserMsg = messages?.filter((m) => m.role === "user").pop();
    const title = lastUserMsg?.content?.substring(0, 30) || "New Conversation";
    const now = new Date();
    const conv = await prisma.conversation.create({
      data: {
        userId,
        title,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        isDeleted: false,
      },
    });
    return conv.id;
  } catch (err) {
    logger.error("ChatController", `Conversation resolution error: ${err}`);
    throw err;
  }
}

/**
 * Extract the last user message from messages array
 */
function extractLastUserMessage(messages: ChatMessage[]): ChatMessage | undefined {
  return messages.filter((m) => m.role === "user").pop();
}

// ---------------------------------------------------------------------------
// POST /chat/completion — Simple non-streaming chat (for ngrok compatibility)
// ---------------------------------------------------------------------------

export const chatCompletion = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const {
    messages,
    mode,
    conversationId: inputConvId,
    language,
    extra,
  } = req.body as ChatRequest;

  if (!messages || !Array.isArray(messages) || messages.length === 0) {
    res.status(400).json({ error: "messages array is required" });
    return;
  }

  const { id: userId } = getUserInfo(req);
  const startTime = Date.now();

  // ---- Resolve or create conversation ----
  let conversationId: string;
  try {
    conversationId = await resolveOrCreateConversation(userId, inputConvId, messages);
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : "Failed to resolve conversation";
    logger.error("ChatCompletion", errorMsg);
    res.status(500).json({ success: false, error: errorMsg });
    return;
  }

  // ---- Extract latest user message ----
  const lastUserMsg = extractLastUserMessage(messages);
  if (!lastUserMsg?.content) {
    res.status(400).json({ error: "No user message found in messages array" });
    return;
  }

  try {
    let fullText = "";

    // ---- Get response via LangChain (non-streaming) ----
    for await (const chunk of langchainService.streamChat(
      {
        userId,
        conversationId,
        mode: mode || "default",
        language,
        sourceContext: extra?.sourceContext,
      },
      lastUserMsg.content,
    )) {
      fullText += chunk;
    }

    // The reply is already saved (history runnable). If the app went away
    // while Kito was thinking (backgrounded / closed), tell them by push.
    if (shouldPushChatReply(req, res)) {
      void notifyChatReplyInBackground(userId, conversationId, fullText);
    }

    // ---- Return response as JSON ----
    logger.info("ChatCompletion", "Response generated", {
      conversationId,
      contentLength: fullText.length,
    });

    res.json({
      success: true,
      content: fullText,
      conversationId,
    });

    // Cost tracking
    costTracker.track({
      userId,
      endpoint: "chat/completion",
      model: openaiService.getModel(),
      durationMs: Date.now() - startTime,
    });

    // ── Learner loop: AI-teacher interaction signal (fire-and-forget) ──
    void emitAiTeacherSignal({ userId, message: lastUserMsg.content, mode: mode || 'default' })
      .catch((e) => logger.warn('ChatCompletion', `AI teacher signal failed: ${e instanceof Error ? e.message : String(e)}`));
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    logger.error("ChatCompletion", errorMsg);

    res.status(500).json({
      success: false,
      error: errorMsg,
    });

    costTracker.track({
      userId,
      endpoint: "chat/completion",
      model: openaiService.getModel(),
      durationMs: Date.now() - startTime,
      success: false,
      errorMessage: errorMsg,
    });
  }
};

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
    language,
    extra,
  } = req.body as ChatRequest;

  if (!messages || !Array.isArray(messages) || messages.length === 0) {
    res.status(400).json({ error: "messages array is required" });
    return;
  }

  const { id: userId } = getUserInfo(req);
  const startTime = Date.now();

  // ---- Resolve or create conversation ----
  let conversationId: string;
  try {
    conversationId = await resolveOrCreateConversation(userId, inputConvId, messages);
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : "Failed to resolve conversation";
    logger.error("ChatStream", errorMsg);
    res.status(500).json({ success: false, error: errorMsg });
    return;
  }

  // ---- Extract latest user message ----
  const lastUserMsg = extractLastUserMessage(messages);
  if (!lastUserMsg?.content) {
    res.status(400).json({ error: "No user message found in messages array" });
    return;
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

  // ---- Stream via LangChain ----
  // RunnableWithMessageHistory auto-loads + saves messages from MongoDB.
  // We only pass the new user message; history is handled internally.
  try {
    let fullText = "";
    let chunkCount = 0;

    for await (const chunk of langchainService.streamChat(
      {
        userId,
        conversationId,
        mode: mode || "default",
        language,
        sourceContext: extra?.sourceContext,
      },
      lastUserMsg.content,
    )) {
      // Client gone (app backgrounded / closed): keep generating to the end
      // so the reply is saved to the conversation history (the history
      // runnable persists after the stream completes) — just stop writing.
      chunkCount++;
      fullText += chunk;

      if (!aborted) {
        res.write(`data: ${JSON.stringify({ type: "text", delta: chunk })}\n\n`);
      }
    }

    if (!aborted) {
      const doneData = {
        type: "done",
        fullContent: fullText,
        conversationId,
        ttftMs: Date.now() - startTime,
      };

      logger.info("ChatStream", "Sending done event", {
        conversationId,
        contentLength: fullText.length,
        totalChunks: chunkCount,
      });

      res.write(`data: ${JSON.stringify(doneData)}\n\n`);
      res.end();
      // App chats get the push even when the stream finished (the app may be
      // backgrounded with the connection still open; it hides it if open).
      if (fromMobileApp(req)) void notifyChatReplyInBackground(userId, conversationId, fullText);
    } else {
      logger.debug("ChatStream", "Client left mid-stream; reply saved, sending push");
      void notifyChatReplyInBackground(userId, conversationId, fullText);
    }

    // Cost tracking (fire-and-forget)
    costTracker.track({
      userId,
      endpoint: "chat/stream",
      model: openaiService.getModel(),
      durationMs: Date.now() - startTime,
    });

    // ── Learner loop: AI-teacher interaction signal (fire-and-forget) ──
    void emitAiTeacherSignal({ userId, message: lastUserMsg.content, mode: mode || 'default' })
      .catch((e) => logger.warn('ChatStream', `AI teacher signal failed: ${e instanceof Error ? e.message : String(e)}`));
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    logger.error("ChatStream", errorMsg);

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
      errorMessage: errorMsg,
    });
  }
};

// ---------------------------------------------------------------------------
// GET /conversations — list user conversations
// ---------------------------------------------------------------------------

export const listConversations = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const userId = getUserId(req);

  // Optimized query - removed slow _count operation that was causing 20+ second timeouts
  const conversations = await prisma.conversation.findMany({
    where: { userId, isDeleted: false },
    select: {
      id: true,
      title: true,
      createdAt: true,
      updatedAt: true,
    },
    orderBy: { updatedAt: "desc" },
    take: 50,
  });

  res.json(conversations);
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
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
      isDeleted: false,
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
