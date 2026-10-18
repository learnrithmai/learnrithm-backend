/**
 * Chat Routes — /api/v2/chat
 *
 * SSE streaming chat + conversation CRUD.
 * Protected by frontendSessionAuth + aiRateLimiter (applied at mount level).
 */

import { Router } from "express";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import { attachUserLanguage } from "@/middleware/attachUserLanguage";
import {
  chatCompletion,
  streamChat,
  listConversations,
  createConversation,
  getConversation,
  updateConversation,
  deleteConversation,
  getMessages,
  generateTitle,
} from "@/controllers/chat-controller";

const router = Router({ mergeParams: true });

// ---- Chat Streaming ----
// attachUserLanguage: the AI answer follows the stored profile language
// (Settings preference) when the client doesn't send one — BUG A1.
router.post("/stream", attachUserLanguage(), asyncWrapper(streamChat));
router.post("/completion", attachUserLanguage(), asyncWrapper(chatCompletion));

// ---- Conversation CRUD ----
router.get("/conversations", asyncWrapper(listConversations));
router.post("/conversations", asyncWrapper(createConversation));
router.get("/conversations/:id", asyncWrapper(getConversation));
router.patch("/conversations/:id", asyncWrapper(updateConversation));
router.delete("/conversations/:id", asyncWrapper(deleteConversation));
router.get("/conversations/:id/messages", asyncWrapper(getMessages));
router.post("/conversations/:id/title", asyncWrapper(generateTitle));

export default router;
