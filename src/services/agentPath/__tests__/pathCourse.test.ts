import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/db/prisma', () => {
  const mock = {
    user: { findUnique: vi.fn() },
    generatedQuiz: { findFirst: vi.fn() },
    course: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
    agentPathCourse: { findUnique: vi.fn(), upsert: vi.fn(), update: vi.fn() },
    agentDecisionLog: { create: vi.fn(), findFirst: vi.fn() },
  };
  return { default: mock };
});

import prisma from '@/config/db/prisma';
import {
  appendDecisionLog,
  carryOverCompletion,
  createPathCourse,
  getAgentPathRecord,
  getDecisionLog,
  getPathCourse,
  rebuildPathContent,
  setPathStatus,
} from '@/services/agentPath/pathCourse';

const mp = prisma as unknown as {
  user: { findUnique: ReturnType<typeof vi.fn> };
  generatedQuiz: { findFirst: ReturnType<typeof vi.fn> };
  course: { findUnique: ReturnType<typeof vi.fn>; create: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> };
  agentPathCourse: { findUnique: ReturnType<typeof vi.fn>; upsert: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> };
  agentDecisionLog: { create: ReturnType<typeof vi.fn>; findFirst: ReturnType<typeof vi.fn> };
};

const WEEK = 7 * 24 * 60 * 60 * 1000;

// resetAllMocks (not clearAllMocks): call-history-only clearing lets a
// previous test's mockRejectedValue/mockResolvedValue leak into the next one.
beforeEach(() => vi.resetAllMocks());

describe('getPathCourse', () => {
  it('returns the mapped course id with parsed content', async () => {
    const sections = [{ title: 'Fractions basics', subtopics: [{ title: 'What is a half', done: false }] }];
    mp.agentPathCourse.findUnique.mockResolvedValue({ userId: 'u1', courseId: 'course-1', status: 'active' });
    mp.course.findUnique.mockResolvedValue({ id: 'course-1', content: JSON.stringify({ sections }) });

    const res = await getPathCourse('u1');
    expect(res).toEqual({ courseId: 'course-1', content: { sections } });
    expect(mp.course.findUnique).toHaveBeenCalledWith({ where: { id: 'course-1' } });
  });

  it('returns null when the student has no AgentPathCourse mapping', async () => {
    mp.agentPathCourse.findUnique.mockResolvedValue(null);
    expect(await getPathCourse('u1')).toBeNull();
    expect(mp.course.findUnique).not.toHaveBeenCalled();
  });

  it('returns null when the mapped course row no longer exists', async () => {
    mp.agentPathCourse.findUnique.mockResolvedValue({ userId: 'u1', courseId: 'gone' });
    mp.course.findUnique.mockResolvedValue(null);
    expect(await getPathCourse('u1')).toBeNull();
  });

  it('returns null (fail-safe) when the stored content is not valid JSON', async () => {
    mp.agentPathCourse.findUnique.mockResolvedValue({ userId: 'u1', courseId: 'course-1' });
    mp.course.findUnique.mockResolvedValue({ id: 'course-1', content: 'not json' });
    expect(await getPathCourse('u1')).toBeNull();
  });
});

describe('createPathCourse', () => {
  const sections = [{ title: 'Fractions basics', subtopics: [{ title: 'What is a half', done: false }] }];

  it('creates a REGULAR Course row flagged isAgentPath with the student email, sections JSON and level-derived difficulty', async () => {
    mp.user.findUnique.mockResolvedValue({ email: 'chidi@example.com' });
    mp.generatedQuiz.findFirst.mockResolvedValue({ educationLevel: 'Junior Secondary' });
    mp.course.create.mockResolvedValue({ id: 'course-abc' });
    mp.agentPathCourse.findUnique.mockResolvedValue(null);
    mp.agentPathCourse.upsert.mockResolvedValue({});

    const id = await createPathCourse('u1', { title: 'Fractions', subject: 'Mathematics', sections });
    expect(id).toBe('course-abc');

    const data = mp.course.create.mock.calls[0][0].data;
    expect(data.isAgentPath).toBe(true);
    expect(data.userEmail).toBe('chidi@example.com');
    expect(data.title).toBe('Fractions');
    expect(data.mainTopic).toBe('Mathematics');
    expect(JSON.parse(data.content)).toEqual({ sections });
    expect(data.difficulty).toBe('easy'); // "Junior Secondary" → beginner bucket
    expect(data.completed).toBe(false);
    expect(data.progress).toBe(BigInt(0));
    // the other normal fields a course list needs
    expect(data.contentType).toBe('json');
    expect(data.isFinalTopic).toBe(false);
  });

  it('derives difficulty from the student education level (beginner/advanced/unknown)', async () => {
    mp.agentPathCourse.findUnique.mockResolvedValue(null);
    mp.agentPathCourse.upsert.mockResolvedValue({});
    mp.user.findUnique.mockResolvedValue({ email: 'a@x.com' });

    mp.generatedQuiz.findFirst.mockResolvedValue({ educationLevel: 'beginner' });
    mp.course.create.mockResolvedValue({ id: 'c1' });
    await createPathCourse('u1', { title: 'T', subject: 'S', sections });
    expect(mp.course.create.mock.calls[0][0].data.difficulty).toBe('easy');

    mp.generatedQuiz.findFirst.mockResolvedValue({ educationLevel: 'Advanced Level' });
    mp.course.create.mockClear();
    mp.course.create.mockResolvedValue({ id: 'c2' });
    await createPathCourse('u1', { title: 'T', subject: 'S', sections });
    expect(mp.course.create.mock.calls[0][0].data.difficulty).toBe('hard');

    mp.generatedQuiz.findFirst.mockResolvedValue(null);
    mp.course.create.mockClear();
    mp.course.create.mockResolvedValue({ id: 'c3' });
    await createPathCourse('u1', { title: 'T', subject: 'S', sections });
    expect(mp.course.create.mock.calls[0][0].data.difficulty).toBe('medium');
  });

  it('throws when the user cannot be found (cannot fill userEmail)', async () => {
    mp.user.findUnique.mockResolvedValue(null);
    await expect(createPathCourse('u1', { title: 'T', subject: 'S', sections })).rejects.toThrow(/u1/);
    expect(mp.course.create).not.toHaveBeenCalled();
  });

  it('creates the AgentPathCourse mapping pointing at the new row', async () => {
    mp.user.findUnique.mockResolvedValue({ email: 'chidi@example.com' });
    mp.generatedQuiz.findFirst.mockResolvedValue(null);
    mp.course.create.mockResolvedValue({ id: 'course-abc' });
    mp.agentPathCourse.findUnique.mockResolvedValue(null);
    mp.agentPathCourse.upsert.mockResolvedValue({});

    await createPathCourse('u1', { title: 'Fractions', subject: 'Mathematics', sections });
    expect(mp.agentPathCourse.upsert).toHaveBeenCalledWith({
      where: { userId: 'u1' },
      create: { userId: 'u1', courseId: 'course-abc', status: 'active' },
      update: { courseId: 'course-abc' },
    });
  });

  it('reuses an existing mapping (one per user) and unflags the previously-pointed course', async () => {
    mp.user.findUnique.mockResolvedValue({ email: 'chidi@example.com' });
    mp.generatedQuiz.findFirst.mockResolvedValue(null);
    mp.course.create.mockResolvedValue({ id: 'course-new' });
    mp.agentPathCourse.findUnique.mockResolvedValue({ userId: 'u1', courseId: 'course-old', status: 'active' });
    mp.agentPathCourse.upsert.mockResolvedValue({});

    const id = await createPathCourse('u1', { title: 'Fractions', subject: 'Mathematics', sections });
    expect(id).toBe('course-new');
    // exactly one flagged row per student: the old row loses its marker
    expect(mp.course.update).toHaveBeenCalledWith({ where: { id: 'course-old' }, data: { isAgentPath: false } });
    expect(mp.agentPathCourse.upsert).toHaveBeenCalledWith({
      where: { userId: 'u1' },
      create: { userId: 'u1', courseId: 'course-new', status: 'active' },
      update: { courseId: 'course-new' },
    });
  });

  it('survives the old course having been deleted while re-pointing the mapping', async () => {
    mp.user.findUnique.mockResolvedValue({ email: 'chidi@example.com' });
    mp.generatedQuiz.findFirst.mockResolvedValue(null);
    mp.course.create.mockResolvedValue({ id: 'course-new' });
    mp.agentPathCourse.findUnique.mockResolvedValue({ userId: 'u1', courseId: 'course-old' });
    mp.agentPathCourse.upsert.mockResolvedValue({});
    mp.course.update.mockRejectedValue(new Error('P2025: record not found'));

    await expect(createPathCourse('u1', { title: 'T', subject: 'S', sections })).resolves.toBe('course-new');
    expect(mp.agentPathCourse.upsert).toHaveBeenCalledTimes(1);
  });
});

describe('rebuildPathContent', () => {
  it('replaces only the content JSON on the mapped course', async () => {
    const sections = [{ title: 'New week', subtopics: [{ title: 'Fresh lesson', done: false }] }];
    mp.agentPathCourse.findUnique.mockResolvedValue({ userId: 'u1', courseId: 'course-1' });

    await rebuildPathContent('u1', sections);

    expect(mp.course.update).toHaveBeenCalledTimes(1);
    const call = mp.course.update.mock.calls[0][0];
    expect(call.where).toEqual({ id: 'course-1' });
    expect(JSON.parse(call.data.content)).toEqual({ sections });
    // progress fields are NOT touched — carry-over happens inside sections
    expect(call.data).not.toHaveProperty('progress');
    expect(call.data).not.toHaveProperty('completed');
  });

  it('throws when the student has no Path course yet', async () => {
    mp.agentPathCourse.findUnique.mockResolvedValue(null);
    await expect(rebuildPathContent('u1', [])).rejects.toThrow(/u1/);
    expect(mp.course.update).not.toHaveBeenCalled();
  });
});

describe('carryOverCompletion (pure)', () => {
  it('copies done:true from old subtopics onto new subtopics with the same normalized title', () => {
    const oldSections = [
      { title: 'Old section', subtopics: [{ title: '  What Is a Half ', done: true }, { title: 'Improper fractions', done: false }] },
    ];
    const newSections = [
      { title: 'Rebuilt section', subtopics: [{ title: 'what is a half', done: false }, { title: 'Brand new lesson', done: false }] },
    ];
    const out = carryOverCompletion(oldSections, newSections) as {
      subtopics: { title: string; done: boolean }[];
    }[];
    expect(out[0].subtopics[0]).toMatchObject({ title: 'what is a half', done: true });
    // new lessons start uncompleted
    expect(out[0].subtopics[1].done).toBe(false);
  });

  it('treats a legacy `completed: true` flag as completion evidence too', () => {
    const out = carryOverCompletion(
      [{ subtopics: [{ title: 'X', completed: true }] }],
      [{ subtopics: [{ title: 'x', done: false }] }],
    ) as { subtopics: { done: boolean }[] }[];
    expect(out[0].subtopics[0].done).toBe(true);
  });

  it('matches across sections — a lesson moved between sections keeps its completion', () => {
    const oldSections = [
      { title: 'A', subtopics: [{ title: 'Lesson one', done: true }] },
      { title: 'B', subtopics: [{ title: 'Lesson two', done: false }] },
    ];
    const newSections = [
      { title: 'Everything shuffled', subtopics: [{ title: 'Lesson two', done: false }, { title: 'Lesson one', done: false }] },
    ];
    const out = carryOverCompletion(oldSections, newSections) as { subtopics: { done: boolean }[] }[];
    expect(out[0].subtopics[0].done).toBe(false); // was never completed
    expect(out[0].subtopics[1].done).toBe(true); // completed last week, moved sections
  });

  it('does not mutate its inputs', () => {
    const oldSections = [{ subtopics: [{ title: 'A', done: true }] }];
    const newSections = [{ subtopics: [{ title: 'a', done: false }] }];
    carryOverCompletion(oldSections, newSections);
    expect(oldSections[0].subtopics[0].done).toBe(true);
    expect(newSections[0].subtopics[0].done).toBe(false);
  });

  it('mirrors the input shape ({sections:[…]} doc or bare legacy array)', () => {
    const doc = { sections: [{ subtopics: [] }] };
    expect(carryOverCompletion(doc, doc)).toEqual({ sections: [{ subtopics: [] }] });
    const arr = [{ subtopics: [] }];
    expect(Array.isArray(carryOverCompletion(arr, arr))).toBe(true);
  });

  it('passes through unrecognised shapes untouched (fail-safe)', () => {
    expect(carryOverCompletion(null, 'weird')).toBe('weird');
    expect(carryOverCompletion(undefined, { noSectionsHere: true })).toEqual({ noSectionsHere: true });
  });

  it('preserves everything else on the rebuilt subtopics (theory, quizRequired…)', () => {
    const out = carryOverCompletion(
      [{ subtopics: [{ title: 'A', done: true }] }],
      [{ subtopics: [{ title: 'a', done: false, theory: 'long text', quizRequired: true, youtube: 'vid' }] }],
    ) as { subtopics: Record<string, unknown>[] }[];
    expect(out[0].subtopics[0]).toEqual({
      title: 'a',
      done: true,
      theory: 'long text',
      quizRequired: true,
      youtube: 'vid',
    });
  });
});

describe('getDecisionLog / appendDecisionLog', () => {
  it('appends an audit row with every contract field', async () => {
    mp.agentDecisionLog.create.mockResolvedValue({});
    const weekOf = new Date('2026-10-05T17:00:00.000Z');
    const entry = {
      userId: 'u1',
      weekOf,
      diagnosis: 'Multiplication is solid; word problems rush to answer.',
      planJson: { actions: [{ type: 'add_lesson', topic: 'Fractions' }] },
      model: 'gpt-x',
      actionsApplied: [{ type: 'add_lesson' }],
      outcomeNote: null,
    };
    await appendDecisionLog(entry);
    expect(mp.agentDecisionLog.create).toHaveBeenCalledWith({ data: entry });
  });

  it('reads the latest decision log inside the weekOf window', async () => {
    mp.agentDecisionLog.findFirst.mockResolvedValue({ id: 'log-1' });
    const weekOf = new Date('2026-10-05T00:00:00.000Z');
    const res = await getDecisionLog('u1', weekOf);
    expect(res).toEqual({ id: 'log-1' });
    expect(mp.agentDecisionLog.findFirst).toHaveBeenCalledWith({
      where: { userId: 'u1', weekOf: { gte: weekOf, lt: new Date(weekOf.getTime() + WEEK) } },
      orderBy: { weekOf: 'desc' },
    });
  });

  it('returns null when no decision was logged that week', async () => {
    mp.agentDecisionLog.findFirst.mockResolvedValue(null);
    expect(await getDecisionLog('u1', new Date())).toBeNull();
  });
});

describe('setPathStatus / getAgentPathRecord', () => {
  it('writes the status onto the mapping row', async () => {
    mp.agentPathCourse.update.mockResolvedValue({});
    await setPathStatus('u1', 'dismissed');
    expect(mp.agentPathCourse.update).toHaveBeenCalledWith({ where: { userId: 'u1' }, data: { status: 'dismissed' } });
  });

  it('accepts all three statuses', async () => {
    mp.agentPathCourse.update.mockResolvedValue({});
    for (const status of ['active', 'paused', 'dismissed'] as const) {
      await setPathStatus('u1', status);
    }
    expect(mp.agentPathCourse.update).toHaveBeenCalledTimes(3);
  });

  it('getAgentPathRecord returns the mapping row or null', async () => {
    mp.agentPathCourse.findUnique.mockResolvedValue({ userId: 'u1', courseId: 'c1', status: 'active', examDate: null });
    expect(await getAgentPathRecord('u1')).toEqual({ userId: 'u1', courseId: 'c1', status: 'active', examDate: null });
    mp.agentPathCourse.findUnique.mockResolvedValue(null);
    expect(await getAgentPathRecord('u1')).toBeNull();
    expect(mp.agentPathCourse.findUnique).toHaveBeenCalledWith({ where: { userId: 'u1' } });
  });
});
