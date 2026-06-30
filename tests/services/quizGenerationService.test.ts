// tests/services/quizGenerationService.test.ts
import {
  generateTopicQuiz,
  generateComprehensiveQuiz,
  validateQuizRequest
} from '@/services/quiz/quizGenerationService';
import { prisma } from '@/config/db/prisma';

describe('Quiz Generation Service', () => {
  describe('validateQuizRequest', () => {
    it('should validate topic quiz request', () => {
      const result = validateQuizRequest({
        quizType: 'topic',
        topicId: 'topic-1',
        topicsCovered: []
      });
      expect(result.valid).toBe(true);
    });

    it('should reject topic quiz without topicId', () => {
      const result = validateQuizRequest({
        quizType: 'topic',
        topicId: null,
        topicsCovered: []
      });
      expect(result.valid).toBe(false);
      expect(result.error).toContain('topicId is required');
    });

    it('should validate comprehensive quiz request', () => {
      const result = validateQuizRequest({
        quizType: 'comprehensive',
        topicId: null,
        topicsCovered: ['topic-1', 'topic-2', 'topic-3']
      });
      expect(result.valid).toBe(true);
    });

    it('should reject comprehensive quiz with empty topicsCovered', () => {
      const result = validateQuizRequest({
        quizType: 'comprehensive',
        topicId: null,
        topicsCovered: []
      });
      expect(result.valid).toBe(false);
      expect(result.error).toContain('topicsCovered must contain');
    });
  });

  describe('generateTopicQuiz', () => {
    it('should generate 5 questions for a topic', async () => {
      const mockTopic = {
        id: 'topic-1',
        title: 'Python Basics',
        content: 'Python is a programming language...'
      };

      const result = await generateTopicQuiz(mockTopic);

      expect(result.questions).toHaveLength(5);
      expect(result.questions[0]).toHaveProperty('question');
      expect(result.questions[0]).toHaveProperty('options');
      expect(result.questions[0]).toHaveProperty('correctAnswer');
      expect(result.questions[0]).toHaveProperty('explanation');
      expect(result.quizType).toBe('topic');
      expect(result.totalQuestions).toBe(5);
      expect(result.estimatedTimeMinutes).toBeGreaterThan(0);
    }, 30000); // 30 second timeout for OpenAI call
  });

  describe('generateComprehensiveQuiz', () => {
    it('should generate quiz with 5 topics', async () => {
      const mockTopics = [
        { id: 'topic-1', title: 'Python Basics', content: '...' },
        { id: 'topic-2', title: 'Python Functions', content: '...' },
        { id: 'topic-3', title: 'Python Classes', content: '...' },
        { id: 'topic-4', title: 'Python OOP', content: '...' },
        { id: 'topic-5', title: 'Python Advanced', content: '...' }
      ];

      const result = await generateComprehensiveQuiz(mockTopics);

      expect(result.questions).toHaveLength(25); // 5 topics × 5 questions
      expect(result.quizType).toBe('comprehensive');
    }, 60000); // 60 second timeout

    it('should cap comprehensive quiz at 25 questions for 10 topics', async () => {
      const mockTopics = Array.from({ length: 10 }, (_, i) => ({
        id: `topic-${i}`,
        title: `Topic ${i}`,
        content: '...'
      }));

      const result = await generateComprehensiveQuiz(mockTopics);

      expect(result.questions).toHaveLength(25); // Capped at 25
    }, 60000);
  });
});
