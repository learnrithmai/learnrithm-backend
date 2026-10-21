/**
 * BUG-032 one-off migration (Peter APPROVED 2026-10-17).
 *
 * OAuth user creation used to write the sentinel `country: 'Unknown'` and the
 * background IP-geo fill was broken by a TDZ race, so those users kept
 * 'Unknown' forever and the Settings UI rendered a fake country.
 *
 * This migration sets `country: null` (the schema default) on every user whose
 * country is the literal string 'Unknown'. Null means "not set" — the UI now
 * renders "Not set" and users can self-correct.
 *
 * Idempotent: re-running finds 0 rows. No other fields are touched.
 *
 * Run: npx tsx --env-file .env.development.local .migrate-unknown-country.ts
 */

import prisma from './src/config/db/prisma';

async function main() {
  console.log('[migrate-unknown-country] BUG-032 migration start');
  console.log('[migrate-unknown-country] target: User.country === "Unknown" → set null');

  const before = await prisma.user.count({ where: { country: 'Unknown' } });
  console.log(`[migrate-unknown-country] users with country='Unknown' BEFORE: ${before}`);

  if (before === 0) {
    console.log('[migrate-unknown-country] nothing to migrate (already clean)');
    return;
  }

  const byMethod = await prisma.user.groupBy({
    by: ['method'],
    where: { country: 'Unknown' },
    _count: { _all: true },
  });
  for (const g of byMethod) {
    console.log(`[migrate-unknown-country]   method=${g.method}: ${g._count._all}`);
  }

  const result = await prisma.user.updateMany({
    where: { country: 'Unknown' },
    data: { country: null },
  });
  console.log(`[migrate-unknown-country] updateMany updated: ${result.count}`);

  const after = await prisma.user.count({ where: { country: 'Unknown' } });
  const nullCount = await prisma.user.count({ where: { country: null } });
  console.log(`[migrate-unknown-country] users with country='Unknown' AFTER: ${after}`);
  console.log(`[migrate-unknown-country] users with country=null now: ${nullCount}`);

  if (after !== 0 || result.count !== before) {
    throw new Error(`migration incomplete: before=${before} updated=${result.count} after=${after}`);
  }
  console.log('[migrate-unknown-country] ✅ migration complete — 0 sentinel rows remain');
}

main()
  .catch((e) => {
    console.error('[migrate-unknown-country] FAILED:', e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
