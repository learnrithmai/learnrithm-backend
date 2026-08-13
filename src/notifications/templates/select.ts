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
export function pickVariant(
  entry: NotificationTemplateEntry,
  recentlyUsedTemplateIds: string[],
  vars: TemplateVars
): { templateId: string; rendered: RenderedMessage } {
  const variantCount = entry.variants.length;

  let chosenIndex = 0;

  if (variantCount > 0) {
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
