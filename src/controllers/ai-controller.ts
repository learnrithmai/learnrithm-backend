/**
 * AI Controller
 *
 * Handles all AI-related endpoints. Every handler uses the centralized
 * OpenAI service and cost tracker — no direct OpenAI SDK calls.
 */

import { Request, Response } from "express";
import { Prisma } from "@prisma/client";
import openaiService, { ChatMessage } from "../services/openai/openaiService";
import costTracker from "../services/openai/costTracker";
import logger from "../utils/chalkLogger";
import { canGenerateQuizQuestions, incrementQuizQuestionCount } from "@/utils/usageUtils";
import { dispatchSearchEvent } from "@/services/adTracking";
import { attachExplanationVideos } from "@/services/quiz/quizExplanationVideos";
import prisma from "@/config/db/prisma";

// ---------------------------------------------------------------------------
// Helper: extract userId from req.user (set by frontendSessionAuth)
// ---------------------------------------------------------------------------

function getUserId(req: Request): string {
  const user = req.user as { id?: string } | undefined;
  return user?.id || "anonymous";
}

// ---------------------------------------------------------------------------
// POST /ai/chat — non-streaming chat completion
// ---------------------------------------------------------------------------

export const chatCompletion = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const { messages, mode, context } = req.body as {
    messages?: ChatMessage[];
    mode?: string;
    context?: string;
  };

  if (!messages || !Array.isArray(messages) || messages.length === 0) {
    res.status(400).json({ error: "messages array is required" });
    return;
  }

  const userId = getUserId(req);
  const startTime = Date.now();

  const finalMessages = mode
    ? openaiService.addSystemPrompt(messages, mode)
    : messages;

  if (context) {
    finalMessages.splice(1, 0, {
      role: "system",
      content: `Context: ${context}`,
    });
  }

  const result = await openaiService.chatCompletion(finalMessages, { feature: "ai_chat" });

  await costTracker.track({
    userId,
    endpoint: "chat/completion",
    model: result.model,
    usage: result.usage,
    durationMs: Date.now() - startTime,
  });

  res.json({
    content: result.content,
    model: result.model,
    usage: result.usage,
  });
};

// ---------------------------------------------------------------------------
// POST /ai/chat/stream — SSE streaming chat
// ---------------------------------------------------------------------------

export const chatStream = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const { messages, mode, context } = req.body as {
    messages?: ChatMessage[];
    mode?: string;
    context?: string;
  };

  if (!messages || !Array.isArray(messages) || messages.length === 0) {
    res.status(400).json({ error: "messages array is required" });
    return;
  }

  const userId = getUserId(req);
  const startTime = Date.now();

  const finalMessages = mode
    ? openaiService.addSystemPrompt(messages, mode)
    : messages;

  if (context) {
    finalMessages.splice(1, 0, {
      role: "system",
      content: `Context: ${context}`,
    });
  }

  // Set SSE headers
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no", // Disable nginx buffering
  });

  // Handle client disconnect
  let aborted = false;
  req.on("close", () => {
    aborted = true;
  });

  await openaiService.streamChatCompletion(finalMessages, {
    onToken: (token) => {
      if (!aborted) {
        res.write(`data: ${JSON.stringify({ token })}\n\n`);
      }
    },
    onDone: async (fullText) => {
      if (!aborted) {
        res.write(`data: ${JSON.stringify({ done: true, fullText })}\n\n`);
        res.end();
      }

      // Track cost (fire-and-forget)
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
          `data: ${JSON.stringify({ error: "Stream error occurred" })}\n\n`,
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
  }, { feature: "ai_chat_stream" });
};

// ---------------------------------------------------------------------------
// POST /ai/chain-of-thought
// ---------------------------------------------------------------------------

export const chainOfThought = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const { messages } = req.body as { messages?: ChatMessage[] };

  if (!messages || !Array.isArray(messages)) {
    res.status(400).json({ error: "messages array is required" });
    return;
  }

  const userId = getUserId(req);
  const startTime = Date.now();

  const result = await openaiService.generateChainOfThought(messages);

  costTracker.track({
    userId,
    endpoint: "chain-of-thought",
    model: openaiService.getModel(),
    durationMs: Date.now() - startTime,
  });

  res.json(result || { steps: [] });
};

// ---------------------------------------------------------------------------
// POST /ai/generate-topics
// ---------------------------------------------------------------------------

export const generateTopics = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const { courseName, description, educationLevel, language, numberOfTopics } =
    req.body;

  if (!courseName || typeof courseName !== "string") {
    res.status(400).json({ error: "courseName is required" });
    return;
  }

  const userId = getUserId(req);
  const startTime = Date.now();

  // TikTok Search — topic submission is the product's search-equivalent action.
  // Fire-and-forget; never blocks AI generation.
  dispatchSearchEvent({
    userId,
    searchString: courseName,
    userIp: req.metadata?.ip,
    userAgent: req.metadata?.userAgent,
  }).catch(() => { /* non-blocking by contract */ });

  const result = await openaiService.generateCourseTopics({ feature: "course_topics",
    courseName,
    description,
    educationLevel,
    language,
    numberOfTopics,
  });

  await costTracker.track({
    userId,
    endpoint: "generate-topics",
    model: result.model,
    usage: result.usage,
    durationMs: Date.now() - startTime,
  });

  // Parse the JSON content and return
  try {
    const parsed = JSON.parse(result.content);
    res.json(parsed);
  } catch {
    res.json({ raw: result.content });
  }
};

// ---------------------------------------------------------------------------
// POST /ai/generate-content
// ---------------------------------------------------------------------------

export const generateContent = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const { mainTopic, subtopicTitle, contentType, educationLevel, language } =
    req.body;

  if (!mainTopic || !subtopicTitle) {
    res
      .status(400)
      .json({ error: "mainTopic and subtopicTitle are required" });
    return;
  }

  const userId = getUserId(req);
  const startTime = Date.now();

  const result = await openaiService.generateSubtopicContent({ feature: "lesson_generation",
    mainTopic,
    subtopicTitle,
    contentType: contentType || "Text",
    educationLevel,
    language,
  });

  await costTracker.track({
    userId,
    endpoint: "generate-content",
    model: result.model,
    usage: result.usage,
    durationMs: Date.now() - startTime,
  });

  res.json({ content: result.content, model: result.model });
};

// ---------------------------------------------------------------------------
// POST /ai/generate-quiz
// ---------------------------------------------------------------------------

export const generateQuiz = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const {
    topic,
    difficulty,
    numberOfQuestions,
    // The quiz client sends "questionCount"; both names are accepted.
    questionCount,
    educationLevel,
    language,
    subtopics,
    // Optional extracted document text (from /quiz/upload-document). When
    // present, questions are grounded in the document instead of just the
    // topic string (which is the uploaded file's name for document quizzes).
    documentContent,
  } = req.body;

  if (!topic || typeof topic !== "string") {
    res.status(400).json({ error: "topic is required" });
    return;
  }

  const userId = getUserId(req);
  const numQuestions = numberOfQuestions || questionCount || 10;

  // Check if user can generate quiz questions (server-side enforcement)
  const quizCheck = await canGenerateQuizQuestions(userId, numQuestions);
  if (!quizCheck.canGenerate) {
    res.status(403).json({
      error: quizCheck.reason,
      requiresUpgrade: true,
      remainingQuota: quizCheck.remainingQuota,
      allowedQuestionCount: quizCheck.allowedQuestionCount,
    });
    return;
  }

  const startTime = Date.now();

  // BUG-018 hardening: when every quiz batch AND the sequential fallback fail
  // (upstream 5xx, timeouts), this used to throw raw — the generic error
  // handler returned an opaque 500 and the app showed an unspecified failure.
  // Return a typed, retryable 502 instead so the client can surface "AI is
  // busy, try again" and actually retry.
  let result;
  try {
    result = await openaiService.generateQuiz({ feature: "quiz_generation",
      topic,
      difficulty,
      numberOfQuestions: numQuestions,
      educationLevel,
      language,
      subtopics,
      documentContent:
        typeof documentContent === "string" && documentContent.trim()
          ? documentContent
          : undefined,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    logger.error("Quiz generation failed after all retries:", detail);
    res.status(502).json({
      error: "AI service temporarily unavailable",
      retryable: true,
      message: "The AI service is busy right now. Please try again in a few seconds.",
      detail,
    });
    return;
  }

  // Increment quiz question count (atomic operation)
  try {
    await incrementQuizQuestionCount(userId, numQuestions);
  } catch (error) {
    logger.error("Failed to increment quiz question count:", error);
    // Don't fail the response if increment fails, but log it
  }

  await costTracker.track({
    userId,
    endpoint: "generate-quiz",
    model: result.model,
    usage: result.usage,
    durationMs: Date.now() - startTime,
  });

  try {
    const parsed = JSON.parse(result.content);
    // Attach a YouTube explanation video per question (best-effort, cached,
    // pool-limited — the client plays it when the learner fails the
    // question). Degrades to no videos on API-key/quota issues. Handles both
    // response shapes: bare array and { questions: [...] }.
    const generated =
      Array.isArray(parsed) ? parsed : Array.isArray(parsed?.questions) ? parsed.questions : null;
    if (generated) {
      await attachExplanationVideos(generated, { topic, educationLevel });

      // Persist the generation (questions incl. explanationVideo ids) as a
      // server-side audit record so "did a video come out for this quiz?" is
      // verifiable directly in the GeneratedQuiz collection. Best-effort —
      // never blocks the response.
      try {
        const user = await prisma.user.findUnique({
          where: { id: userId },
          select: { email: true },
        });
        await prisma.generatedQuiz.create({
          data: {
            userId,
            userEmail: user?.email ?? null,
            topic: topic || "Untitled",
            difficulty: difficulty ?? null,
            educationLevel: educationLevel ?? null,
            questionCount: generated.length,
            videosAttached: generated.reduce(
              (n: number, q: Record<string, unknown>) => n + (q?.explanationVideo ? 1 : 0),
              0
            ),
            questions: generated as unknown as Prisma.InputJsonValue,
            createdAt: new Date(),
          },
        });
      } catch (persistErr) {
        logger.warn("GeneratedQuiz persistence failed:", persistErr);
      }
    }
    res.json(parsed);
  } catch (error) {
    logger.error("Quiz Generation JSON Parse Error:", {
      contentLength: result.content.length,
      contentPreview: result.content.substring(0, 200),
      parseError: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({
      error: "Failed to parse quiz data from AI response",
      details: "The AI returned invalid JSON. Please try again.",
    });
  }
};

// ---------------------------------------------------------------------------
// POST /ai/analyze-quiz-results
// ---------------------------------------------------------------------------

export const analyzeQuizResults = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const { topic, score, totalQuestions, answeredQuestions } = req.body;

  if (!topic || score === undefined || !answeredQuestions) {
    res
      .status(400)
      .json({ error: "topic, score, and answeredQuestions are required" });
    return;
  }

  const userId = getUserId(req);
  const startTime = Date.now();

  const result = await openaiService.analyzeQuizResults({ feature: "quiz_analysis",
    topic,
    score,
    totalQuestions,
    answeredQuestions,
  });

  await costTracker.track({
    userId,
    endpoint: "analyze-quiz-results",
    model: result.model,
    usage: result.usage,
    durationMs: Date.now() - startTime,
  });

  try {
    const parsed = JSON.parse(result.content);
    res.json(parsed);
  } catch {
    res.json({ raw: result.content });
  }
};

// ---------------------------------------------------------------------------
// POST /ai/analyze-failed-questions
// ---------------------------------------------------------------------------

export const analyzeFailedQuestions = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const { quizTopic, failedQuestions } = req.body;

  if (!quizTopic || !failedQuestions || !Array.isArray(failedQuestions)) {
    res
      .status(400)
      .json({ error: "quizTopic and failedQuestions array are required" });
    return;
  }

  const userId = getUserId(req);
  const startTime = Date.now();

  const result = await openaiService.analyzeFailedQuestions({ feature: "quiz_analysis",
    quizTopic,
    failedQuestions,
  });

  await costTracker.track({
    userId,
    endpoint: "analyze-failed-questions",
    model: result.model,
    usage: result.usage,
    durationMs: Date.now() - startTime,
  });

  try {
    const parsed = JSON.parse(result.content);
    res.json(parsed);
  } catch {
    res.json({ raw: result.content });
  }
};

// ---------------------------------------------------------------------------
// POST /ai/get-topic-content
// ---------------------------------------------------------------------------

export const getTopicContent = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const { subtopicTitle, mainTopicTitle, courseSubject, educationLevel } =
    req.body;

  if (!subtopicTitle || !mainTopicTitle || !courseSubject) {
    res.status(400).json({
      error: "subtopicTitle, mainTopicTitle, and courseSubject are required",
    });
    return;
  }

  const userId = getUserId(req);
  const startTime = Date.now();

  const result = await openaiService.generateTopicTheory({ feature: "topic_theory",
    subtopicTitle,
    mainTopicTitle,
    courseSubject,
    educationLevel,
  });

  await costTracker.track({
    userId,
    endpoint: "get-topic-content",
    model: result.model,
    usage: result.usage,
    durationMs: Date.now() - startTime,
  });

  res.json({ content: result.content, model: result.model });
};

// ---------------------------------------------------------------------------
// POST /ai/quiz-explain-video
// ---------------------------------------------------------------------------

export const quizExplainVideo = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const { question, correctAnswer, explanation, topic } = req.body;

  if (!question || !correctAnswer || !explanation) {
    res.status(400).json({
      error: "question, correctAnswer, and explanation are required",
    });
    return;
  }

  const userId = getUserId(req);
  const startTime = Date.now();

  const result = await openaiService.generateVideoSearchQuery({ feature: "video_search_query",
    question,
    correctAnswer,
    explanation,
    topic,
  });

  await costTracker.track({
    userId,
    endpoint: "quiz-explain-video",
    model: result.model,
    usage: result.usage,
    durationMs: Date.now() - startTime,
  });

  res.json({ searchQuery: result.content.trim() });
};

// ---------------------------------------------------------------------------
// POST /ai/conversation-title
// ---------------------------------------------------------------------------

export const generateConversationTitle = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const { firstMessage } = req.body;

  if (!firstMessage || typeof firstMessage !== "string") {
    res.status(400).json({ error: "firstMessage is required" });
    return;
  }

  const userId = getUserId(req);
  const startTime = Date.now();

  const title = await openaiService.generateConversationTitle(firstMessage);

  costTracker.track({
    userId,
    endpoint: "conversation-title",
    model: openaiService.getModel(),
    durationMs: Date.now() - startTime,
  });

  res.json({ title });
};

// ---------------------------------------------------------------------------
// POST /ai/chat-suggestions
// ---------------------------------------------------------------------------

export const getChatSuggestions = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const { conversationContext } = req.body;

  if (!conversationContext || typeof conversationContext !== "string") {
    res.status(400).json({ error: "conversationContext is required" });
    return;
  }

  const userId = getUserId(req);
  const startTime = Date.now();

  const suggestions =
    await openaiService.generateChatSuggestions(conversationContext);

  costTracker.track({
    userId,
    endpoint: "chat-suggestions",
    model: openaiService.getModel(),
    durationMs: Date.now() - startTime,
  });

  res.json({ suggestions });
};
