/**
 * Jerry's Path — planner tests. openaiService is MOCKED throughout: no real AI
 * in tests, ever. These pin the prompt strategy, the single-retry contract and
 * the "never fabricate a plan" failure mode.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/openai/openaiService', () => ({
  default: { chatCompletion: vi.fn() },
}));

import openAIService from '@/services/openai/openaiService';
import { PlannerError, planForStudent } from '../planner';
import type { Dossier } from '../types';

const chatCompletion = openAIService.chatCompletion as unknown as ReturnType<typeof vi.fn>;

/** Valid plan JSON the mocked model "returns" (all 5 action types, ≤6, within limits). */
const validPlanJson = {
  updated_mastery_notes: 'Algebra computation solid; word-problem translation weak.',
  diagnosis: 'Computes 2x + 3 = 11 fine but fails story problems — a translation gap, not an algebra gap.',
  actions: [
    { type: 'add_lesson', topic: 'Turning stories into equations', objective: 'Write the equation before solving', difficulty: 'same', position: 'after:What is x' },
    { type: 'schedule_review', topic: 'Solving for x', inDays: 3 },
    { type: 'keep_as_is', reason: 'Rest of the path is well matched' },
  ],
  student_message: 'Hey Kemi, your sums are solid, but the story questions keep tripping you up. I added a lesson on turning stories into equations. Three sums this week, then you will fly.',
  email_subject: '3 story problems caught you, Kemi',
  confidence: 'high',
};

const dossier: Dossier = {
  lastWeekSnapshot: { diagnosis: 'Prior week: fractions gap', planSummary: 'Added 2 fraction lessons', outcomeNote: 'Completed both' },
  trend: 'Scores newest→oldest: 8/10 → 5/10. The NEWEST missed questions are: "compare the fractions" (they answered: 3/4).',
  student: { userId: 'u1', name: 'Kemi', email: 'kemi@example.com', country: 'Nigeria', educationLevel: 'JSS3', curriculum: 'NERDC' },
  interests: ['football', 'music'],
  engagement: { daysActiveLastWeek: 3, streakDays: 4, daysSinceLastActive: 1 },
  subjectFocus: 'Percentages',
  quizEvents: [
    {
      quizId: 'q1',
      courseId: 'c1',
      topic: 'Algebra',
      score: 3,
      total: 10,
      takenAt: '2026-10-06T10:00:00.000Z',
      missedQuestions: [
        { question: 'A pen costs ₦120 after a discount. What was the original price?', userAnswer: '₦120', correctAnswer: '₦150', explanation: 'The discount removes part of the original price.' },
      ],
    },
  ],
  tutorSessions: [{ courseId: 'c1', lessonId: 'l1', summary: 'Practised solving linear equations', at: '2026-10-05T09:00:00.000Z' }],
  path: { courseId: 'c1', title: 'Algebra Path', sections: [{ title: 'Foundations', lessonTitles: ['What is x', 'Real-life algebra stories'], doneFlags: [false, false] }] },
  examDate: '2026-12-01T00:00:00.000Z',
};

const aiReply = (obj: unknown) => ({ content: JSON.stringify(obj), model: 'whatever-the-api-said', usage: {} });

beforeEach(() => {
  vi.clearAllMocks();
  // Sentinel (not a real model name): proves the audit field is a pass-through
  // of process.env.OPENAI_MODEL rather than any hardcoded value.
  process.env.OPENAI_MODEL = 'env-resolved-model';
});

afterEach(() => {
  delete process.env.OPENAI_MODEL;
});

describe('planForStudent — happy path', () => {
  it('returns the validated plan and model from process.env.OPENAI_MODEL', async () => {
    chatCompletion.mockResolvedValueOnce(aiReply(validPlanJson));
    const r = await planForStudent(dossier);
    expect(r.plan.actions).toHaveLength(3);
    expect(r.plan.confidence).toBe('high');
    expect(r.model).toBe('env-resolved-model');
  });

  it('sends a Jerry-voice system prompt and the dossier as the user message', async () => {
    chatCompletion.mockResolvedValueOnce(aiReply(validPlanJson));
    await planForStudent(dossier);

    expect(chatCompletion).toHaveBeenCalledTimes(1);
    const [messages, options] = chatCompletion.mock.calls[0];

    expect(messages[0].role).toBe('system');
    expect(messages[1].role).toBe('user');
    expect(messages).toHaveLength(2);

    const sys = messages[0].content as string;
    expect(sys).toMatch(/Jerry/);                 // persona
    expect(sys).toMatch(/12-16/);                 // audience age band
    expect(sys).toMatch(/emojis?/i);              // no-emoji rule stated
    expect(sys).toMatch(/mastery/i);              // the jargon ban names its target
    expect(sys).toMatch(/missed/i);               // diagnosis task ties to missed questions
    expect(sys).toMatch(/JSON/i);                 // output contract

    const user = messages[1].content as string;
    expect(user).toContain('Kemi');                        // student name
    expect(user).toContain('₦120');                        // real missed-question evidence embedded
    expect(user).toContain('"quizEvents"');                // full dossier serialized

    expect(options.responseFormat).toBe('json');
  });

  it('never passes a model param — the model is resolved from env inside openaiService', async () => {
    chatCompletion.mockResolvedValueOnce(aiReply(validPlanJson));
    await planForStudent(dossier);
    const options = chatCompletion.mock.calls[0][1];
    expect(options.model).toBeUndefined();
  });

  it('prompt demands the email subject follow the name-or-number rule', async () => {
    chatCompletion.mockResolvedValueOnce(aiReply(validPlanJson));
    await planForStudent(dossier);
    const sys = chatCompletion.mock.calls[0][0][0].content as string;
    expect(sys).toMatch(/name-or-number/i);
    expect(sys).toMatch(/60 characters/i);
  });
});

describe('planForStudent — retry on bad output', () => {
  it('retries once on non-JSON output and appends the failure to the conversation', async () => {
    chatCompletion
      .mockResolvedValueOnce({ content: 'Sure! Here is my plan for Kemi...' })
      .mockResolvedValueOnce(aiReply(validPlanJson));

    const r = await planForStudent(dossier);
    expect(r.plan.actions).toHaveLength(3);
    expect(chatCompletion).toHaveBeenCalledTimes(2);

    const secondCall = chatCompletion.mock.calls[1][0];
    expect(secondCall).toHaveLength(4); // system, user, assistant(bad), user(fix)
    expect(secondCall[2].role).toBe('assistant');
    expect(secondCall[2].content).toContain('Sure!');
    expect(secondCall[3].role).toBe('user');
    expect((secondCall[3].content as string)).toMatch(/JSON/i);
    expect((secondCall[3].content as string)).toMatch(/invalid|failed|not valid/i);
  });

  it('retries once on a schema failure and appends the validator error', async () => {
    const bad = { ...validPlanJson, confidence: 'certain' };
    chatCompletion
      .mockResolvedValueOnce(aiReply(bad))
      .mockResolvedValueOnce(aiReply(validPlanJson));

    const r = await planForStudent(dossier);
    expect(r.plan.confidence).toBe('high');
    expect(chatCompletion).toHaveBeenCalledTimes(2);

    const retryMsg = chatCompletion.mock.calls[1][0][3].content as string;
    expect(retryMsg).toContain('confidence');
  });

  it('parses JSON wrapped in markdown fences on the first try', async () => {
    chatCompletion.mockResolvedValueOnce({
      content: '```json\n' + JSON.stringify(validPlanJson) + '\n```',
      model: 'whatever',
    });
    const r = await planForStudent(dossier);
    expect(r.plan.diagnosis).toContain('translation gap');
    expect(chatCompletion).toHaveBeenCalledTimes(1);
  });
});

describe('planForStudent — failure modes (never fabricate a plan)', () => {
  it('throws PlannerError after both attempts fail, with no third call', async () => {
    chatCompletion.mockResolvedValue({ content: 'still not json' });
    const err = await planForStudent(dossier).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(PlannerError);
    expect(err).toBeInstanceOf(Error);
    expect(chatCompletion).toHaveBeenCalledTimes(2); // initial + exactly one retry

    const pe = err as PlannerError;
    expect(pe.name).toBe('PlannerError');
    expect(pe.attempts).toBe(2);
    expect(pe.message).toContain('u1'); // identifies the student for the caller's log
  });

  it('throws PlannerError when the AI call itself fails (single call, no fabrication)', async () => {
    chatCompletion.mockRejectedValueOnce(new Error('respan upstream 502'));
    const err = await planForStudent(dossier).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(PlannerError);
    expect(chatCompletion).toHaveBeenCalledTimes(1);
    expect((err as PlannerError).message).toMatch(/502/);
  });

  it('surfaces the last validator error on total failure', async () => {
    chatCompletion.mockResolvedValue(aiReply({ ...validPlanJson, actions: 'nope' }));
    const err = await planForStudent(dossier).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PlannerError);
    expect((err as PlannerError).lastError).toMatch(/actions/i);
  });
});
