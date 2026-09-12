// tests/validations/authSchema.test.ts
import { describe, it, expect, vi } from 'vitest';
import { registerUserSchema } from '@/validations/authSchema';
import validate from 'express-zod-safe';
import { ZodError } from 'zod';
import type { Request, Response, NextFunction } from 'express';

const STRONG_PASSWORD = 'correct-horse-9';

const baseBody = (overrides: Record<string, unknown> = {}) => ({
  name: 'Test User',
  email: 'test@example.com',
  method: 'normal',
  privacyPolicy: true,
  age: null,
  ...overrides,
});

describe('registerUserSchema password policy', () => {
  describe('method="normal" (email/password)', () => {
    it('accepts a strong password (8+ chars, letters and numbers)', () => {
      const result = registerUserSchema.body.parse(
        baseBody({ password: STRONG_PASSWORD }),
      );
      expect(result.password).toBe(STRONG_PASSWORD);
    });

    it('accepts a password with symbols as long as it has letters and numbers', () => {
      expect(() =>
        registerUserSchema.body.parse(baseBody({ password: 'Str0ng!Pass' })),
      ).not.toThrow();
    });

    it('rejects a letters-only password like "password"', () => {
      const result = registerUserSchema.body.safeParse(
        baseBody({ password: 'password' }),
      );
      expect(result.success).toBe(false);
      if (!result.success) {
        const messages = result.error.issues.map((i) => i.message);
        expect(messages).toContain(
          'Password must be at least 8 characters and contain both letters and numbers',
        );
      }
    });

    it('rejects a digits-only password', () => {
      const result = registerUserSchema.body.safeParse(
        baseBody({ password: '12345678' }),
      );
      expect(result.success).toBe(false);
      if (!result.success) {
        const messages = result.error.issues.map((i) => i.message);
        expect(messages).toContain(
          'Password must be at least 8 characters and contain both letters and numbers',
        );
      }
    });

    it('rejects a too-short password even with letters and numbers', () => {
      expect(() =>
        registerUserSchema.body.parse(baseBody({ password: 'ab12' })),
      ).toThrow(ZodError);
    });

    it('rejects a missing password', () => {
      const result = registerUserSchema.body.safeParse(baseBody({}));
      expect(result.success).toBe(false);
      if (!result.success) {
        const messages = result.error.issues.map((i) => i.message);
        expect(messages).toContain(
          'Password is required for email/password registration',
        );
      }
    });
  });

  describe('OAuth/social methods stay passwordless', () => {
    it('accepts method="google" without a password', () => {
      const result = registerUserSchema.body.parse(
        baseBody({ method: 'google' }),
      );
      expect(result.method).toBe('google');
      expect(result.password).toBeUndefined();
    });

    it('accepts method="apple" without a password', () => {
      expect(() =>
        registerUserSchema.body.parse(baseBody({ method: 'apple' })),
      ).not.toThrow();
    });

    it('does not apply the password policy when a social method sends one anyway', () => {
      // Controller ignores/nulls passwords for non-normal methods; validation
      // must not block them.
      expect(() =>
        registerUserSchema.body.parse(
          baseBody({ method: 'google', password: 'weak' }),
        ),
      ).not.toThrow();
    });
  });
});

describe('registerUserSchema via express-zod-safe middleware', () => {
  const runMiddleware = (body: unknown) => {
    const middleware = validate(registerUserSchema);
    const req = { body } as unknown as Request;
    const res = {
      status: vi.fn().mockReturnThis(),
      send: vi.fn().mockReturnThis(),
    } as unknown as Response;
    const next = vi.fn() as NextFunction;
    middleware(req, res, next);
    return { res, next };
  };

  it('responds 400 with the policy message for a weak password (normal)', () => {
    const { res, next } = runMiddleware(
      baseBody({ password: 'password' }),
    );
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    const payload = (res.send as ReturnType<typeof vi.fn>).mock.calls[0][0];
    const messages = payload[0].errors.issues.map(
      (i: { message: string }) => i.message,
    );
    expect(messages).toContain(
      'Password must be at least 8 characters and contain both letters and numbers',
    );
  });

  it('responds 400 when method="normal" has no password', () => {
    const { res, next } = runMiddleware(baseBody({}));
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('passes validation (next) for google registration without a password', () => {
    const { res, next } = runMiddleware(baseBody({ method: 'google' }));
    expect(res.status).not.toHaveBeenCalled();
    expect(res.send).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalled();
  });

  it('passes validation (next) for a strong password on normal registration', () => {
    const { res, next } = runMiddleware(
      baseBody({ password: STRONG_PASSWORD }),
    );
    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalled();
  });
});
