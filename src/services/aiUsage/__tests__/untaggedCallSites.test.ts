/**
 * Lint-style guard: every LLM call site must carry a `feature` tag so
 * per-feature AI usage tracking never falls into "untagged". Lists any
 * offenders by file:line.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import ts from 'typescript';

const SRC = path.resolve(__dirname, '../../..');
// method → index of the options/params argument that must contain `feature`
const TAGGED_ARG: Record<string, number> = {
  chatCompletion: 1, streamChatCompletion: 2,
  generateCourseTopics: 0, generateSubtopicContent: 0, generateQuiz: 0, analyzeQuizResults: 0,
  analyzeFailedQuestions: 0, generateTopicTheory: 0, generateVideoSearchQuery: 0,
};
// Raw provider calls outside openaiService must record usage themselves.
const RAW_CALL = /chat\/completions|completions\.create\(|generateContent\(|new ChatOpenAI/;

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== '__tests__' && e.name !== 'node_modules') walk(p, out); }
    else if (/\.ts$/.test(e.name) && !/\.(test|spec)\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}

export function findUntaggedCallSites(): string[] {
  const bad: string[] = [];
  for (const file of walk(SRC)) {
    const text = fs.readFileSync(file, 'utf8');
    const rel = path.relative(SRC, file);
    if (!rel.startsWith('services/openai/') && !rel.startsWith('services/aiUsage/') && !rel.includes('developerApi/agentGuide')
      && RAW_CALL.test(text.replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, '')) && !text.includes('recordAiUsage') && !/generateContent\s*=\s*async/.test(text)) {
      bad.push(`${rel}: raw LLM call without recordAiUsage`);
    }
    if (!/open[aA][iI]Service/.test(text)) continue;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ts.isIdentifier(n.expression.expression)
        && /^open[aA][iI]Service$/.test(n.expression.expression.text) && n.expression.name.text in TAGGED_ARG) {
        const arg = n.arguments[TAGGED_ARG[n.expression.name.text]];
        const ok = !!arg && /\bfeature\s*:/.test(arg.getText());
        if (!ok) bad.push(`${rel}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1} ${n.expression.name.text}`);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return bad;
}

describe('AI usage feature tags', () => {
  it('has no untagged LLM call sites', () => {
    expect(findUntaggedCallSites()).toEqual([]);
  });
});
