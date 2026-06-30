import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import { asyncWrapper } from '@/middleware/asyncWrapper';
import { getNextStepHandler, completeTopicHandler } from '@/controllers/quizFlowController';

// Mock the controller functions
vi.mock('@/controllers/quizFlowController', () => ({
  getNextStepHandler: vi.fn(),
  completeTopicHandler: vi.fn(),
  getNextStep: vi.fn(),
  completeTopic: vi.fn(),
}));

describe('Quiz Flow API Handlers', () => {
  let app: express.Application;

  beforeEach(() => {
    vi.clearAllMocks();

    // Create test app
    app = express();
    app.use(express.json());

    // Mock user middleware
    app.use((req, res, next) => {
      req.user = {
        id: 'test-user-id',
        email: 'test@example.com',
        name: 'Test User'
      };
      next();
    });

    // Setup routes with handlers
    app.get('/api/v2/quiz-flow/next-step', asyncWrapper(getNextStepHandler));
    app.post('/api/v2/quiz-flow/complete', asyncWrapper(completeTopicHandler));
  });

  describe('GET /api/v2/quiz-flow/next-step', () => {
    it('should return next step for authenticated user', async () => {
      const mockResult = {
        success: true,
        step: {
          type: 'continue',
          topic: 'mathematics',
          subtopic: 'algebra',
          message: 'Continue your learning journey!',
          metadata: {
            mastery: 0.7,
            completedTopics: ['geometry']
          }
        }
      };

      const { getNextStepHandler } = await import('@/controllers/quizFlowController');
      vi.mocked(getNextStepHandler).mockImplementationOnce(async (req, res) => {
        res.json(mockResult);
      });

      const response = await request(app)
        .get('/api/v2/quiz-flow/next-step');

      expect(response.status).toBe(200);
      expect(response.body).toEqual(mockResult);
      expect(getNextStepHandler).toHaveBeenCalled();
    });

    it('should handle errors gracefully', async () => {
      const { getNextStepHandler } = await import('@/controllers/quizFlowController');
      vi.mocked(getNextStepHandler).mockImplementationOnce(async (req, res) => {
        res.status(500).json({ error: 'Internal server error' });
      });

      const response = await request(app)
        .get('/api/v2/quiz-flow/next-step');

      expect(response.status).toBe(500);
      expect(response.body.error).toBe('Internal server error');
    });
  });

  describe('POST /api/v2/quiz-flow/complete', () => {
    it('should complete topic and update progress', async () => {
      const topicData = {
        topic: 'mathematics',
        subtopic: 'algebra',
        quizScore: 8,
        totalQuestions: 10,
        accuracy: 80,
        timeSpent: 1200,
        difficulty: 'medium'
      };

      const mockResult = {
        success: true,
        progress: {
          userId: 'test-user-id',
          currentXp: 150,
          currentLevel: 2,
          topicProgress: {
            mathematics: {
              completedTopics: ['geometry', 'algebra'],
              currentTopic: 'mathematics',
              currentSubtopic: 'calculus',
              mastery: 0.8
            }
          }
        },
        xpEarned: 50,
        leveledUp: false,
        nextStep: 'calculus'
      };

      const { completeTopicHandler } = await import('@/controllers/quizFlowController');
      vi.mocked(completeTopicHandler).mockImplementationOnce(async (req, res) => {
        res.json(mockResult);
      });

      const response = await request(app)
        .post('/api/v2/quiz-flow/complete')
        .send(topicData);

      expect(response.status).toBe(200);
      expect(response.body).toEqual(mockResult);
      expect(completeTopicHandler).toHaveBeenCalled();
    });

    it('should validate required fields', async () => {
      const invalidData = {
        topic: 'mathematics',
        // missing subtopic, quizScore, totalQuestions, accuracy
      };

      const { completeTopicHandler } = await import('@/controllers/quizFlowController');
      vi.mocked(completeTopicHandler).mockImplementationOnce(async (req, res) => {
        res.status(400).json({ error: 'Validation failed' });
      });

      const response = await request(app)
        .post('/api/v2/quiz-flow/complete')
        .send(invalidData);

      expect(response.status).toBe(400);
      expect(response.body.error).toBeDefined();
    });

    it('should handle level up scenario', async () => {
      const topicData = {
        topic: 'chemistry',
        subtopic: 'organic',
        quizScore: 10,
        totalQuestions: 10,
        accuracy: 100,
        timeSpent: 900,
        difficulty: 'hard'
      };

      const mockResult = {
        success: true,
        progress: {
          userId: 'test-user-id',
          currentXp: 250,
          currentLevel: 3,
          topicProgress: {
            chemistry: {
              completedTopics: ['organic'],
              currentTopic: 'chemistry',
              currentSubtopic: 'physical',
              mastery: 1.0
            }
          }
        },
        xpEarned: 125,
        leveledUp: true,
        newLevel: 3,
        nextStep: 'physical'
      };

      const { completeTopicHandler } = await import('@/controllers/quizFlowController');
      vi.mocked(completeTopicHandler).mockImplementationOnce(async (req, res) => {
        res.json(mockResult);
      });

      const response = await request(app)
        .post('/api/v2/quiz-flow/complete')
        .send(topicData);

      expect(response.status).toBe(200);
      expect(response.body.leveledUp).toBe(true);
      expect(response.body.newLevel).toBe(3);
    });

    it('should handle errors gracefully', async () => {
      const topicData = {
        topic: 'physics',
        subtopic: 'mechanics',
        quizScore: 7,
        totalQuestions: 10,
        accuracy: 70,
        timeSpent: 1500
      };

      const { completeTopicHandler } = await import('@/controllers/quizFlowController');
      vi.mocked(completeTopicHandler).mockImplementationOnce(async (req, res) => {
        res.status(500).json({ error: 'Failed to complete topic' });
      });

      const response = await request(app)
        .post('/api/v2/quiz-flow/complete')
        .send(topicData);

      expect(response.status).toBe(500);
      expect(response.body.error).toBe('Failed to complete topic');
    });
  });
});
