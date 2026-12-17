/**
 * notifications/templates/select.ts
 *
 * Template variant selector (spec Phase 14/30 — novelty).
 *
 * Each `NotificationTemplateEntry` carries one or more copy variants for the
 * same (type, reason). To keep notifications feeling fresh, we pick a variant
 * the user has NOT seen recently, falling back to a deterministic rotation
 * when every variant has been used (or when there is no history).
 *
 * Pure & side-effect free → fully unit-testable. Never throws: a buggy
 * variant function degrades to an empty render rather than breaking the
 * send pipeline.
 */
import type {
  NotificationTemplateEntry,
  RenderedMessage,
  TemplateVars
} from '@/notifications/types';

/**
 * Stable id for a single variant: `${entryId}#${index}`.
 * Used both to populate `recentlyUsedTemplateIds` and to detect repeats.
 */
export function variantId(entryId: string, index: number): string {
  return `${entryId}#${index}`;
}

/**
 * Pick a variant for this entry, preferring one the user hasn't seen recently.
 *
 * Selection order:
 *   1. First variant (lowest index) whose `variantId` is NOT in
 *      `recentlyUsedTemplateIds`. (Empty history → index 0.)
 *   2. If every variant has been used (or `variants` is empty), fall back to a
 *      deterministic-but-varied rotation:
 *        index = recentlyUsedTemplateIds.length % variants.length
 *      so successive sends still cycle through copy instead of repeating.
 *
 * `vars` are passed to the chosen variant to produce the rendered message.
 * The function never throws: on a missing variant or a thrown render, it
 * returns `{ title: '', body: '' }`.
 */
/** Stable 32-bit FNV-1a hash of a string. */
function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** Days since epoch for a local "YYYY-MM-DD" (NaN-safe → 0). */
function dayNumber(localDate: string): number {
  const t = Date.parse(`${localDate}T00:00:00Z`);
  return Number.isFinite(t) ? Math.floor(t / 86_400_000) : 0;
}

/**
 * Deterministic per-user daily rotation: index = (day + hash(user)) % n.
 * Consecutive local days always land on different variants when n ≥ 2, and
 * different learners start at different points so the copy isn't uniform.
 */
export function rotationIndex(userId: string, localDate: string, variantCount: number): number {
  if (variantCount <= 0) return 0;
  return (dayNumber(localDate) + (hashString(userId) % variantCount)) % variantCount;
}

export function pickVariant(
  entry: NotificationTemplateEntry,
  recentlyUsedTemplateIds: string[],
  vars: TemplateVars,
  rotation?: { userId: string; localDate: string }
): { templateId: string; rendered: RenderedMessage } {
  const variantCount = entry.variants.length;

  let chosenIndex = 0;

  if (variantCount > 0 && rotation?.userId && rotation.localDate) {
    // Seeded daily rotation (no repeat on consecutive days). Preferred over
    // the history check: the engine's history carries reasons, not variant
    // ids, so the history branch always fell through to variant 0.
    chosenIndex = rotationIndex(rotation.userId, rotation.localDate, variantCount);
  } else if (variantCount > 0) {
    const used = new Set(recentlyUsedTemplateIds);

    // 1. Lowest-index variant the user hasn't seen.
    const unusedIndex = entry.variants.findIndex(
      (_fn, i) => !used.has(variantId(entry.id, i))
    );
    if (unusedIndex !== -1) {
      chosenIndex = unusedIndex;
    } else {
      // 2. All used (or no unused available) → deterministic rotation.
      chosenIndex = recentlyUsedTemplateIds.length % variantCount;
    }
  }

  // Render — never throw.
  let rendered: RenderedMessage;
  try {
    const render = entry.variants[chosenIndex] ?? entry.variants[0];
    rendered = render ? render(vars) : { title: '', body: '' };
  } catch {
    rendered = { title: '', body: '' };
  }

  return { templateId: variantId(entry.id, chosenIndex), rendered };
}
