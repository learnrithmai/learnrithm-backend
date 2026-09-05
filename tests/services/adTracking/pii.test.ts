// tests/services/adTracking/pii.test.ts
import { describe, it, expect } from 'vitest';
import {
  normalizePhoneE164,
  hashEmail,
  hashPhone,
  hashExternalId,
} from '@/services/adTracking/pii';
import crypto from 'crypto';

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

describe('normalizePhoneE164', () => {
  it('normalizes formatted US numbers', () => {
    expect(normalizePhoneE164('(+1) 213-373-4253')).toBe('+12133734253');
    expect(normalizePhoneE164('(213) 373.4253')).toBe('+12133734253');
    expect(normalizePhoneE164('213 373 4253')).toBe('+12133734253');
  });
  it('keeps already-E.164 numbers intact', () => {
    expect(normalizePhoneE164('+12133734253')).toBe('+12133734253');
    expect(normalizePhoneE164('+44 20 7946 0958')).toBe('+442079460958');
  });
  it('returns undefined for unparseable input', () => {
    expect(normalizePhoneE164('not-a-phone')).toBeUndefined();
    expect(normalizePhoneE164('')).toBeUndefined();
    expect(normalizePhoneE164(undefined)).toBeUndefined();
    expect(normalizePhoneE164('123')).toBeUndefined(); // too short
  });
  it('does NOT lowercase or otherwise mangle digits', () => {
    expect(normalizePhoneE164('+1 (213) 373-4253')).toBe('+12133734253');
  });
});

describe('hash helpers', () => {
  it('hashEmail: sha256 of trimmed+lowercased email', () => {
    expect(hashEmail('  Peter@Example.COM ')).toBe(sha256('peter@example.com'));
  });
  it('hashEmail: undefined in, undefined out', () => {
    expect(hashEmail(undefined)).toBeUndefined();
  });
  it('hashPhone: sha256 of E.164 form, not lowercase', () => {
    expect(hashPhone('(+1) 213-373-4253')).toBe(sha256('+12133734253'));
    expect(hashPhone('garbage')).toBeUndefined(); // unparseable → dropped, not hashed
  });
  it('hashExternalId: sha256 of trimmed id', () => {
    expect(hashExternalId(' abc123 ')).toBe(sha256('abc123'));
  });
});
