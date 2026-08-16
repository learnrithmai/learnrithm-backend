/**
 * Professor Jerry adaptive generator (sub-project 5). Two responsibilities:
 *  - build a prompt GROUNDED in the planner's verified evidence (never invents history)
 *  - call openAIService (json mode) + zod-validate the output, retrying once on failure
 * Returns null (swallowed) on persistent failure so callers can skip gracefully.
 */
import openAIService from '@/services/openai/openaiService';
import { ADAPTIVE_CONFIG as C } from '@/services/mastery/adaptiveConfig';
import { parseGeneratedAssignment } from '@/services/mastery/adaptiveValidator';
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

Generate a JSON object EXACTLY like:
{
  "title": string (short, must include the topic),
  "description": string (1-2 sentences),
  "learningObjective": string,
  "estimatedMinutes": number (5-30),
  "questions": exactly ${count} items, each:
    { "type": "mcq"|"true_false"|"numeric"|"short_answer", "prompt": string, "options": string[] (for mcq only), "correctAnswer": string, "acceptableAnswers": string[] (optional, for numeric/short_answer), "points": number, "difficulty": "foundation"|"standard"|"intermediate"|"advanced"|"challenge", "explanation": string }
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
        {
          responseFormat: 'json',
          maxTokens: C.MAX_TOKENS,
          timeoutMs: C.TIMEOUT_MS,
          ...(C.MODEL ? { model: C.MODEL } : {}),
        }
      );
      const raw = JSON.parse(result.content);
      return parseGeneratedAssignment(raw); // throws ZodError on bad shape → retry
    } catch (err) {
      lastErr = err;
    }
  }
  console.warn('[adaptiveGenerator] failed after retries (swallowed)', { userId: plan.userId, err: String(lastErr) });
  return null;
}
