import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/services/openai/openaiService', () => ({ default: { generateQuiz: vi.fn(), chatCompletion: vi.fn() } }));

import openaiService from '@/services/openai/openaiService';
import {
  LESSON_SHAPE,
  buildStudyPack,
  checkAnswers,
  parseSection,
  remapOptionLetters,
  shuffleQuestion,
  shuffleQuestions,
  validateQuestion,
  validateQuestions
} from '@/services/study/studyContent';
import { fakeAi } from './fakeAi';

const mChat = (openaiService as any).chatCompletion as ReturnType<typeof vi.fn>;

/** Deterministic generator so shuffles are repeatable. */
function seeded(seed = 7) {
  let x = seed;
  return () => {
    x = (x * 1103515245 + 12345) % 2147483648;
    return x / 2147483648;
  };
}

const raw = (over: Record<string, unknown> = {}) => ({
  question: 'Which organelle releases most of the energy a cell uses?',
  options: ['Nucleus', 'Mitochondrion', 'Ribosome', 'Golgi body'],
  correctAnswer: 'Mitochondrion',
  explanation: 'Aerobic respiration happens in the mitochondrion.',
  whyWrong: [
    { option: 'Nucleus', reason: 'It stores DNA.' },
    { option: 'Ribosome', reason: 'It builds proteins.' },
    { option: 'Golgi body', reason: 'It packages proteins.' }
  ],
  ...over
});

beforeEach(() => vi.resetAllMocks());

describe('validation', () => {
  it('accepts a well-formed question and lines the wrong-option reasons up with the options', () => {
    const v = validateQuestion(raw());
    expect(v).toEqual({
      question: {
        id: '',
        question: 'Which organelle releases most of the energy a cell uses?',
        options: ['Nucleus', 'Mitochondrion', 'Ribosome', 'Golgi body'],
        correctIndex: 1,
        explanation: 'Aerobic respiration happens in the mitochondrion.',
        optionNotes: ['It stores DNA.', '', 'It builds proteins.', 'It packages proteins.']
      }
    });
  });

  it('accepts a letter key and strips letter labels from the options', () => {
    const v = validateQuestion(raw({ options: ['A) Nucleus', 'B) Mitochondrion', 'C) Ribosome', 'D) Golgi body'], correctAnswer: 'B', whyWrong: { A: 'It stores DNA.' } }));
    expect('question' in v && v.question).toMatchObject({ options: ['Nucleus', 'Mitochondrion', 'Ribosome', 'Golgi body'], correctIndex: 1, optionNotes: ['It stores DNA.', '', '', ''] });
  });

  it('rejects the failures seen in review', () => {
    const rejected = (over: Record<string, unknown>) => (validateQuestion(raw(over)) as { rejected: string }).rejected;
    expect(rejected({ question: '' })).toBe('malformed');
    expect(rejected({ options: ['Nucleus', 'Mitochondrion', 'Ribosome'] })).toBe('malformed');
    // a statement that already contains its answer
    expect(rejected({ question: 'Enzymes speed up reactions by lowering the energy needed to start them.' })).toBe('not_a_question');
    // the keyed answer is not one of the options
    expect(rejected({ correctAnswer: 'Chloroplast' })).toBe('answer_not_in_options');
    expect(rejected({ correctAnswer: undefined })).toBe('answer_not_in_options');
    // the same option twice, differing only in case, article or punctuation
    expect(rejected({ options: ['The nucleus', 'Mitochondrion', 'nucleus.', 'Golgi body'] })).toBe('duplicate_options');
    expect(rejected({ options: ['Nucleus', 'Mitochondrion', 'Ribosome', 'All of the above'] })).toBe('catch_all_option');
    expect(rejected({ options: ['Nucleus', 'Mitochondrion', 'Ribosome', 'Both A and B'] })).toBe('catch_all_option');
    // the explanation argues for a different option than the key
    expect(rejected({ explanation: 'The correct answer is Ribosome, where respiration happens.' })).toBe('explanation_contradicts_key');
    expect(rejected({ explanation: 'Ribosome is correct because it releases energy.' })).toBe('explanation_contradicts_key');
    // the writer explained why its own keyed option is wrong
    expect(rejected({ whyWrong: [{ option: 'Mitochondrion', reason: 'It does not release energy.' }] })).toBe('wrong_reason_for_key');
  });

  it('accepts completion stems, and says things plainly instead of "the lesson states"', () => {
    expect('question' in validateQuestion(raw({ question: 'The organelle that releases most energy is the ____' }))).toBe(true);
    expect('question' in validateQuestion(raw({ question: 'Complete the sentence: respiration happens in the' + ':' }))).toBe(true);
    const v = validateQuestion(
      raw({ explanation: 'The lesson states that aerobic respiration happens in the mitochondrion.', whyWrong: [{ option: 'Nucleus', reason: 'According to the material, it stores DNA.' }] })
    ) as { question: any };
    expect(v.question.explanation).toBe('Aerobic respiration happens in the mitochondrion.');
    expect(v.question.optionNotes[0]).toBe('It stores DNA.');
  });

  it('does not mistake an explanation that mentions other options for a contradiction', () => {
    const v = validateQuestion(raw({ explanation: 'The mitochondrion is correct; the ribosome only builds proteins and the nucleus stores DNA.' }));
    expect('question' in v).toBe(true);
  });

  it('drops repeats and reports what it rejected', () => {
    const seen = new Set<string>(['already asked?']);
    const out = validateQuestions([raw(), raw(), raw({ question: 'Already asked?' }), raw({ question: 'Another one here?', correctAnswer: 'Nope' }), null], seen);
    expect(out.questions).toHaveLength(1);
    expect(out.rejected).toEqual(['answer_not_in_options', 'malformed']);
    expect(validateQuestions('nonsense').questions).toEqual([]);
  });
});

describe('shuffle', () => {
  const q = (validateQuestion(raw()) as { question: any }).question;

  it('moves the key and the per-option reasons with the options', () => {
    for (let target = 0; target < 4; target++) {
      const s = shuffleQuestion(q, seeded(target + 1), target);
      expect(s.correctIndex).toBe(target);
      expect(s.options[target]).toBe('Mitochondrion');
      expect([...s.options].sort()).toEqual([...q.options].sort());
      s.options.forEach((o: string, i: number) => expect(s.optionNotes[i]).toBe(q.optionNotes[q.options.indexOf(o)]));
    }
  });

  it('rewrites option letters in the explanation when the options move', () => {
    // to[old] = new: A→C, B→A, C→D, D→B
    const to = [2, 0, 3, 1];
    expect(remapOptionLetters('Option B is right; (A) and option C are not. A cell needs energy.', to)).toBe('Option A is right; (C) and option D are not. A cell needs energy.');
    expect(remapOptionLetters('B is correct, D is wrong.', to)).toBe('A is correct, B is wrong.');
    const lettered = { ...q, explanation: 'Option B is correct because respiration happens there.', optionNotes: undefined };
    const s = shuffleQuestion(lettered, seeded(3), 3);
    expect(s.explanation).toBe('Option D is correct because respiration happens there.');
  });

  it('spreads the correct answer evenly: 16 questions all keyed on A end up 4 on each letter', () => {
    const allA = Array.from({ length: 16 }, (_, i) => ({ id: `q${i}`, question: `Q${i}?`, options: ['right', 'w1', 'w2', 'w3'], correctIndex: 0, explanation: '' }));
    const out = shuffleQuestions(allA, seeded(11));
    expect([0, 1, 2, 3].map((i) => out.filter((x) => x.correctIndex === i).length)).toEqual([4, 4, 4, 4]);
    for (const x of out) expect(x.options[x.correctIndex]).toBe('right');
    // and never with the wrong options left in their original order every time
    expect(new Set(out.map((x) => x.options.join('|'))).size).toBeGreaterThan(8);
  });
});

describe('lesson and pack', () => {
  it('keeps a section only when it teaches at least two distinct facts', () => {
    const seen = new Set<string>();
    expect(parseSection({ keyPoints: ['Enzymes are biological catalysts made of protein.', 'enzymes are biological catalysts made of protein', 'Each enzyme has an active site.'], body: ' A paragraph. ' }, 'Enzymes', 4, seen)).toEqual({
      title: 'Enzymes',
      body: 'A paragraph.',
      keyPoints: ['Enzymes are biological catalysts made of protein.', 'Each enzyme has an active site.']
    });
    // a fact another section already taught does not count twice
    expect(parseSection({ keyPoints: ['Each enzyme has an active site.', 'Short'] }, 'Again', 4, seen)).toBeNull();
    expect(parseSection(null, 'x', 4)).toBeNull();
  });

  it('builds a lesson sized to the session and questions tied to its facts, in four steps', async () => {
    const ai = fakeAi();
    mChat.mockImplementation(ai.chat as any);
    const pack = await buildStudyPack({ topic: 'Enzymes', subject: 'Biology', minutes: 25, questions: 9, rng: seeded(5) });
    const [sections, facts] = LESSON_SHAPE[25];
    expect(pack!.lesson!.sections).toHaveLength(sections);
    expect(pack!.lesson!.sections.every((s) => s.keyPoints.length === facts && s.body)).toBe(true);
    expect(pack!.questions).toHaveLength(11);
    expect(pack!.stats).toMatchObject({ written: 11, rejected: [], disputed: 0, checked: true });
    expect(ai.calls.map((c) => c.step)).toEqual(['outline', 'section', 'section', 'section', ...Array(6).fill('questions'), 'check']);
    // the check sees the shuffled options, not the order the writer chose
    expect(ai.calls[ai.calls.length - 1].prompt).toMatch(/Q1\. Question \d+ about the lesson\?\n {2}0: /);
  });

  it('skips the answer check when the time budget is spent, and survives a failed check', async () => {
    const ai = fakeAi();
    mChat.mockImplementation(ai.chat as any);
    let t = 0;
    // every look at the clock costs 6 seconds
    const slow = await buildStudyPack({ topic: 'Enzymes', minutes: 10, questions: 6, now: () => (t += 6000) });
    expect(slow!.stats.checked).toBe(false);
    expect(ai.count('check')).toBe(0);
    expect(slow!.questions).toHaveLength(8);

    mChat.mockImplementation(fakeAi({ fail: ['check'] }).chat as any);
    const unchecked = await buildStudyPack({ topic: 'Enzymes', minutes: 10, questions: 6 });
    expect(unchecked!.stats.checked).toBe(false);
    expect(unchecked!.questions).toHaveLength(8);
  });

  it('asks again for a batch the provider refused', async () => {
    const ai = fakeAi();
    let refused = false;
    mChat.mockImplementation(async (messages: any) => {
      if (!refused && /^Write \d+ multiple-choice/.test(messages[1].content)) {
        refused = true;
        throw new Error('429 busy');
      }
      return ai.chat(messages);
    });
    const pack = await buildStudyPack({ topic: 'Enzymes', minutes: 10, questions: 6 });
    expect(pack!.questions).toHaveLength(8);
  });

  it('returns null when no lesson could be written', async () => {
    mChat.mockImplementation(fakeAi({ fail: ['outline'] }).chat as any);
    expect(await buildStudyPack({ topic: 'Enzymes', minutes: 10, questions: 6 })).toBeNull();
    mChat.mockImplementation(fakeAi({ fail: ['section'] }).chat as any);
    expect(await buildStudyPack({ topic: 'Enzymes', minutes: 10, questions: 6 })).toBeNull();
  });

  it('the answer check returns null rather than guessing when the reply is unusable', async () => {
    const question = (validateQuestion(raw()) as { question: any }).question;
    mChat.mockResolvedValue({ content: JSON.stringify({ answers: [1, 2] }) });
    expect(await checkAnswers({ facts: ['f'], topic: 't' }, [question], 1000)).toBeNull();
    mChat.mockResolvedValue({ content: JSON.stringify({ answers: [1] }) });
    expect(await checkAnswers({ facts: ['f'], topic: 't' }, [question], 1000)).toEqual([1]);
    mChat.mockRejectedValue(new Error('timeout'));
    expect(await checkAnswers({ facts: ['f'], topic: 't' }, [question], 1000)).toBeNull();
  });
});
