/**
 * Professor Jerry adaptive generator (sub-project 5). Two responsibilities:
 *  - build a prompt GROUNDED in the planner's verified evidence (never invents history)
 *  - call openAIService (json mode) + zod-validate the output, retrying once on failure
 * Returns null (swallowed) on persistent failure so callers can skip gracefully.
 */
import openAIService from '@/services/openai/openaiService';
import { ADAPTIVE_CONFIG as C } from '@/services/mastery/adaptiveConfig';
import { parseGeneratedAssignment, questionReferencesPassage } from '@/services/mastery/adaptiveValidator';
import { findArithmeticErrors } from '@/services/mastery/adaptiveMathCheck';
import type { AdaptivePlan, GeneratedAdaptiveAssignment } from '@/services/mastery/adaptiveTypes';

function buildPrompt(plan: AdaptivePlan, count: number): { system: string; user: string } {
  const system =
    'You are Professor Jerry, an expert adaptive tutor for Learnrithm AI. Generate a focused practice assignment that targets the student\'s verified weakness. Return ONLY valid JSON. Vary question forms — do not duplicate. Every objective question must include a correctAnswer. Ground every question ONLY in the stated subject/topic; do not introduce unrelated subjects.';
  const user = `STUDENT (verified history — do NOT invent other facts):
${plan.evidenceSummary}

PLAN:
- Subject: ${plan.subject}
- Topic: ${plan.topic}
- Reason this was chosen: ${plan.reason}
- Assignment type: ${plan.assignmentType}
- Target difficulty: ${plan.difficulty}

PASSAGES (reading-comprehension support):
- If ANY question references "the text", "the passage", or similar, you MUST include every referenced passage in "passages" — as full, self-contained reading texts the student can actually read.
- Questions that reference a passage are ONLY allowed if that passage exists in "passages". Do not reference texts that don't exist.
- Each passage is { "title": string, "text": string } where "text" is the complete reading text, 150-350 words.
- If no question references a text, return "passages": [].

Generate a JSON object EXACTLY like:
{
  "title": string (short, must include the topic),
  "description": string (1-2 sentences),
  "learningObjective": string,
  "estimatedMinutes": number (5-30),
  "passages": [ { "title": string, "text": string (150-350 words, the actual reading text) } ] (follow the PASSAGES rules; [] when no question cites a text),
  "questions": exactly ${count} items, each:
    { "type": "mcq"|"true_false"|"numeric"|"short_answer", "prompt": string, "options": string[] (for mcq only), "correctAnswer": string, "acceptableAnswers": string[] (optional, for numeric/short_answer), "points": number, "difficulty": "foundation"|"standard"|"intermediate"|"advanced"|"challenge", "explanation": string (ONE sentence, under 25 words) }
}
Return ONLY the JSON object — no prose.`;
  return { system, user };
}

export async function generateAssignment(plan: AdaptivePlan): Promise<GeneratedAdaptiveAssignment | null> {
  const count = Math.min(Math.max(C.DEFAULT_QUESTION_COUNT, C.MIN_QUESTIONS), C.MAX_QUESTIONS);
  const { system, user } = buildPrompt(plan, count);
  let lastErr: unknown;
  for (let attempt = 0; attempt <= C.GENERATION_RETRIES; attempt++) {
    try {
      const result = await openAIService.chatCompletion(
        [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        { feature: "mastery",
          responseFormat: 'json',
          maxTokens: C.MAX_TOKENS,
          timeoutMs: C.TIMEOUT_MS,
          ...(C.MODEL ? { model: C.MODEL } : {}),
        }
      );
      const raw = JSON.parse(result.content);
      const assignment = parseGeneratedAssignment(raw); // throws ZodError on bad shape → retry
      // Deterministic math check: GLM probe (2026-10-16) shipped schema-valid
      // assignments with WRONG arithmetic ("1/3 + 2/9 = 3/6") in ~10% of
      // questions. A wrong answer fails this attempt → existing retry loop.
      const bad = findArithmeticErrors(assignment);
      if (bad.length) {
        throw new Error(
          `Arithmetic check failed on ${bad.length} question(s): ` +
            bad.map((b) => `"${b.prompt.slice(0, 50)}" → ${b.answer}, expected ${b.expected}`).join('; '),
        );
      }
      // Deterministic passage-grounding check: a question that cites "the text"
      // / "the passage" with NO passages in the payload is unusable — the student
      // sees questions about texts they were never given (the phantom-passage
      // bug). Failing the attempt triggers the existing retry loop.
      if (
        assignment.questions.some((q) => questionReferencesPassage(q.prompt)) &&
        assignment.passages.length === 0
      ) {
        throw new Error(
          'Passage grounding check failed: question(s) reference "the text"/"the passage" but "passages" is empty',
        );
      }
      return assignment;
    } catch (err) {
      lastErr = err;
    }
  }
  console.warn('[adaptiveGenerator] failed after retries (swallowed)', { userId: plan.userId, err: String(lastErr) });
  return null;
}
