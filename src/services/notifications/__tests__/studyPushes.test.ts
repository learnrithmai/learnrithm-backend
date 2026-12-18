import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/config/db/prisma', () => {
  const m = {
    user: { findUnique: vi.fn() },
    notificationPreference: { findUnique: vi.fn() },
    notificationLog: { findFirst: vi.fn(), count: vi.fn(), create: vi.fn(), update: vi.fn() },
    assignment: { findUnique: vi.fn(), findMany: vi.fn() },
    assignmentSubmission: { findUnique: vi.fn() },
    quizResult: { findFirst: vi.fn(), findMany: vi.fn() },
    device: { findMany: vi.fn() }
  };
  return { default: m };
});
vi.mock('@/services/deviceService', () => ({ getActiveDevices: vi.fn() }));
vi.mock('@/services/expoNotificationService', () => ({ sendToDevices: vi.fn() }));
vi.mock('node-cron', () => ({ default: { schedule: vi.fn() } }));
vi.mock('@/services/activityService', () => ({ lastLearningAt: vi.fn() }));
vi.mock('@/services/quiz/questionOfTheDay', () => ({ getQuestionOfTheDay: vi.fn() }));
vi.mock('@/services/study/studyExams', () => ({ getStudyToday: vi.fn() }));
vi.mock('@/services/study/studyStore', () => ({ findUpcomingExams: vi.fn() }));

import prisma from '@/config/db/prisma';
import { getActiveDevices } from '@/services/deviceService';
import { sendToDevices } from '@/services/expoNotificationService';
import {
  clip,
  formatDue,
  shortAssignmentTitle,
  quizProgress,
  rankParticipants,
  newAssignmentCopy,
  dueReminderCopy,
  gradedCopy,
  reviewCopy,
  notifyNewAssignment,
  notifyAssignmentGraded,
  notifyLiveQuizResults,
  runStudyPushTick
} from '@/services/notifications/studyPushes';
import { NotificationReason } from '@/notifications/constants';
import { lastLearningAt } from '@/services/activityService';
import { getQuestionOfTheDay } from '@/services/quiz/questionOfTheDay';
import { qotdCopy, notifyChallengeTaken, challengeTakenCopy, examCountdownCopy, isExamNudgeDay } from '@/services/notifications/studyPushes';
import { getStudyToday } from '@/services/study/studyExams';
import { findUpcomingExams } from '@/services/study/studyStore';

const mp = prisma as any;
const mSend = sendToDevices as unknown as ReturnType<typeof vi.fn>;

// Friday 2026-12-18 10:00 UTC
const NOW = new Date('2026-12-18T10:00:00Z');
const H = 3_600_000;
const D = 86_400_000;

const ASSIGNMENT = {
  id: 'a1',
  userId: 'u1',
  title: 'How enzymes speed up reactions in the body',
  description: 'Explain enzymes.',
  learningObjective: null,
  courseSubject: 'Biology',
  courseName: 'Biology',
  dueDate: new Date(NOW.getTime() + 3 * D),
  estimatedMinutes: 25,
  status: 'assigned'
};

function allText(): string {
  return mSend.mock.calls.map((c) => `${c[1]} ${c[2]}`).join(' | ');
}

beforeEach(() => {
  vi.resetAllMocks();
  mp.user.findUnique.mockResolvedValue({ notificationsEnabled: true, timezone: 'UTC' });
  mp.notificationPreference.findUnique.mockResolvedValue(null);
  mp.notificationLog.findFirst.mockResolvedValue(null);
  mp.notificationLog.count.mockResolvedValue(0);
  mp.notificationLog.create.mockResolvedValue({ id: 'log1' });
  mp.notificationLog.update.mockResolvedValue({});
  mp.assignment.findUnique.mockResolvedValue(ASSIGNMENT);
  mp.assignment.findMany.mockResolvedValue([]);
  mp.assignmentSubmission.findUnique.mockResolvedValue(null);
  mp.quizResult.findFirst.mockResolvedValue(null);
  mp.quizResult.findMany.mockResolvedValue([]);
  mp.device.findMany.mockResolvedValue([]);
  (findUpcomingExams as any).mockResolvedValue([]);
  (getStudyToday as any).mockResolvedValue({ exam: null, session: null });
  (getActiveDevices as any).mockResolvedValue([{ id: 'd1', pushToken: 'ExpoPushToken[x]' }]);
  mSend.mockResolvedValue({ results: [{ success: true, providerTicketId: 't1' }] });
});

describe('helpers', () => {
  it('clips titles to 60 chars on a word boundary', () => {
    const t = clip('a'.repeat(10) + ' ' + 'word '.repeat(20));
    expect(t.length).toBeLessThanOrEqual(60);
    expect(t.endsWith('…')).toBe(true);
  });
  it('short title falls back to the learning objective then description', () => {
    expect(shortAssignmentTitle({ title: '', learningObjective: 'Balance redox equations', description: 'x' })).toBe('Balance redox equations');
    expect(shortAssignmentTitle({ title: '', description: 'Write about photosynthesis. Then more.' })).toBe('Write about photosynthesis');
    expect(shortAssignmentTitle({})).toBe('');
  });
  it('formats due day in the user timezone', () => {
    expect(formatDue(new Date(NOW.getTime() + 3 * D), NOW, 'UTC')).toBe('Monday');
    expect(formatDue(new Date(NOW.getTime() + D), NOW, 'UTC')).toBe('tomorrow');
    expect(formatDue(new Date(NOW.getTime() + 10 * D), NOW, 'UTC')).toBe('Dec 28');
    // 23:30 UTC on the 18th is already the 19th in Lagos → "tomorrow" relative to 10:00 UTC is still today there
    expect(formatDue(new Date('2026-12-18T23:30:00Z'), NOW, 'Africa/Lagos')).toBe('tomorrow');
  });
  it('quiz progress uses answered count, total and pace', () => {
    expect(quizProgress({ id: 'q', userId: 'u', topic: 't', createdAt: NOW, questions: [1, 2, 3, 4, 5, 6], totalQuestions: 10, timeSpent: 180 }))
      .toEqual({ at: 7, of: 10, remainingMin: 2 });
    expect(quizProgress({ id: 'q', userId: 'u', topic: 't', createdAt: NOW, questions: [], totalQuestions: 10 })).toBeNull();
  });
  it('ranks by score, accuracy, then finish time', () => {
    const r = rankParticipants([
      { userId: 'a', score: 5, completedAt: '2026-01-01T00:02:00Z' },
      { userId: 'b', score: 7 },
      { userId: 'c', score: 5, completedAt: '2026-01-01T00:01:00Z' }
    ]);
    expect(r.map((p) => [p.userId, p.rank])).toEqual([['b', 1], ['c', 2], ['a', 3]]);
  });
});

describe('copy is real-data only and rotates per user+day', () => {
  const vars = { subject: 'Biology', short: 'Enzymes essay', due: 'Monday', minutes: 25 };
  it('new assignment: every variant names subject, title and due day; null without data', () => {
    const seen = new Set<string>();
    for (let d = 10; d < 16; d++) {
      const c = newAssignmentCopy(vars, { userId: 'u1', localDate: `2026-12-${d}` })!;
      expect(`${c.title} ${c.body}`).toMatch(/Biology/);
      expect(`${c.title} ${c.body}`).toMatch(/Enzymes essay/);
      expect(`${c.title} ${c.body}`).toMatch(/Monday/);
      expect(`${c.title} ${c.body}`).toMatch(/25 min/);
      seen.add(c.title);
    }
    expect(seen.size).toBeGreaterThanOrEqual(2);
    expect(newAssignmentCopy({ ...vars, short: '' }, { userId: 'u1', localDate: '2026-12-18' })).toBeNull();
  });
  it('due reminder includes time left and minutes of work', () => {
    for (let d = 10; d < 13; d++) {
      const c = dueReminderCopy({ subject: 'Biology', short: 'Enzymes essay', daysLeft: 1, minutes: 25 }, { userId: 'u1', localDate: `2026-12-${d}` })!;
      const t = `${c.title} ${c.body}`;
      expect(t).toMatch(/tomorrow/i);
      expect(t).toMatch(/about 25 min of work/);
      expect(t).toMatch(/Enzymes essay/);
    }
  });
  it('graded copy carries the score and tip count', () => {
    const c = gradedCopy({ short: 'enzymes essay', scoreText: '8/10', tips: 2, perfect: false, target: '10/10' }, { userId: 'u1', localDate: '2026-12-18' })!;
    expect(`${c.title} ${c.body}`).toMatch(/8\/10/);
    expect(c.body).toMatch(/Kito left 2 tips to reach 10\/10/);
  });
  it('review copy names count, topic and minutes', () => {
    for (let d = 10; d < 13; d++) {
      const c = reviewCopy({ topic: 'Photosynthesis', missed: 4, dayOffset: 3 }, { userId: 'u1', localDate: `2026-12-${d}` })!;
      const t = `${c.title} ${c.body}`;
      expect(t).toMatch(/4/);
      expect(t).toMatch(/Photosynthesis|questions/);
      expect(t).toMatch(/4 min/);
    }
    expect(reviewCopy({ topic: 'X', missed: 0, dayOffset: 1 }, { userId: 'u', localDate: '2026-12-18' })).toBeNull();
  });
  it('never more than one emoji in any variant', () => {
    const emoji = /\p{Extended_Pictographic}/gu;
    const c = newAssignmentCopy(vars, { userId: 'u1', localDate: '2026-12-18' })!;
    expect((`${c.title}${c.body}`.match(emoji) ?? []).length).toBeLessThanOrEqual(1);
  });
});

describe('rule 1 — new assignment', () => {
  it('sends with the assignment payload and an idempotency key', async () => {
    const r = await notifyNewAssignment('a1', NOW);
    expect(r.sent).toBe(true);
    expect(mSend).toHaveBeenCalledWith(['ExpoPushToken[x]'], expect.any(String), expect.any(String), {
      type: 'assignment',
      assignmentId: 'a1',
      notificationId: 'log1'
    });
    expect(allText()).toMatch(/Biology/);
    expect(allText()).toMatch(/Monday/);
    expect(mp.notificationLog.create.mock.calls[0][0].data).toMatchObject({
      reason: NotificationReason.ASSIGNMENT_NEW,
      idempotencyKey: 'assignment_new:a1'
    });
    expect(mp.notificationLog.count).not.toHaveBeenCalled(); // transactional — no re-engagement cap
  });
  it('defers during quiet hours (default 22–08 local)', async () => {
    const r = await notifyNewAssignment('a1', new Date('2026-12-18T23:00:00Z'));
    expect(r).toMatchObject({ sent: false, skipped: 'quiet_hours' });
    expect(mSend).not.toHaveBeenCalled();
  });
  it('is idempotent', async () => {
    mp.notificationLog.findFirst.mockResolvedValue({ id: 'old' });
    expect((await notifyNewAssignment('a1', NOW)).skipped).toBe('duplicate');
  });
  it('respects the global kill-switch', async () => {
    mp.user.findUnique.mockResolvedValue({ notificationsEnabled: false, timezone: 'UTC' });
    expect((await notifyNewAssignment('a1', NOW)).skipped).toBe('disabled');
  });
  it('tick picks up an assignment deferred overnight', async () => {
    mp.assignment.findMany.mockResolvedValueOnce([ASSIGNMENT]).mockResolvedValueOnce([]);
    const stats = await runStudyPushTick(NOW);
    expect(stats.newAssignment).toBe(1);
  });
});

describe('rule 2 — due reminders', () => {
  const tickWith = (a: object, now = NOW) => {
    mp.assignment.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([a]);
    return runStudyPushTick(now);
  };
  it('sends at the 3-day stage with title, time left and minutes; keyed per stage', async () => {
    const s = await tickWith(ASSIGNMENT);
    expect(s.due).toBe(1);
    expect(allText()).toMatch(/3 days|in 3 days/);
    expect(mp.notificationLog.create.mock.calls[0][0].data.idempotencyKey).toBe('assignment_due:a1:3d');
    expect(mSend.mock.calls[0][3]).toEqual({ type: 'assignment', assignmentId: 'a1', notificationId: 'log1' });
  });
  it('skips when a submission exists', async () => {
    mp.assignmentSubmission.findUnique.mockResolvedValue({ id: 's1' });
    expect((await tickWith(ASSIGNMENT)).due).toBe(0);
  });
  it('skips days that are not a stage (2 days left)', async () => {
    expect((await tickWith({ ...ASSIGNMENT, dueDate: new Date(NOW.getTime() + 2 * D) })).due).toBe(0);
  });
  it('waits for the local morning window', async () => {
    expect((await tickWith(ASSIGNMENT, new Date('2026-12-18T06:00:00Z'))).due).toBe(0);
  });
});

describe('rule 3 — graded', () => {
  it('pushes the real score, tip count and results view', async () => {
    const r = await notifyAssignmentGraded({ assignmentId: 'a1', scoreText: '8/10', tips: 2, perfect: false, target: '10/10', now: NOW });
    expect(r.sent).toBe(true);
    expect(allText()).toMatch(/8\/10/);
    expect(allText()).toMatch(/2 tips/);
    expect(mSend.mock.calls[0][3]).toEqual({ type: 'assignment', assignmentId: 'a1', view: 'results', notificationId: 'log1' });
  });
  it('is not held by quiet hours (the learner is waiting for it)', async () => {
    const r = await notifyAssignmentGraded({ assignmentId: 'a1', scoreText: '82%', tips: 1, perfect: false, now: new Date('2026-12-18T23:00:00Z') });
    expect(r.sent).toBe(true);
  });
});

describe('rule 4 — spaced review', () => {
  const result = (daysAgo: number) => ({
    id: 'r1',
    userId: 'u1',
    topic: 'Photosynthesis',
    createdAt: new Date(NOW.getTime() - daysAgo * D),
    failedQuestionIds: ['q1', 'q2', 'q3']
  });
  const tick = (row: object, now = NOW) => {
    mp.quizResult.findMany.mockResolvedValueOnce([row]).mockResolvedValueOnce([]);
    return runStudyPushTick(now);
  };
  it.each([1, 3, 7])('sends on day +%i with the review payload', async (d) => {
    const s = await tick(result(d));
    expect(s.review).toBe(1);
    expect(allText()).toMatch(/3/);
    expect(allText()).toMatch(/3 min/);
    expect(mSend.mock.calls[0][3]).toEqual({ type: 'review', quizResultId: 'r1', topic: 'Photosynthesis', notificationId: 'log1' });
    expect(mp.notificationLog.create.mock.calls[0][0].data.idempotencyKey).toBe(`quiz_review:r1:d${d}`);
  });
  it('skips other days', async () => {
    expect((await tick(result(2))).review).toBe(0);
  });
  it('stops once the topic was reviewed (later quiz result)', async () => {
    mp.quizResult.findFirst.mockResolvedValue({ id: 'later' });
    expect((await tick(result(3))).review).toBe(0);
  });
  it('counts toward the one-per-day re-engagement cap', async () => {
    mp.notificationLog.count.mockResolvedValue(1);
    expect((await tick(result(1))).review).toBe(0);
  });
  it('waits for the learned usual hour', async () => {
    mp.notificationPreference.findUnique.mockResolvedValue({ preferredLocalHour: 18 });
    expect((await tick(result(1))).review).toBe(0);
  });
});

describe('rule 5 — live quiz results', () => {
  it('pushes each participant their rank of n with the result payload', async () => {
    const s = await notifyLiveQuizResults(
      {
        sessionCode: 'ABC',
        title: 'Cell Biology Check',
        numberOfQuestions: 10,
        participants: [
          { userId: 'u1', score: 7, resultId: 'res1' },
          { userId: 'u2', score: 10, resultId: 'res2' },
          { email: 'guest@x.com', score: 3 } // no account → skipped
        ]
      },
      NOW
    );
    expect(s).toEqual({ sent: 2, skipped: 1 });
    const u1 = mSend.mock.calls.find((c) => c[3].resultId === 'res1')!;
    expect(`${u1[1]} ${u1[2]}`).toMatch(/2 of 3/);
    expect(`${u1[1]} ${u1[2]}`).toMatch(/See what you missed/);
    expect(u1[3]).toEqual({ type: 'quiz_result', resultId: 'res1', notificationId: 'log1' });
    const u2 = mSend.mock.calls.find((c) => c[3].resultId === 'res2')!;
    expect(`${u2[1]} ${u2[2]}`).not.toMatch(/missed/);
  });
});

describe('challenge taken', () => {
  const input = { challengerId: 'u1', attemptId: 'a_1', resultId: 'res1', nickname: 'Ada', score: 7, total: 10, challengerScore: 8, topic: 'Photosynthesis' };
  it('tells the challenger who took it and both scores, opening their result', async () => {
    const r = await notifyChallengeTaken(input, new Date('2026-12-18T14:00:00Z'));
    expect(r.sent).toBe(true);
    const call = mSend.mock.calls[0]!;
    expect(call[1]).toBe('Ada took your Photosynthesis challenge');
    expect(call[2]).toBe('Ada scored 7/10 on your Photosynthesis challenge — you got 8/10');
    expect(call[3]).toEqual({ type: 'quiz_result', resultId: 'res1', notificationId: 'log1' });
    expect(mp.notificationLog.create.mock.calls[0][0].data).toMatchObject({
      reason: NotificationReason.CHALLENGE_TAKEN,
      idempotencyKey: 'challenge_attempt:a_1'
    });
  });
  it('sends nothing without a nickname or when the same attempt was already pushed', async () => {
    expect(challengeTakenCopy({ ...input, nickname: ' ' })).toBeNull();
    mp.notificationLog.findFirst.mockResolvedValue({ id: 'old' });
    expect((await notifyChallengeTaken(input, NOW)).sent).toBe(false);
    expect(mSend).not.toHaveBeenCalled();
  });
});

describe('rule 6 — unfinished quiz', () => {
  const open = (hoursAgo: number) => ({
    id: 'q9',
    userId: 'u1',
    topic: 'Quadratic equations',
    createdAt: new Date(NOW.getTime() - hoursAgo * H),
    questions: new Array(6).fill({}),
    totalQuestions: 10,
    timeSpent: 240
  });
  const tick = (row: object) => {
    mp.quizResult.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([row]);
    return runStudyPushTick(NOW);
  };
  it('sends once with question k of n and minutes left', async () => {
    const s = await tick(open(3));
    expect(s.unfinished).toBe(1);
    expect(allText()).toMatch(/question 7/);
    expect(allText()).toMatch(/of 10|4 questions left/);
    expect(allText()).toMatch(/3 min/);
    expect(mSend.mock.calls[0][3]).toEqual({ type: 'quiz', quizId: 'q9', notificationId: 'log1' });
    expect(mp.notificationLog.create.mock.calls[0][0].data.idempotencyKey).toBe('quiz_unfinished:q9');
  });
  it('skips when the quiz was finished/retaken since', async () => {
    mp.quizResult.findFirst.mockResolvedValue({ id: 'done' });
    expect((await tick(open(3))).unfinished).toBe(0);
  });
  it('skips outside the 2–24h window', async () => {
    expect((await tick(open(1))).unfinished).toBe(0);
  });
  it('respects the re-engagement cap', async () => {
    mp.notificationLog.count.mockResolvedValue(1);
    expect((await tick(open(3))).unfinished).toBe(0);
  });
});

// ─── 7. question of the day ──────────────────────────────────────────────────

describe('question of the day push', () => {
  const mLast = lastLearningAt as unknown as ReturnType<typeof vi.fn>;
  const mQ = getQuestionOfTheDay as unknown as ReturnType<typeof vi.fn>;
  const Q = {
    _id: 'u1:2026-12-18',
    date: '2026-12-18',
    topic: 'Photosynthesis',
    question: 'Which pigment absorbs most of the light used in photosynthesis?',
    options: ['Chlorophyll a', 'Carotene', 'Xanthophyll', 'Melanin'],
    correctIndex: 0,
    answeredAtMs: null
  };
  const tick = (now = NOW) => {
    mp.device.findMany.mockResolvedValue([{ userId: 'u1' }]);
    return runStudyPushTick(now);
  };
  beforeEach(() => {
    (getActiveDevices as any).mockResolvedValue([{ id: 'd1', pushToken: 'ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]' }]);
    mSend.mockResolvedValue({ results: [{ success: true, providerTicketId: 't1' }] });
    mLast.mockResolvedValue(new Date(NOW.getTime() - 2 * D));
    mQ.mockResolvedValue(Q);
  });

  it('puts the question and lettered options in the body, with the qotd category and payload', async () => {
    const s = await tick();
    expect(s.qotd).toBe(1);
    const [, title, body, data] = mSend.mock.calls[0];
    expect(title).toBe('Photosynthesis: question of the day');
    expect(body).toBe(
      'Which pigment absorbs most of the light used in photosynthesis?\nA. Chlorophyll a\nB. Carotene\nC. Xanthophyll\nD. Melanin'
    );
    expect(data).toMatchObject({ type: 'qotd', id: '2026-12-18', options: Q.options, categoryIdentifier: 'qotd' });
    expect(JSON.stringify(data)).not.toContain('correctIndex');
    const created = mp.notificationLog.create.mock.calls[0][0].data;
    expect(created.reason).toBe(NotificationReason.QUESTION_OF_THE_DAY);
    expect(created.idempotencyKey).toBe('qotd:u1:2026-12-18');
  });

  it('is skipped when the learner was already active today', async () => {
    mLast.mockResolvedValue(new Date(NOW.getTime() - H));
    expect((await tick()).qotd).toBe(0);
    expect(mQ).not.toHaveBeenCalled();
  });

  it('is skipped for dormant accounts, answered questions, and users with nothing real to ask', async () => {
    mLast.mockResolvedValue(new Date(NOW.getTime() - 45 * D));
    expect((await tick()).qotd).toBe(0);
    mLast.mockResolvedValue(new Date(NOW.getTime() - 2 * D));
    mQ.mockResolvedValue({ ...Q, answeredAtMs: 1 });
    expect((await tick()).qotd).toBe(0);
    mQ.mockResolvedValue(null);
    expect((await tick()).qotd).toBe(0);
    expect(mSend).not.toHaveBeenCalled();
  });

  it('respects the local send window, quiet hours and the quiz-reminder opt-out', async () => {
    expect((await tick(new Date('2026-12-18T06:00:00Z'))).qotd).toBe(0); // before the usual hour
    expect((await tick(new Date('2026-12-18T22:30:00Z'))).qotd).toBe(0); // night
    mp.notificationPreference.findUnique.mockResolvedValue({ quizReminders: false });
    expect((await tick()).qotd).toBe(0);
    expect(mSend).not.toHaveBeenCalled();
  });

  it('uses the user timezone for the window (10:00 UTC is 05:00 in New York)', async () => {
    mp.user.findUnique.mockResolvedValue({ notificationsEnabled: true, timezone: 'America/New_York' });
    expect((await tick()).qotd).toBe(0);
  });

  it('shares the one-per-day re-engagement cap and never repeats on the same day', async () => {
    mp.notificationLog.count.mockResolvedValue(1);
    expect((await tick()).qotd).toBe(0);
    mp.notificationLog.count.mockResolvedValue(0);
    mp.notificationLog.findFirst.mockResolvedValue({ id: 'sent-already' });
    expect((await tick()).qotd).toBe(0);
    expect(mSend).not.toHaveBeenCalled();
  });

  it('copy needs four real options', () => {
    expect(qotdCopy({ topic: 'T', question: 'Q?', options: ['a', 'b', 'c'] })).toBeNull();
    expect(qotdCopy({ topic: '', question: 'Q?', options: ['a', 'b', 'c', 'd'] })!.title).toBe('Question of the day');
  });
});

// ─── 8. exam countdown ───────────────────────────────────────────────────────

describe('exam countdown push', () => {
  const mToday = getStudyToday as unknown as ReturnType<typeof vi.fn>;
  const TODAY = {
    exam: { id: 'e1', subject: 'Chemistry', examDate: '2026-12-30', daysLeft: 12, readiness: 62 },
    session: { minutes: 25, title: 'Electrolysis', topic: 'Electrolysis', done: false, goal: { type: 'exam', examId: 'e1' } }
  };

  beforeEach(() => {
    mSend.mockResolvedValue({ results: [{ success: true, providerTicketId: 't1' }] });
    (findUpcomingExams as any).mockResolvedValue([{ _id: 'e1', userId: 'u1' }, { _id: 'e2', userId: 'u1' }]);
    mToday.mockResolvedValue(TODAY);
  });

  it('says how many days are left and what today covers, once per user', async () => {
    const s = await runStudyPushTick(NOW);
    expect(s.exam).toBe(1);
    expect(mSend).toHaveBeenCalledTimes(1);
    const [, title, body, data] = mSend.mock.calls[0];
    expect(title).toBe('Chemistry exam in 12 days');
    expect(body).toBe("Today's 25-min session covers Electrolysis.");
    expect(data).toMatchObject({ type: 'study_session', goalType: 'exam', examId: 'e1', minutes: 25 });
    const log = mp.notificationLog.create.mock.calls[0][0].data;
    expect(log).toMatchObject({ reason: NotificationReason.EXAM_COUNTDOWN, idempotencyKey: 'exam_countdown:e1:2026-12-18' });
  });

  it('is skipped once today\'s session is done, outside the usual hour, and under the daily cap', async () => {
    mToday.mockResolvedValue({ ...TODAY, session: { ...TODAY.session, done: true } });
    expect((await runStudyPushTick(NOW)).exam).toBe(0);
    mToday.mockResolvedValue(TODAY);
    expect((await runStudyPushTick(new Date('2026-12-18T06:00:00Z'))).exam).toBe(0);
    mp.notificationLog.count.mockResolvedValue(1);
    expect((await runStudyPushTick(NOW)).exam).toBe(0);
    expect(mSend).not.toHaveBeenCalled();
  });

  it('nudges daily in the last two weeks and every third day before', async () => {
    expect([0, 1, 14, 15, 16, 30].map(isExamNudgeDay)).toEqual([true, true, true, true, false, true]);
    mToday.mockResolvedValue({ ...TODAY, exam: { ...TODAY.exam, daysLeft: 16 } });
    expect((await runStudyPushTick(NOW)).exam).toBe(0);
  });

  it('copy is built only from real data', () => {
    expect(examCountdownCopy({ subject: 'Chemistry', daysLeft: 1, minutes: 25, topic: 'Acids' })).toEqual({
      title: 'Chemistry exam is tomorrow',
      body: "Today's 25-min session covers Acids."
    });
    expect(examCountdownCopy({ subject: 'Chemistry', daysLeft: 0, minutes: 10, topic: 'Chemistry' })).toEqual({
      title: 'Chemistry exam is today',
      body: "Today's 10-min session is ready."
    });
    expect(examCountdownCopy({ subject: '', daysLeft: 3, minutes: 25, topic: 'Acids' })).toBeNull();
    expect(examCountdownCopy({ subject: 'Chemistry', daysLeft: 3, minutes: 25, topic: '' })).toBeNull();
  });
});
