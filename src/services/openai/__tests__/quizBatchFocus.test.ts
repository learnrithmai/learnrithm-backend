import { describe, expect, it, vi } from 'vitest';

vi.mock('@/config/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

describe('quizBatchFocus', () => {
  it('gives every parallel batch a different lesson or a different kind of question', async () => {
    const { quizBatchFocus } = await import('../openaiService.js');
    const lessons = ['What is Light?', 'Energy from the Sun', 'Chlorophyll', 'The Spectrum', 'Inside the Chloroplast'];
    const lines = Array.from({ length: 7 }, (_, i) => quizBatchFocus(i, 7, lessons));
    expect(new Set(lines.map((l) => l.replace(/part \d+ of/, ''))).size).toBe(7);
    lessons.forEach((lesson, i) => expect(lines[i]).toContain(`Write only about: ${lesson}.`));
    // The second pass over a lesson asks about it in a different way.
    const angle = (l: string) => l.split('In this part, test ')[1];
    expect(lines[5]).toContain('What is Light?');
    expect(angle(lines[5])).not.toBe(angle(lines[0]));

    const noLessons = Array.from({ length: 5 }, (_, i) => quizBatchFocus(i, 5));
    expect(new Set(noLessons.map((l) => l.replace(/part \d+ of/, ''))).size).toBe(5);
    expect(quizBatchFocus(0, 1, lessons)).toBe('');
  });
});
