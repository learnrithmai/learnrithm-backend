/**
 * Quiz Generation Controller
 *
 * Handles quiz generation requests:
 * - Topic quizzes: Generate quiz for a single topic
 * - Comprehensive quizzes: Generate quiz covering multiple topics
 */

import { Request, Response } from "express";
import prisma from "@/config/db/prisma";
import {
  generateTopicQuiz,
  generateComprehensiveQuiz,
  validateQuizRequest
} from "@/services/quiz/quizGenerationService";
import logger from "@/utils/chalkLogger";

export interface GenerateQuizRequest {
  quizType: 'topic' | 'comprehensive';
  topicId?: string;
  topicsCovered?: string[];
  theoryContent?: string; // Optional theory content provided directly from frontend
}

/**
 * Generate quiz based on quiz type
 * POST /api/v2/quiz/generate
 */
export const generateQuiz = async (req: Request, res: Response) => {
  try {
    const { quizType, topicId, topicsCovered, theoryContent } = req.body as GenerateQuizRequest;

    // Validate quiz type
    if (!quizType) {
      return res.status(400).json({
        success: false,
        message: 'quizType is required'
      });
    }

    if (quizType !== 'topic' && quizType !== 'comprehensive') {
      return res.status(400).json({
        success: false,
        message: 'quizType must be either "topic" or "comprehensive"'
      });
    }

    // Validate request based on quiz type
    const validationResult = validateQuizRequest({
      quizType,
      topicId: topicId || null,
      topicsCovered: topicsCovered || []
    });

    if (!validationResult.valid) {
      return res.status(400).json({
        success: false,
        message: validationResult.error
      });
    }

    let quizResult;

    if (quizType === 'topic') {
      let topicData;

      // Use theoryContent if provided (from frontend local storage)
      if (theoryContent && theoryContent.length > 0) {
        // Create a minimal topic object with the provided theory content
        topicData = {
          id: topicId!,
          title: 'Lesson Quiz', // Will be overridden by frontend
          content: theoryContent, // Use the theory content directly
          topicOrder: 0
        };
        logger.info(`[QuizGen] Using provided theory content (${theoryContent.length} chars) for topic ${topicId}`);
      } else {
        // Fallback: fetch from Topic table (correct table)
        const topic = await prisma.topic.findUnique({
          where: { id: topicId! },
          select: {
            id: true,
            title: true,
            theory: true,
            order: true
          }
        });

        if (!topic) {
          return res.status(404).json({
            success: false,
            message: 'Topic not found'
          });
        }

        // Map theory to content for consistency with generateTopicQuiz
        topicData = {
          id: topic.id,
          title: topic.title,
          content: topic.theory,
          topicOrder: Number(topic.order)
        };
      }

      quizResult = await generateTopicQuiz(topicData);

    } else if (quizType === 'comprehensive') {
      // Comprehensive quiz: fetch multiple topics from Topic table (correct table)
      const topics = await prisma.topic.findMany({
        where: {
          id: { in: topicsCovered! }
        },
        select: {
          id: true,
          title: true,
          theory: true,
          order: true
        },
        orderBy: {
          order: 'asc'
        }
      });

      if (topics.length === 0) {
        return res.status(404).json({
          success: false,
          message: 'No topics found for the provided topic IDs'
        });
      }

      // Map theory to content for consistency
      const topicsMapped = topics.map(topic => ({
        id: topic.id,
        title: topic.title,
        content: topic.theory,
        topicOrder: Number(topic.order)
      }));

      quizResult = await generateComprehensiveQuiz(topicsMapped);
    }

    return res.status(200).json({
      success: true,
      data: quizResult
    });

  } catch (error) {
    logger.error('Quiz generation error:', error as string);
    res.status(500).json({
      success: false,
      errorMsg: 'Quiz generation failed',
      details: error instanceof Error ? error.message : error
    });
  }
};
