import { describe, expect, it } from 'vitest';
import { parseGeneratedAssignment, safeParseGeneratedAssignment } from '@/services/mastery/adaptiveValidator';

const valid = {
  title: 'Probability Distributions Practice',
  description: 'Targeted remediation on normal distributions.',
  learningObjective: 'Interpret z-scores for a normal distribution.',
  estimatedMinutes: 15,
  questions: [
    { type: 'mcq', prompt: 'What is a z-score?', options: ['A','B','C','D'], correctAnswer: 'A', points: 1, difficulty: 'foundation', explanation: 'A z-score measures standard deviations from the mean.' },
    { type: 'true_false', prompt: 'A normal distribution is symmetric.', correctAnswer: 'true', points: 1, difficulty: 'foundation' },
    { type: 'numeric', prompt: 'Mean of [2,4,6]?', correctAnswer: '4', acceptableAnswers: ['4.0'], points: 1, difficulty: 'standard' },
  ],
};

describe('adaptiveValidator', () => {
  it('parses a valid assignment', () => {
    const a = parseGeneratedAssignment(valid);
    expect(a.title).toBe('Probability Distributions Practice');
    expect(a.questions).toHaveLength(3);
    expect(a.questions[0].points).toBe(1);
  });

  it('safeParse rejects missing title', () => {
    const r = safeParseGeneratedAssignment({ ...valid, title: '' });
    expect(r.success).toBe(false);
  });

  it('rejects too few questions (< MIN_QUESTIONS)', () => {
    const r = safeParseGeneratedAssignment({ ...valid, questions: [valid.questions[0]] });
    expect(r.success).toBe(false);
  });

  it('rejects an invalid question type', () => {
    const r = safeParseGeneratedAssignment({ ...valid, questions: [{ ...valid.questions[0], type: 'fill_blanks' }] });
    expect(r.success).toBe(false);
  });

  it('rejects an invalid difficulty', () => {
    const r = safeParseGeneratedAssignment({ ...valid, questions: [{ ...valid.questions[0], difficulty: 'ultra' }] });
    expect(r.success).toBe(false);
  });

  it('defaults points to 1 when omitted', () => {
    const a = parseGeneratedAssignment({ ...valid, questions: [valid.questions[0], valid.questions[1], { ...valid.questions[0], points: undefined }] });
    expect(a.questions[2].points).toBe(1);
  });
});
