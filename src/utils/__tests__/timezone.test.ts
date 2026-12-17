import { describe, it, expect } from 'vitest';
import { normalizeTimezone, isValidTimezone } from '@/utils/timezone';

describe('normalizeTimezone', () => {
  it('accepts IANA zones', () => {
    expect(normalizeTimezone('Africa/Lagos')).toBe('Africa/Lagos');
    expect(normalizeTimezone(' America/New_York ')).toBe('America/New_York');
    expect(normalizeTimezone('UTC')).toBeTruthy();
  });
  it('rejects junk, offsets, non-strings', () => {
    for (const bad of ['', 'Mars/Olympus', '+01:00', 'GMT+1 hours', 'x'.repeat(80), null, 5, {}, undefined]) {
      expect(normalizeTimezone(bad)).toBeNull();
      expect(isValidTimezone(bad)).toBe(false);
    }
  });
});
