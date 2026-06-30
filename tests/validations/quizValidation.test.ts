// tests/validations/quizValidation.test.ts
import { describe, it, expect } from 'vitest';
import {
  quizGenerateSchema,
  topicIdentifierSchema,
  topicCompleteSchema,
} from '@/validations/quizValidation';
import { ZodError } from 'zod';

describe('quizValidation', () => {
  describe('quizGenerateSchema', () => {
    const validQuizData = {
      topic: 'Mathematics',
      difficulty: 'intermediate',
      numberOfQuestions: 10,
      educationLevel: 'high school',
      language: 'English',
      subtopics: ['algebra', 'geometry'],
    };

    it('should validate valid quiz generation data', () => {
      const result = quizGenerateSchema.parse(validQuizData);
      expect(result).toEqual(validQuizData);
    });

    it('should validate with minimal required fields', () => {
      const minimalData = {
        topic: 'Science',
        numberOfQuestions: 5,
      };
      const result = quizGenerateSchema.parse(minimalData);
      expect(result.topic).toBe('Science');
      expect(result.numberOfQuestions).toBe(5);
    });

    it('should accept optional fields as undefined', () => {
      const data = {
        topic: 'History',
        numberOfQuestions: 8,
      };
      const result = quizGenerateSchema.parse(data);
      expect(result.difficulty).toBeUndefined();
      expect(result.educationLevel).toBeUndefined();
      expect(result.language).toBeUndefined();
      expect(result.subtopics).toBeUndefined();
    });

    it('should validate numberOfQuestions is within range', () => {
      const validNumbers = [1, 5, 10, 20, 50];
      validNumbers.forEach((num) => {
        const data = { ...validQuizData, numberOfQuestions: num };
        expect(() => quizGenerateSchema.parse(data)).not.toThrow();
      });
    });

    it('should reject numberOfQuestions below minimum', () => {
      const data = { ...validQuizData, numberOfQuestions: 0 };
      expect(() => quizGenerateSchema.parse(data)).toThrow(ZodError);
    });

    it('should reject numberOfQuestions above maximum', () => {
      const data = { ...validQuizData, numberOfQuestions: 51 };
      expect(() => quizGenerateSchema.parse(data)).toThrow(ZodError);
    });

    it('should reject missing topic field', () => {
      const { topic, ...dataWithoutTopic } = validQuizData;
      expect(() => quizGenerateSchema.parse(dataWithoutTopic)).toThrow(ZodError);
    });

    it('should reject non-string topic', () => {
      const data = { ...validQuizData, topic: 123 };
      expect(() => quizGenerateSchema.parse(data)).toThrow(ZodError);
    });

    it('should reject empty topic string', () => {
      const data = { ...validQuizData, topic: '' };
      expect(() => quizGenerateSchema.parse(data)).toThrow(ZodError);
    });

    it('should reject invalid difficulty level', () => {
      const data = { ...validQuizData, difficulty: 'extreme' };
      expect(() => quizGenerateSchema.parse(data)).toThrow(ZodError);
    });

    it('should accept valid difficulty levels', () => {
      const validDifficulties = ['beginner', 'intermediate', 'advanced', 'expert'];
      validDifficulties.forEach((difficulty) => {
        const data = { ...validQuizData, difficulty };
        expect(() => quizGenerateSchema.parse(data)).not.toThrow();
      });
    });

    it('should reject non-array subtopics', () => {
      const data = { ...validQuizData, subtopics: 'algebra' };
      expect(() => quizGenerateSchema.parse(data)).toThrow(ZodError);
    });

    it('should reject empty subtopics array', () => {
      const data = { ...validQuizData, subtopics: [] };
      expect(() => quizGenerateSchema.parse(data)).toThrow(ZodError);
    });

    it('should accept non-empty subtopics array', () => {
      const data = { ...validQuizData, subtopics: ['algebra'] };
      expect(() => quizGenerateSchema.parse(data)).not.toThrow();
    });
  });

  describe('topicIdentifierSchema', () => {
    it('should validate single topic string', () => {
      const result = topicIdentifierSchema.parse('Mathematics');
      expect(result).toBe('Mathematics');
    });

    it('should validate array of topics', () => {
      const topics = ['Mathematics', 'Science', 'History'];
      const result = topicIdentifierSchema.parse(topics);
      expect(result).toEqual(topics);
    });

    it('should reject empty string', () => {
      expect(() => topicIdentifierSchema.parse('')).toThrow(ZodError);
    });

    it('should reject empty array', () => {
      expect(() => topicIdentifierSchema.parse([])).toThrow(ZodError);
    });

    it('should reject array with empty strings', () => {
      expect(() => topicIdentifierSchema.parse(['', 'Science'])).toThrow(ZodError);
    });

    it('should reject non-string non-array input', () => {
      expect(() => topicIdentifierSchema.parse(123)).toThrow(ZodError);
    });

    it('should reject null', () => {
      expect(() => topicIdentifierSchema.parse(null)).toThrow(ZodError);
    });

    it('should reject undefined', () => {
      expect(() => topicIdentifierSchema.parse(undefined)).toThrow(ZodError);
    });

    it('should trim whitespace from single string', () => {
      const result = topicIdentifierSchema.parse('  Mathematics  ');
      expect(result).toBe('Mathematics');
    });

    it('should trim whitespace from array elements', () => {
      const topics = ['  Mathematics  ', '  Science  '];
      const result = topicIdentifierSchema.parse(topics);
      expect(result).toEqual(['Mathematics', 'Science']);
    });

    it('should accept single element array', () => {
      const topics = ['Mathematics'];
      const result = topicIdentifierSchema.parse(topics);
      expect(result).toEqual(topics);
    });

    it('should accept multiple element array', () => {
      const topics = ['Mathematics', 'Science', 'History', 'Geography'];
      const result = topicIdentifierSchema.parse(topics);
      expect(result).toEqual(topics);
    });
  });

  describe('topicCompleteSchema', () => {
    const validTopicCompleteData = {
      subtopic: 'Algebra Basics',
      topics: ['Mathematics', 'Algebra'],
      progress: 75,
      courseId: 'course123',
    };

    it('should validate valid topic completion data', () => {
      const result = topicCompleteSchema.parse(validTopicCompleteData);
      expect(result).toEqual(validTopicCompleteData);
    });

    it('should validate with minimal required fields', () => {
      const minimalData = {
        subtopic: 'Geometry',
        courseId: 'course456',
      };
      const result = topicCompleteSchema.parse(minimalData);
      expect(result.subtopic).toBe('Geometry');
      expect(result.courseId).toBe('course456');
    });

    it('should accept string topics', () => {
      const data = {
        ...validTopicCompleteData,
        topics: 'Mathematics',
      };
      const result = topicCompleteSchema.parse(data);
      expect(result.topics).toBe('Mathematics');
    });

    it('should accept array of topics', () => {
      const data = {
        ...validTopicCompleteData,
        topics: ['Mathematics', 'Algebra', 'Calculus'],
      };
      const result = topicCompleteSchema.parse(data);
      expect(result.topics).toEqual(['Mathematics', 'Algebra', 'Calculus']);
    });

    it('should accept optional topics as undefined', () => {
      const data = {
        subtopic: 'Physics',
        courseId: 'course789',
      };
      const result = topicCompleteSchema.parse(data);
      expect(result.topics).toBeUndefined();
    });

    it('should validate progress is within range 0-100', () => {
      const validProgressValues = [0, 25, 50, 75, 100];
      validProgressValues.forEach((progress) => {
        const data = { ...validTopicCompleteData, progress };
        expect(() => topicCompleteSchema.parse(data)).not.toThrow();
      });
    });

    it('should reject progress below 0', () => {
      const data = { ...validTopicCompleteData, progress: -1 };
      expect(() => topicCompleteSchema.parse(data)).toThrow(ZodError);
    });

    it('should reject progress above 100', () => {
      const data = { ...validTopicCompleteData, progress: 101 };
      expect(() => topicCompleteSchema.parse(data)).toThrow(ZodError);
    });

    it('should reject missing subtopic', () => {
      const { subtopic, ...dataWithoutSubtopic } = validTopicCompleteData;
      expect(() => topicCompleteSchema.parse(dataWithoutSubtopic)).toThrow(ZodError);
    });

    it('should reject empty subtopic string', () => {
      const data = { ...validTopicCompleteData, subtopic: '' };
      expect(() => topicCompleteSchema.parse(data)).toThrow(ZodError);
    });

    it('should reject missing courseId', () => {
      const { courseId, ...dataWithoutCourseId } = validTopicCompleteData;
      expect(() => topicCompleteSchema.parse(dataWithoutCourseId)).toThrow(ZodError);
    });

    it('should reject empty courseId string', () => {
      const data = { ...validTopicCompleteData, courseId: '' };
      expect(() => topicCompleteSchema.parse(data)).toThrow(ZodError);
    });

    it('should accept optional progress as undefined', () => {
      const data = {
        subtopic: 'Chemistry',
        courseId: 'course101',
      };
      const result = topicCompleteSchema.parse(data);
      expect(result.progress).toBeUndefined();
    });

    it('should trim whitespace from subtopic', () => {
      const data = {
        ...validTopicCompleteData,
        subtopic: '  Algebra Basics  ',
      };
      const result = topicCompleteSchema.parse(data);
      expect(result.subtopic).toBe('Algebra Basics');
    });

    it('should trim whitespace from courseId', () => {
      const data = {
        ...validTopicCompleteData,
        courseId: '  course123  ',
      };
      const result = topicCompleteSchema.parse(data);
      expect(result.courseId).toBe('course123');
    });
  });
});
