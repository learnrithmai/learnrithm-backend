/**
 * A stand-in for openaiService.chatCompletion that answers the study prompts
 * (lesson titles, lesson sections, question batches, answer check, syllabus) with
 * well-formed content. The correct option of every question it writes starts
 * with "Right", so tests know the key whatever the shuffle did.
 */
export interface FakeAiOptions {
  /** Fail these steps (the call rejects). */
  fail?: Array<'outline' | 'section' | 'questions' | 'check' | 'syllabus'>;
  /** Question numbers (1-based, in writing order) the answer check should disagree with. */
  dispute?: number[];
  /** Raw questions to return instead of the generated ones, per batch call. */
  questions?: (n: number, prompt: string) => unknown[];
  syllabus?: string[];
}

export function fakeAi(opts: FakeAiOptions = {}) {
  let counter = 0;
  const calls: Array<{ step: string; prompt: string }> = [];
  const step = (prompt: string) =>
    prompt.startsWith('Plan a short lesson')
      ? 'outline'
      : prompt.startsWith('Write section')
        ? 'section'
        : /^Write \d+ multiple-choice/.test(prompt)
          ? 'questions'
          : prompt.startsWith('Answer these multiple-choice')
            ? 'check'
            : prompt.includes('most important subtopics')
              ? 'syllabus'
              : 'other';

  const chat = async (messages: Array<{ role: string; content: string }>) => {
    const prompt = messages[messages.length - 1].content;
    const s = step(prompt);
    calls.push({ step: s, prompt });
    if (opts.fail?.includes(s as never)) throw new Error(`${s} down`);
    if (s === 'outline') {
      const sections = Number(prompt.match(/exactly (\d+) section titles/)?.[1] ?? 2);
      return {
        content: JSON.stringify({ intro: 'You will be able to explain the topic.', sections: Array.from({ length: sections }, (_, i) => `Section ${i + 1}`) })
      };
    }
    if (s === 'section') {
      const i = Number(prompt.match(/^Write section (\d+)/)?.[1] ?? 1);
      const facts = Number(prompt.match(/exactly (\d+) facts/)?.[1] ?? 3);
      return {
        content: JSON.stringify({
          keyPoints: Array.from({ length: facts }, (_, k) => `Fact ${i}.${k + 1} states something specific and checkable.`),
          body: `Paragraph ${i} teaches its facts with an example.`
        })
      };
    }
    if (s === 'questions') {
      const n = Number(prompt.match(/^Write (\d+)/)?.[1] ?? 2);
      if (opts.questions) return { content: JSON.stringify({ questions: opts.questions(n, prompt) }) };
      return {
        content: JSON.stringify({
          questions: Array.from({ length: n }, () => {
            const id = ++counter;
            return {
              question: `Question ${id} about the lesson?`,
              options: [`Right ${id}`, `Wrong ${id}a`, `Wrong ${id}b`, `Wrong ${id}c`],
              correctAnswer: `Right ${id}`,
              explanation: `Right ${id} follows from the lesson.`,
              whyWrong: ['a', 'b', 'c'].map((x) => ({ option: `Wrong ${id}${x}`, reason: `Wrong ${id}${x} is a different thing.` }))
            };
          })
        })
      };
    }
    if (s === 'check') {
      const blocks = prompt.split(/\nQ\d+\. /).slice(1);
      const answers = blocks.map((b) => {
        const id = Number(b.match(/Question (\d+)/)?.[1] ?? 0);
        const lines = b.split('\n').filter((l) => /^\s+\d: /.test(l));
        const right = lines.findIndex((l) => /: Right/.test(l));
        return opts.dispute?.includes(id) ? (right + 1) % 4 : right;
      });
      return { content: JSON.stringify({ answers }) };
    }
    if (s === 'syllabus') return { content: JSON.stringify({ subtopics: opts.syllabus ?? [] }) };
    return { content: '{}' };
  };
  return { chat, calls, count: (name: string) => calls.filter((c) => c.step === name).length };
}
