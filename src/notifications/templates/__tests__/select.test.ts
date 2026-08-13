/**
 * pickVariant unit tests (spec Phase 14/30 — novelty).
 * Covers: avoid recently-used, rotate when all used, valid render,
 * empty-history picks first, and never-throws robustness.
 */
import { describe, it, expect } from 'vitest';
import { NotificationReason, NotificationType } from '@/notifications/constants';
import type {
  NotificationTemplateEntry,
  RenderedMessage,
  TemplateVariant
} from '@/notifications/types';
import { pickVariant, variantId } from '@/notifications/templates/select';

const ENTRY_ID = 'daily.progress';

function makeEntry(variants: TemplateVariant[]): NotificationTemplateEntry {
  return {
    id: ENTRY_ID,
    type: NotificationType.DAILY_LEARNING,
    reason: NotificationReason.DAILY_LEARNING_HABIT,
    priority: 5,
    variants
  };
}

const fns: TemplateVariant[] = [
  (v) => ({ title: 'A', body: `streak=${v.streak ?? '?'}` }),
  (v) => ({ title: 'B', body: `streak=${v.streak ?? '?'}` }),
  (v) => ({ title: 'C', body: `streak=${v.streak ?? '?'}` })
];

describe('variantId', () => {
  it('formats as entryId#index', () => {
    expect(variantId('daily.progress', 0)).toBe('daily.progress#0');
    expect(variantId('daily.progress', 2)).toBe('daily.progress#2');
  });
});

describe('pickVariant — selection', () => {
  it('picks the first variant when recentlyUsed is empty', () => {
    const entry = makeEntry(fns);
    const { templateId, rendered } = pickVariant(entry, [], { streak: 7 });

    expect(templateId).toBe(variantId(ENTRY_ID, 0));
    expect(rendered.title).toBe('A');
  });

  it('avoids a recently-used variant and picks the next unused', () => {
    const entry = makeEntry(fns);
    const used = [variantId(ENTRY_ID, 0)]; // A used → expect B
    const { templateId, rendered } = pickVariant(entry, used, {});

    expect(templateId).toBe(variantId(ENTRY_ID, 1));
    expect(rendered.title).toBe('B');
  });

  it('skips multiple used variants to find the lowest-index unused', () => {
    const entry = makeEntry(fns);
    const used = [variantId(ENTRY_ID, 0), variantId(ENTRY_ID, 1)]; // A,B used → C
    const { templateId } = pickVariant(entry, used, {});
    expect(templateId).toBe(variantId(ENTRY_ID, 2));
  });

  it('ignores recently-used ids that belong to a different entry', () => {
    const entry = makeEntry(fns);
    const used = ['other.template#0', 'other.template#1'];
    const { templateId } = pickVariant(entry, used, {});
    expect(templateId).toBe(variantId(ENTRY_ID, 0)); // still first
  });

  it('rotates deterministically when every variant has been used', () => {
    const entry = makeEntry(fns);
    const usedAll = [
      variantId(ENTRY_ID, 0),
      variantId(ENTRY_ID, 1),
      variantId(ENTRY_ID, 2)
    ];
    // fallback: index = usedAll.length % variants.length = 3 % 3 = 0
    const first = pickVariant(entry, usedAll, {});
    expect(first.templateId).toBe(variantId(ENTRY_ID, 0));

    // Growing the used list (with other-entry noise) rotates to index 1.
    const usedFour = [...usedAll, 'other#9']; // length 4 → 4 % 3 = 1
    const second = pickVariant(entry, usedFour, {});
    expect(second.templateId).toBe(variantId(ENTRY_ID, 1));
  });
});

describe('pickVariant — render', () => {
  it('renders the chosen variant with provided vars', () => {
    const entry = makeEntry(fns);
    const { rendered } = pickVariant(entry, [], { streak: 42 });
    expect(rendered).toEqual({ title: 'A', body: 'streak=42' });
  });

  it('produces a valid RenderedMessage shape', () => {
    const entry = makeEntry(fns);
    const { rendered } = pickVariant(entry, [], {});
    expect(typeof rendered.title).toBe('string');
    expect(typeof rendered.body).toBe('string');
  });
});

describe('pickVariant — robustness', () => {
  it('never throws when a variant throws, returning a safe empty render', () => {
    const entry = makeEntry([
      (() => {
        throw new Error('boom');
      }) as TemplateVariant
    ]);
    const { templateId, rendered } = pickVariant(entry, [], {});
    expect(rendered).toEqual({ title: '', body: '' });
    expect(templateId).toBe(variantId(ENTRY_ID, 0));
  });
});
