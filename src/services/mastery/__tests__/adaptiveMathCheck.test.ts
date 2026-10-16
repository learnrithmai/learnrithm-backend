import { describe, it, expect } from 'vitest';
import { findArithmeticErrors } from '../adaptiveMathCheck';
import type { GeneratedAdaptiveAssignment } from '../adaptiveTypes';

function makeAssignment(questions: Array<Record<string, unknown>>): GeneratedAdaptiveAssignment {
  return {
    title: 't',
    description: 'd',
    learningObjective: 'o',
    estimatedMinutes: 10,
    questions: questions as unknown as GeneratedAdaptiveAssignment['questions'],
  } as GeneratedAdaptiveAssignment;
}

const q = (prompt: string, correctAnswer: string, type = 'numeric') => ({
  type,
  prompt,
  correctAnswer,
  points: 1,
  difficulty: 'foundation',
  explanation: 'e',
});

describe('adaptiveMathCheck — real GLM probe failures (2026-10-16)', () => {
  it('catches 2/5 + 1/10 = 3/10 (real GLM error, expected 1/2)', () => {
    const a = makeAssignment([q('Calculate the sum: 2/5 + 1/10', '3/10')]);
    expect(findArithmeticErrors(a)).toHaveLength(1);
    expect(findArithmeticErrors(a)[0].expected).toBe('1/2');
  });

  it('catches 1/3 + 2/9 = 3/6 phrased with "and" (real GLM error, expected 5/9)', () => {
    const a = makeAssignment([q('Find the sum of 1/3 and 2/9.', '3/6')]);
    expect(findArithmeticErrors(a)).toHaveLength(1);
    expect(findArithmeticErrors(a)[0].expected).toBe('5/9');
  });

  it('passes correct different-denominator addition', () => {
    const a = makeAssignment([q('Calculate: 5/6 - 1/2. Simplify your answer.', '1/3')]);
    expect(findArithmeticErrors(a)).toHaveLength(0);
  });
});

describe('adaptiveMathCheck — correct answers pass', () => {
  it('unreduced correct answer 2/8 for 3/8 - 1/8', () => {
    const a = makeAssignment([q('What is the result of 3/8 - 1/8?', '2/8')]);
    expect(findArithmeticErrors(a)).toHaveLength(0);
  });

  it('decimal answer 0.7 for 2/5 + 3/10', () => {
    const a = makeAssignment([q('Calculate 2/5 + 3/10. Enter the answer as a decimal.', '0.7')]);
    expect(findArithmeticErrors(a)).toHaveLength(0);
  });

  it('negative results handled', () => {
    const a = makeAssignment([q('Calculate: 1/4 - 3/4', '-1/2')]);
    expect(findArithmeticErrors(a)).toHaveLength(0);
  });
});

describe('adaptiveMathCheck — prompts that mention expressions but ask about something else', () => {
  it('skips common-denominator questions (real GLM Q: answer 12 for LCD of 2/3 - 3/4)', () => {
    const a = makeAssignment([q('Find the common denominator to solve 2/3 - 3/4.', '12')]);
    expect(findArithmeticErrors(a)).toHaveLength(0);
  });

  it('skips "first step" questions', () => {
    const a = makeAssignment([q('What is the first step to add 1/3 + 1/4?', 'Find the least common multiple', 'mcq')]);
    expect(findArithmeticErrors(a)).toHaveLength(0);
  });

  it('skips equivalent-fraction questions', () => {
    const a = makeAssignment([q('Which fraction is equivalent to 1/3?', '2/6', 'mcq')]);
    expect(findArithmeticErrors(a)).toHaveLength(0);
  });

  it('skips word problems and unparseable prompts', () => {
    const a = makeAssignment([q('Mary ate 1/2 of a pizza and John ate 1/4. How much did they eat together?', '3/4')]);
    expect(findArithmeticErrors(a)).toHaveLength(0);
  });
});

describe('adaptiveMathCheck — end-to-end GLM run reproduction', () => {
  it('flags exactly the 1 wrong question from the 3-run probe set', () => {
    const a = makeAssignment([
      q('What is the common denominator for 1/4 and 1/6?', '12'),
      q('What is 1/4 + 3/8?', '5/8'),
      q('What is 2/5 - 1/5?', '1/5'),
      q('Find the common denominator to solve 2/3 - 3/4.', '12'),
      q('Find the sum of 1/3 and 2/9.', '3/6'), // the wrong one
    ]);
    const errors = findArithmeticErrors(a);
    expect(errors).toHaveLength(1);
    expect(errors[0].expected).toBe('5/9');
  });
});
