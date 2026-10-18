/**
 * Unit tests for attachUserLanguage (BUG A1).
 *
 * The Settings "language" preference is stored on `user.language`, but
 * nothing fed it into AI generation. This middleware fills `req.body.language`
 * from the stored profile language at the route layer. These tests are pure
 * unit tests: prisma is mocked, no network, no DB.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Request, Response, NextFunction } from 'express';
import {
    attachUserLanguage,
    normalizeStoredLanguage,
    __resetUserLanguageCacheForTests,
} from '@/middleware/attachUserLanguage';

const findUniqueMock = vi.fn();

vi.mock('@/config/db/prisma', () => ({
    default: {
        user: {
            findUnique: (...args: unknown[]) => findUniqueMock(...args),
        },
    },
}));

vi.mock('@/utils/chalkLogger', () => ({
    default: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
    },
}));

function makeReq(body: unknown, userId?: string): Request {
    return { body, user: userId ? { id: userId } : undefined } as unknown as Request;
}

function makeRes(): Response {
    return {} as unknown as Response;
}

function run(req: Request): Promise<void> {
    return new Promise((resolve) => {
        const next: NextFunction = () => resolve();
        attachUserLanguage()(req, makeRes(), next);
    });
}

beforeEach(() => {
    findUniqueMock.mockReset();
    __resetUserLanguageCacheForTests();
});

describe('normalizeStoredLanguage', () => {
    it('maps language codes to display names', () => {
        expect(normalizeStoredLanguage('fr')).toBe('French');
        expect(normalizeStoredLanguage('ES')).toBe('Spanish');
    });

    it('passes through stored display names unchanged', () => {
        expect(normalizeStoredLanguage('French')).toBe('French');
        expect(normalizeStoredLanguage('Russian')).toBe('Russian');
    });

    it('returns undefined for English / empty / missing values', () => {
        expect(normalizeStoredLanguage('English')).toBeUndefined();
        expect(normalizeStoredLanguage('en')).toBeUndefined();
        expect(normalizeStoredLanguage('')).toBeUndefined();
        expect(normalizeStoredLanguage(null)).toBeUndefined();
        expect(normalizeStoredLanguage(undefined)).toBeUndefined();
    });
});

describe('attachUserLanguage middleware', () => {
    it('injects the stored profile language when body has none', async () => {
        findUniqueMock.mockResolvedValue({ language: 'French' });
        const req = makeReq({ topic: 'photosynthesis' }, 'user-1');

        await run(req);

        expect(findUniqueMock).toHaveBeenCalledWith(
            expect.objectContaining({ where: { id: 'user-1' } }),
        );
        expect((req.body as Record<string, unknown>).language).toBe('French');
    });

    it('normalizes stored language codes before injecting', async () => {
        findUniqueMock.mockResolvedValue({ language: 'fr' });
        const req = makeReq({}, 'user-2');

        await run(req);

        expect((req.body as Record<string, unknown>).language).toBe('French');
    });

    it('never overrides an explicit client-provided language', async () => {
        findUniqueMock.mockResolvedValue({ language: 'French' });
        const req = makeReq({ topic: 'x', language: 'German' }, 'user-3');

        await run(req);

        expect((req.body as Record<string, unknown>).language).toBe('German');
    });

    it('treats an empty body language string as unset', async () => {
        findUniqueMock.mockResolvedValue({ language: 'Spanish' });
        const req = makeReq({ topic: 'x', language: '' }, 'user-4');

        await run(req);

        expect((req.body as Record<string, unknown>).language).toBe('Spanish');
    });

    it('does nothing when the user has no stored language', async () => {
        findUniqueMock.mockResolvedValue({ language: null });
        const req = makeReq({ topic: 'x' }, 'user-5');

        await run(req);

        expect((req.body as Record<string, unknown>).language).toBeUndefined();
    });

    it('ignores English stored values (no pointless directive)', async () => {
        findUniqueMock.mockResolvedValue({ language: 'English' });
        const req = makeReq({ topic: 'x' }, 'user-6');

        await run(req);

        expect((req.body as Record<string, unknown>).language).toBeUndefined();
    });

    it('caches the lookup per user within the TTL', async () => {
        findUniqueMock.mockResolvedValue({ language: 'French' });
        const first = makeReq({}, 'user-7');
        await run(first);
        const second = makeReq({}, 'user-7');
        await run(second);

        expect(findUniqueMock).toHaveBeenCalledTimes(1);
        expect((second.body as Record<string, unknown>).language).toBe('French');
    });

    it('still calls next() when the DB lookup fails', async () => {
        findUniqueMock.mockRejectedValue(new Error('db down'));
        const req = makeReq({ topic: 'x' }, 'user-8');

        await run(req);

        expect((req.body as Record<string, unknown>).language).toBeUndefined();
    });

    it('calls next() for unauthenticated requests without a lookup', async () => {
        const req = makeReq({ topic: 'x' });

        await run(req);

        expect(findUniqueMock).not.toHaveBeenCalled();
    });

    it('creates a body when the request had none', async () => {
        findUniqueMock.mockResolvedValue({ language: 'French' });
        const req = makeReq(undefined, 'user-9');

        await run(req);

        expect((req.body as Record<string, unknown>).language).toBe('French');
    });
});
