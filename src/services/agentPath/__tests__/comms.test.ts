/**
 * Jerry's Path — comms tests. All externals mocked (NO real AI, email, push, DB):
 * openaiService, emailUtils, teacherIdentity, expoNotificationService, prisma.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/db/prisma', () => ({
  default: {
    user: { findUnique: vi.fn() },
    quizResult: { findMany: vi.fn() },
    device: { findMany: vi.fn() },
    notificationLog: { create: vi.fn() },
  },
}));
vi.mock('@/utils/emailUtils', () => ({
  sendEmail: vi.fn(),
  createEmailTemplate: vi.fn((content: string) => `<tpl>${content}</tpl>`),
}));
vi.mock('@/services/email/teacherIdentity', () => ({
  pickRandomTeacher: vi.fn(),
  TEACHER_REPLY_TO: 'team@learnrithm.com',
}));
vi.mock('@/services/openai/openaiService', () => ({
  default: { chatCompletion: vi.fn() },
}));
vi.mock('@/services/expoNotificationService', () => ({ sendToDevices: vi.fn() }));
vi.mock('@/utils/chalkLogger', () => ({
  default: { info: vi.fn(), warning: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

import prisma from '@/config/db/prisma';
import { sendEmail, createEmailTemplate } from '@/utils/emailUtils';
import { pickRandomTeacher } from '@/services/email/teacherIdentity';
import openAIService from '@/services/openai/openaiService';
import { sendToDevices } from '@/services/expoNotificationService';
import { deliverBrief } from '@/services/agentPath/comms';
import type { PathRunOutcome, PathPlan, ExecutionResult } from '@/services/agentPath/types';

const mp = prisma as unknown as {
  user: { findUnique: ReturnType<typeof vi.fn> };
  quizResult: { findMany: ReturnType<typeof vi.fn> };
  device: { findMany: ReturnType<typeof vi.fn> };
  notificationLog: { create: ReturnType<typeof vi.fn> };
};
const mSendEmail = sendEmail as unknown as ReturnType<typeof vi.fn>;
const mCreateTpl = createEmailTemplate as unknown as ReturnType<typeof vi.fn>;
const mPickTeacher = pickRandomTeacher as unknown as ReturnType<typeof vi.fn>;
const mChat = openAIService.chatCompletion as unknown as ReturnType<typeof vi.fn>;
const mPush = sendToDevices as unknown as ReturnType<typeof vi.fn>;

const TEACHER = {
  name: 'Rita',
  email: 'rita@learnrithm.com',
  from: 'Rita from Learnrithm AI <rita@learnrithm.com>',
  replyTo: 'team@learnrithm.com',
};

const PLAN = (over: Partial<PathPlan> = {}): PathPlan => ({
  updated_mastery_notes: 'notes',
  diagnosis: 'reads too fast, misses the last part of word problems',
  actions: [{ type: 'add_lesson', topic: 'Word problems', objective: 'finish reading first', difficulty: 'same', position: 'start' }],
  student_message: 'I rebuilt your course around the mango question. Try it today.',
  email_subject: 'Chidi, it is not the maths. It is this.',
  confidence: 'high',
  ...over,
});

const EXECUTION = (over: Partial<ExecutionResult> = {}): ExecutionResult => ({
  courseId: '507f1f77bcf86cd799439011',
  created: true,
  lessonsAdded: [{ topic: 'Word problems', title: 'Read it like a detective' }],
  lessonsRemoved: [],
  reordered: [],
  generationFailures: [],
  ...over,
});

const OUTCOME = (over: Partial<PathRunOutcome> = {}): PathRunOutcome => ({
  userId: 'u1',
  ranAt: new Date().toISOString(),
  plan: PLAN(),
  execution: EXECUTION(),
  delivered: { push: false, email: false },
  ...over,
});

const EVIDENCE_ROWS = [
  {
    topic: 'Fractions',
    score: BigInt(6),
    totalQuestions: BigInt(10),
    failedConcepts: [
      {
        question: 'A mango costs 60 naira. Tolu buys 2 mangoes and pays 15 for delivery. How much did she pay?',
        userAnswer: '120',
        correctAnswer: '135',
        explanation: 'Add the delivery fee after multiplying.',
      },
    ],
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  mPickTeacher.mockReturnValue(TEACHER);
  mp.user.findUnique.mockResolvedValue({ name: 'Chidi Okafor', email: 'chidi@example.com' });
  mp.quizResult.findMany.mockResolvedValue(EVIDENCE_ROWS);
  mp.device.findMany.mockResolvedValue([{ pushToken: 'ExpoPushToken[abc]' }]);
  mPush.mockResolvedValue({ results: [{ token: 'ExpoPushToken[abc]', success: true }] });
  mSendEmail.mockResolvedValue({ messageId: 'm1', accepted: ['chidi@example.com'], rejected: [] });
  mChat.mockResolvedValue({
    content: JSON.stringify({
      subject: 'Chidi, 4 questions beat you. Same mistake.',
      body: "Hey Chidi, it's Rita.\n\nI marked your quiz. Question about the mangoes — you answered 120 but forgot the 15 naira delivery.\n\nSo I built Fractions just for you. Reply when you've done it.",
    }),
  });
  mp.notificationLog.create.mockResolvedValue({});
});

describe('deliverBrief — email', () => {
  it('sends the AI-written email from the drawn teacher identity with team@ reply-to', async () => {
    const out = await deliverBrief('u1', OUTCOME());
    expect(out.email).toBe(true);
    expect(mChat).toHaveBeenCalledTimes(2); // subject classifier + email writer
    // no hardcoded model: the model option is never passed to chatCompletion
    const opts = mChat.mock.calls[mChat.mock.calls.length - 1][1];
    expect(opts.model).toBeUndefined();
    expect(opts.responseFormat).toBe('json');

    expect(mSendEmail).toHaveBeenCalledTimes(1);
    const mail = mSendEmail.mock.calls[0][0];
    expect(mail.from).toBe(TEACHER.from);
    expect(mail.to).toBe('chidi@example.com');
    expect(mail.replyTo).toBe('team@learnrithm.com');
    expect(mail.subject).toBe('Chidi, 4 questions beat you. Same mistake.');
    expect(mail.subject.length).toBeLessThanOrEqual(60);
    expect(mCreateTpl).toHaveBeenCalled();
    expect(mail.html).toContain('Reply when');
  });

  it('feeds the real missed question + the student answer to the AI (evidence-first, §12)', async () => {
    await deliverBrief('u1', OUTCOME());
    const emailCall = mChat.mock.calls[mChat.mock.calls.length - 1];
    const userPrompt = emailCall[0].find((m: { role: string }) => m.role === 'user').content as string;
    expect(userPrompt).toContain('A mango costs 60 naira');
    expect(userPrompt).toContain('Their answer: 120');
    expect(userPrompt).toContain('Correct answer: 135');
  });

  it('skips the email when the plan is keep_as_is (§5)', async () => {
    const outcome = OUTCOME({ plan: PLAN({ actions: [{ type: 'keep_as_is', reason: 'on track' }] }) });
    const out = await deliverBrief('u1', outcome);
    expect(out.email).toBe(false);
    expect(mSendEmail).not.toHaveBeenCalled();
  });

  it('skips BOTH channels when confidence is low (§3.2/§5)', async () => {
    const out = await deliverBrief('u1', OUTCOME({ plan: PLAN({ confidence: 'low' }) }));
    expect(out.email).toBe(false);
    expect(out.push).toBe(false);
    expect(mSendEmail).not.toHaveBeenCalled();
    expect(mPush).not.toHaveBeenCalled();
  });

  it('delivers nothing in shadow mode (execution null)', async () => {
    const out = await deliverBrief('u1', OUTCOME({ execution: null }));
    expect(out).toEqual({ push: false, email: false });
    expect(mChat).not.toHaveBeenCalled();
    expect(mSendEmail).not.toHaveBeenCalled();
    expect(mPush).not.toHaveBeenCalled();
  });

  it('delivers nothing when the apply produced no course (empty courseId — never deceptive)', async () => {
    const out = await deliverBrief('u1', OUTCOME({ execution: EXECUTION({ courseId: '', created: false }) }));
    expect(out).toEqual({ push: false, email: false });
    expect(mChat).not.toHaveBeenCalled();
    expect(mSendEmail).not.toHaveBeenCalled();
  });

  it('falls back to a deterministic email when the AI call fails — still sent', async () => {
    mChat.mockRejectedValue(new Error('model down'));
    const out = await deliverBrief('u1', OUTCOME());
    expect(out.email).toBe(true);
    const mail = mSendEmail.mock.calls[0][0];
    expect(mail.subject).toBe('Chidi, I created a course for you');
    expect(mail.subject.length).toBeLessThanOrEqual(60);
    // fallback body still quotes the real evidence
    expect(mail.html).toContain('A mango costs 60 naira');
    expect(mail.html).toContain('You answered 120');
  });

  it('trims an over-long AI subject to 60 chars at a word boundary', async () => {
    mChat.mockResolvedValue({
      content: JSON.stringify({
        subject: 'Chidi, I marked your fractions quiz and rebuilt your whole course around your mistake',
        body: 'Hey Chidi, it is Rita. Body.',
      }),
    });
    await deliverBrief('u1', OUTCOME());
    const mail = mSendEmail.mock.calls[0][0];
    expect(mail.subject.length).toBeLessThanOrEqual(60);
    expect(mail.subject).toBe('Chidi, I marked your fractions quiz and rebuilt your whole'); // cut at the word boundary, not mid-word
  });

  it('counts the email as not delivered when sendEmail returns null or rejects', async () => {
    mSendEmail.mockResolvedValue(null);
    expect((await deliverBrief('u1', OUTCOME())).email).toBe(false);
    mSendEmail.mockRejectedValue(new Error('smtp down'));
    expect((await deliverBrief('u1', OUTCOME())).email).toBe(false);
    mSendEmail.mockResolvedValue({ messageId: 'm2', rejected: ['chidi@example.com'] });
    expect((await deliverBrief('u1', OUTCOME())).email).toBe(false);
  });

  it('uses the user record name for the AI prompt', async () => {
    await deliverBrief('u1', OUTCOME());
    const emailCall = mChat.mock.calls[mChat.mock.calls.length - 1];
    const userPrompt = emailCall[0].find((m: { role: string }) => m.role === 'user').content as string;
    expect(userPrompt).toContain('Chidi');
  });

  it('skips the email when there is no email on file', async () => {
    mp.user.findUnique.mockResolvedValue({ name: 'X', email: null });
    const out = await deliverBrief('u1', OUTCOME());
    expect(out.email).toBe(false);
    expect(mSendEmail).not.toHaveBeenCalled();
  });
});

describe('deliverBrief — push', () => {
  it('pushes the path_updated notification to active devices with a deep link', async () => {
    const out = await deliverBrief('u1', OUTCOME());
    expect(out.push).toBe(true);
    // Real-data copy: the course's actual topic + the quiz score behind it.
    // No teacher persona, no generic "based on your recent quizzes".
    expect(mPush).toHaveBeenCalledWith(
      ['ExpoPushToken[abc]'],
      'New course for you: Word problems',
      expect.stringMatching(/^You scored 6\/\d+ on Fractions — this course targets what you missed\.$/),
      { destination: 'course/detail/507f1f77bcf86cd799439011', courseId: '507f1f77bcf86cd799439011' }
    );
    expect(mp.notificationLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ type: 'path_updated', reason: 'AGENT_PATH_UPDATED', entityId: '507f1f77bcf86cd799439011' }),
    });
  });

  it('push=false (email still sent) when the student has no active devices', async () => {
    mp.device.findMany.mockResolvedValue([]);
    const out = await deliverBrief('u1', OUTCOME());
    expect(out.push).toBe(false);
    expect(out.email).toBe(true);
    expect(mSendEmail).toHaveBeenCalled();
  });

  it('push failure never blocks the email leg', async () => {
    mPush.mockRejectedValue(new Error('expo down'));
    const out = await deliverBrief('u1', OUTCOME());
    expect(out.push).toBe(false);
    expect(out.email).toBe(true);
  });

  it('no push when there is no real course title to name', async () => {
    const o = OUTCOME();
    o.execution!.lessonsAdded = [];
    (mp as any).course = { findUnique: vi.fn().mockResolvedValue(null) } as any;
    const out = await deliverBrief('u1', o);
    expect(out.push).toBe(false);
    expect(mPush).not.toHaveBeenCalled();
  });

  it('push=false when Expo reports every token failed', async () => {
    mPush.mockResolvedValue({ results: [{ token: 'ExpoPushToken[abc]', success: false }] });
    const out = await deliverBrief('u1', OUTCOME());
    expect(out.push).toBe(false);
    expect(mp.notificationLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ status: 'failed' }),
    });
  });
});
