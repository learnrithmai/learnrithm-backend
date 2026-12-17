import { describe, it, expect, vi } from 'vitest';
vi.mock('@/config/db/prisma', () => ({ default: {} }));
import { quizBatchConcurrency, settleWithConcurrency } from '@/services/openai/openaiService';
import { storedLessonQuiz, contentWithLessonQuiz } from '@/services/course/lessonQuizService';
import { questionsFromLessonQuizzes } from '@/services/certificate/assessmentService';

const q = (n: number, tag = '') => Array.from({ length: n }, (_, i) => ({ question: `Question ${tag}${i}?`, options: ['a', 'b', 'c', 'd'], answer: i % 4, explanation: 'e' }));

describe('quiz batches on free models', () => {
  it('runs 2 at a time on flash models, all at once otherwise', () => {
    expect(quizBatchConcurrency('glm-4.7-flash', 7)).toBe(2);
    expect(quizBatchConcurrency('glm-4.7-flashx', 7)).toBe(7);
    expect(quizBatchConcurrency('glm-4.7', 7)).toBe(7);
    expect(quizBatchConcurrency('deepseek-flash', 7)).toBe(7);
  });
  it('never runs more jobs at once than the limit, and keeps order', async () => {
    let running = 0, peak = 0;
    const jobs = Array.from({ length: 6 }, (_, i) => async () => {
      running++; peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      if (i === 3) throw new Error('x');
      return i;
    });
    const out = await settleWithConcurrency(jobs, 2);
    expect(peak).toBe(2);
    expect(out.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
    expect((out[5] as PromiseFulfilledResult<number>).value).toBe(5);
  });
});

describe('stored lesson quizzes', () => {
  const content = JSON.stringify([{ title: 'M', subtopics: [{ title: 'L1', theory: 't' }, { title: 'L2', theory: 't' }] }]);
  it('saves on the lesson and reads it back', () => {
    expect(storedLessonQuiz(content, { module: 0, lesson: 0 })).toBeNull();
    const next = contentWithLessonQuiz(content, { module: 0, lesson: 1 }, q(10))!;
    expect(storedLessonQuiz(next, { module: 0, lesson: 1 })).toHaveLength(10);
    expect(JSON.parse(next)[0].subtopics[1].theory).toBe('t');
  });
  it('final paper takes 10 questions spread across lessons', () => {
    const lessons = Array.from({ length: 5 }, (_, i) => ({ title: `L${i}`, lessonQuiz: q(10, `L${i}-`) }));
    const paper = questionsFromLessonQuizzes(JSON.stringify([{ title: 'M', subtopics: lessons }]));
    expect(paper).toHaveLength(10);
    const perLesson = new Set(paper.map((p) => p.question.split('-')[0]));
    expect(perLesson.size).toBe(5);
  });
  it('no paper from a course without enough stored questions', () => {
    expect(questionsFromLessonQuizzes(JSON.stringify([{ title: 'M', subtopics: [{ title: 'L', lessonQuiz: q(4) }] }]))).toEqual([]);
  });
});

import { standalone, lessonPlainText } from '@/services/course/lessonQuizService';
describe('standalone lesson questions', () => {
  const base = { options: ['A. one', 'b', 'c', 'd'], answer: 0, explanation: '' };
  it('removes references to the source text', () => {
    expect(standalone({ ...base, question: 'According to the text, what is automation?' }).question).toBe('What is automation?');
    expect(standalone({ ...base, question: "According to the 'Check yourself' section, where is the Chat ID set?" }).question).toBe('Where is the Chat ID set?');
    expect(standalone({ ...base, question: 'Where should the token go according to the lesson?' }).question).toBe('Where should the token go?');
    expect(standalone({ ...base, question: 'In Step 1, which trigger is used?' }).question).toBe('Which trigger is used?');
    expect(standalone({ ...base, question: 'What is an API as described in the text?' }).question).toBe('What is an API?');
    expect(standalone({ ...base, question: 'x?' }).options[0]).toBe('one');
  });
  it('drops Check yourself sections before the model reads the lesson', () => {
    expect(lessonPlainText('Intro\n\n## Check yourself\n\n```question\nQ: a\nA: b\n```\n\n## Key takeaways')).not.toMatch(/Check yourself|Q: a/);
  });
});

import { takesThinkingToggle } from '@/config/openai/openaiConfig';
describe('thinking switch', () => {
  it('is sent to GLM and DeepSeek models only', () => {
    expect(takesThinkingToggle('glm-4.7-flashx')).toBe(true);
    expect(takesThinkingToggle('deepseek-flash')).toBe(true);
    expect(takesThinkingToggle('deepseek-v4-pro')).toBe(true);
    expect(takesThinkingToggle('gpt-4o-mini')).toBe(false);
  });
});
