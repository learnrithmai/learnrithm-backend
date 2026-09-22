/**
 * bankService tests.
 *
 * Mocks prisma (default export) and asserts the contract:
 *  - getExamCatalog: entry shape, sorting, count mapping, and the 5-minute
 *    TTL cache on question counts (plus invalidation).
 *  - generateBankQuiz: canonical quiz contract (exactly the four question
 *    fields — no provenance leak), exact topic string format, count clamping,
 *    shuffle=false determinism, and 404-style NotFound for unknown slug /
 *    empty filter.
 *
 * No DB required.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/db/prisma', () => {
  const mock = {
    examBankExam: { findMany: vi.fn(), findUnique: vi.fn() },
    examBankQuestion: { groupBy: vi.fn(), findMany: vi.fn() },
  };
  return { default: mock };
});

import prisma from '@/config/db/prisma';
import {
  ExamBankNotFoundError,
  generateBankQuiz,
  getExamCatalog,
  invalidateExamBankCache,
} from '@/services/examBank/bankService';

const mp = prisma as unknown as {
  examBankExam: {
    findMany: ReturnType<typeof vi.fn>;
    findUnique: ReturnType<typeof vi.fn>;
  };
  examBankQuestion: {
    groupBy: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
  };
};

// ─── Fixtures ────────────────────────────────────────────────────────────────

const examRows = [
  {
    slug: 'gre',
    name: 'GRE',
    category: 'undergraduate',
    region: 'global',
    subjects: [
      { id: 'quant', name: 'Quantitative Reasoning' },
      { id: 'verbal', name: 'Verbal Reasoning' },
    ],
    years: ['2023', '2024'],
    isActive: true,
  },
  {
    slug: 'nysed-released',
    name: 'NY Regents',
    category: 'secondary',
    region: 'US',
    subjects: [{ id: 'algebra-1', name: 'Algebra I' }],
    years: ['2019'],
    isActive: true,
  },
];

const questionRow = (i: number, overrides: Record<string, unknown> = {}) => ({
  id: `q${i}`,
  examSlug: 'nysed-released',
  subjectId: 'algebra-1',
  year: '2019',
  language: 'en',
  question: `Question ${i}`,
  options: ['A', 'B', 'C', 'D'],
  correctAnswer: 'A',
  explanation: `Because ${i}`,
  difficulty: 'medium',
  imageUrl: null,
  sourceDataset: 'nysed-regents',
  sourceRef: `ref-${i}`,
  contentHash: `hash-${i}`,
  timesAnswered: BigInt(0),
  timesCorrect: BigInt(0),
  createdAt: new Date(),
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  invalidateExamBankCache();
  mp.examBankExam.findMany.mockResolvedValue(examRows);
  mp.examBankQuestion.groupBy.mockResolvedValue([
    { examSlug: 'gre', _count: { _all: 120 } },
    { examSlug: 'nysed-released', _count: { _all: 75 } },
  ]);
});

afterEach(() => {
  vi.useRealTimers();
});

// ─── getExamCatalog ──────────────────────────────────────────────────────────

describe('getExamCatalog', () => {
  it('returns catalog entries with the exact expected shape, sorted by name', async () => {
    const catalog = await getExamCatalog();

    expect(catalog).toHaveLength(2);
    expect(catalog.map((e) => e.slug)).toEqual(['gre', 'nysed-released']); // "GRE" < "NY Regents"
    expect(catalog[0]).toEqual({
      slug: 'gre',
      name: 'GRE',
      category: 'undergraduate',
      region: 'global',
      subjects: [
        { id: 'quant', name: 'Quantitative Reasoning' },
        { id: 'verbal', name: 'Verbal Reasoning' },
      ],
      years: ['2023', '2024'],
      questionCount: 120,
    });
    expect(Object.keys(catalog[0]).sort()).toEqual(
      ['category', 'name', 'questionCount', 'region', 'slug', 'subjects', 'years'].sort(),
    );
  });

  it('defaults questionCount to 0 for exams with no ingested questions', async () => {
    mp.examBankQuestion.groupBy.mockResolvedValue([
      { examSlug: 'gre', _count: { _all: 3 } },
    ]);
    const catalog = await getExamCatalog();
    const nysed = catalog.find((e) => e.slug === 'nysed-released')!;
    expect(nysed.questionCount).toBe(0);
  });

  it('caches question counts for 5 minutes — groupBy hit once per TTL window', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

    await getExamCatalog();
    await getExamCatalog();
    await getExamCatalog();
    expect(mp.examBankQuestion.groupBy).toHaveBeenCalledTimes(1);
    // examBankExam is NOT cached
    expect(mp.examBankExam.findMany).toHaveBeenCalledTimes(3);

    vi.advanceTimersByTime(5 * 60 * 1000 + 1);
    await getExamCatalog();
    expect(mp.examBankQuestion.groupBy).toHaveBeenCalledTimes(2);
  });

  it('invalidateExamBankCache forces a fresh count query', async () => {
    await getExamCatalog();
    await getExamCatalog();
    expect(mp.examBankQuestion.groupBy).toHaveBeenCalledTimes(1);

    invalidateExamBankCache();
    await getExamCatalog();
    expect(mp.examBankQuestion.groupBy).toHaveBeenCalledTimes(2);
  });
});

// ─── generateBankQuiz ─────────────────────────────────────────────────────────

describe('generateBankQuiz', () => {
  const activeExam = {
    slug: 'nysed-released',
    name: 'NY Regents',
    category: 'secondary',
    region: 'US',
    subjects: [{ id: 'algebra-1', name: 'Algebra I' }],
    years: ['2019'],
    isActive: true,
  };

  beforeEach(() => {
    mp.examBankExam.findUnique.mockResolvedValue(activeExam);
  });

  it('happy path: canonical contract, exact topic string, only the four question fields', async () => {
    const rows = [questionRow(1), questionRow(2), questionRow(3)];
    mp.examBankQuestion.findMany.mockResolvedValue(rows);

    const quiz = await generateBankQuiz({
      examSlug: 'nysed-released',
      subjectId: 'algebra-1',
      year: '2019',
      questionCount: 3,
      shuffle: false,
    });

    // Quiz-level shape — exactly the canonical contract.
    expect(quiz.topic).toBe('NY Regents — Algebra I (2019)');
    expect(quiz.difficulty).toBe('medium');
    expect(quiz.estimatedTimeMinutes).toBe(Math.ceil(3 * 1.5)); // 4.5 → 5
    expect(quiz.questions).toHaveLength(3);

    // Question-level shape — ONLY the four contract fields, in source order.
    for (const [i, q] of quiz.questions.entries()) {
      expect(Object.keys(q).sort()).toEqual(
        ['correctAnswer', 'explanation', 'options', 'question'].sort(),
      );
      expect(q).toEqual({
        question: `Question ${i + 1}`,
        options: ['A', 'B', 'C', 'D'],
        correctAnswer: 'A',
        explanation: `Because ${i + 1}`,
      });
    }

    // Filter passed through to prisma.
    expect(mp.examBankQuestion.findMany).toHaveBeenCalledWith({
      where: { examSlug: 'nysed-released', subjectId: 'algebra-1', year: '2019' },
    });
  });

  it('omits the subject segment when no subjectId is given', async () => {
    mp.examBankQuestion.findMany.mockResolvedValue([questionRow(1)]);
    const quiz = await generateBankQuiz({
      examSlug: 'nysed-released',
      year: '2019',
      shuffle: false,
    });
    expect(quiz.topic).toBe('NY Regents (2019)');
  });

  it('throws NotFound (Exam not found) for an unknown or inactive slug', async () => {
    mp.examBankExam.findUnique.mockResolvedValue(null);
    await expect(
      generateBankQuiz({ examSlug: 'nope' }),
    ).rejects.toBeInstanceOf(ExamBankNotFoundError);
    await expect(generateBankQuiz({ examSlug: 'nope' })).rejects.toThrow(
      'Exam not found',
    );

    mp.examBankExam.findUnique.mockResolvedValue({ ...activeExam, isActive: false });
    await expect(
      generateBankQuiz({ examSlug: 'nysed-released' }),
    ).rejects.toThrow('Exam not found');
  });

  it('throws NotFound when the filter matches zero questions', async () => {
    mp.examBankQuestion.findMany.mockResolvedValue([]);
    await expect(
      generateBankQuiz({ examSlug: 'nysed-released', year: '1800' }),
    ).rejects.toBeInstanceOf(ExamBankNotFoundError);
    await expect(
      generateBankQuiz({ examSlug: 'nysed-released', year: '1800' }),
    ).rejects.toThrow('No questions available for this exam/filter');
  });

  it('clamps questionCount above 50 down to 50', async () => {
    const rows = Array.from({ length: 80 }, (_, i) => questionRow(i));
    mp.examBankQuestion.findMany.mockResolvedValue(rows);

    const quiz = await generateBankQuiz({
      examSlug: 'nysed-released',
      questionCount: 100,
      shuffle: false,
    });
    expect(quiz.questions).toHaveLength(50);
  });

  it('returns only what is available when fewer questions exist than requested', async () => {
    mp.examBankQuestion.findMany.mockResolvedValue([questionRow(1), questionRow(2)]);
    const quiz = await generateBankQuiz({
      examSlug: 'nysed-released',
      questionCount: 10,
      shuffle: false,
    });
    expect(quiz.questions).toHaveLength(2);
    expect(quiz.estimatedTimeMinutes).toBe(3); // ceil(2 * 1.5)
  });

  it('shuffle=false is deterministic — same input order across calls', async () => {
    const rows = Array.from({ length: 10 }, (_, i) => questionRow(i));
    mp.examBankQuestion.findMany.mockResolvedValue(rows);

    const a = await generateBankQuiz({
      examSlug: 'nysed-released',
      questionCount: 10,
      shuffle: false,
    });
    const b = await generateBankQuiz({
      examSlug: 'nysed-released',
      questionCount: 10,
      shuffle: false,
    });

    expect(a.questions.map((q) => q.question)).toEqual(
      rows.map((r) => r.question),
    );
    expect(a).toEqual(b);
  });

  it('shuffle=true still returns the requested count from the source set', async () => {
    const rows = Array.from({ length: 12 }, (_, i) => questionRow(i));
    mp.examBankQuestion.findMany.mockResolvedValue(rows);

    const quiz = await generateBankQuiz({
      examSlug: 'nysed-released',
      questionCount: 5,
      shuffle: true,
    });
    const sourceQuestions = new Set(rows.map((r) => r.question));
    expect(quiz.questions).toHaveLength(5);
    for (const q of quiz.questions) {
      expect(sourceQuestions.has(q.question)).toBe(true);
    }
  });
});
