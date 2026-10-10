/**
 * One-shot local repro of Professor Jerry's generation step with a synthetic
 * plan mirroring Peter's real prod mastery data (How To Cook, mastery 0.267).
 * Run: cd backend && npx tsx --env-file .env.development.local test-adaptive-gen.ts
 */
import { generateAssignment } from './src/services/mastery/adaptiveGenerator';

const plan: any = {
  userId: 'local-repro',
  conceptId: '6a80f174ac0871a116ebfb7f',
  subject: 'How To Cook',
  topic: 'How To Cook',
  mastery: 0.267,
  attempts: 10,
  correct: 3,
  incorrect: 7,
  reason: 'PERSISTENT_WEAKNESS',
  assignmentType: 'remediation',
  difficulty: 'foundation',
  evidenceSummary:
    'Verified history: 10 attempts on "How To Cook", 3 correct / 7 incorrect (30% accuracy). Recent accuracy 38.7%. Trend: stable. Mastery 0.267 — persistent weakness on fundamentals.',
  strategy: 'remediate_weakness',
  targetMastery: 0.5,
};

generateAssignment(plan)
  .then((r) => {
    if (r) {
      console.log('\n✅ GENERATION SUCCEEDED');
      console.log('title:', r.title);
      console.log('questions:', r.questions?.length);
      console.log('preview:', JSON.stringify(r).slice(0, 500));
    } else {
      console.log('\n❌ GENERATION RETURNED NULL (LLM call, JSON.parse, or Zod validation failed — see [adaptiveGenerator] warning above)');
    }
    process.exit(0);
  })
  .catch((e) => {
    console.error('\n💥 CRASHED:', e?.message || e);
    process.exit(1);
  });
