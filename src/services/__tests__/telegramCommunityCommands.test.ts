/**
 * Unit tests for the /community and /communities founder-bot commands plus
 * the 🎓 Community line added to /find. Pure unit tests: prisma is mocked,
 * no network, no DB. The CommunityCode / CommunityRedemption models are
 * code-to-contract — see the partner-redemption feature.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { handleTelegramCommand } from '@/services/telegramCommands';

const mockCommunityCodeFindMany = vi.fn();
const mockCommunityCodeFindFirst = vi.fn();
const mockRedemptionFindMany = vi.fn();
const mockRedemptionGroupBy = vi.fn();
const mockUserCount = vi.fn();
const mockUserFindUnique = vi.fn();

vi.mock('@/config/db/prisma', () => ({
    default: {
        communityCode: {
            findMany: (...args: unknown[]) => mockCommunityCodeFindMany(...args),
            findFirst: (...args: unknown[]) => mockCommunityCodeFindFirst(...args),
        },
        communityRedemption: {
            findMany: (...args: unknown[]) => mockRedemptionFindMany(...args),
            groupBy: (...args: unknown[]) => mockRedemptionGroupBy(...args),
        },
        user: {
            count: (...args: unknown[]) => mockUserCount(...args),
            findUnique: (...args: unknown[]) => mockUserFindUnique(...args),
        },
    },
}));

// telegramCommands pulls in telegramInsights → openaiConfig → envSchema.
// Mock it so the import chain stops before env validation.
vi.mock('@/config/openai/openaiConfig', () => ({
    openaiConfig: { apiKey: undefined, baseUrl: undefined },
}));

const DAY = 86_400_000;

function makeCode(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        id: 'cc1',
        code: 'NLP-CODE-1',
        communityName: 'NLP Academy',
        communitySlug: 'nlp-academy',
        durationMonths: 12,
        maxRedemptions: 500,
        active: true,
        validUntil: null,
        createdBy: 'peter',
        createdAt: new Date('2026-10-01T10:00:00Z'),
        updatedAt: new Date('2026-10-01T10:00:00Z'),
        ...overrides,
    };
}

/** redemption findMany is called twice: the userId list, then the last-5 list. */
function setRedemptionMocks(userIds: string[], lastFive: Array<{ email: string; redeemedAt: Date }>): void {
    mockRedemptionFindMany.mockImplementation((args: any) => {
        if (args?.orderBy) return Promise.resolve(lastFive);
        return Promise.resolve(userIds.map((id) => ({ userId: id })));
    });
}

beforeEach(() => {
    mockCommunityCodeFindMany.mockReset();
    mockCommunityCodeFindFirst.mockReset();
    mockRedemptionFindMany.mockReset();
    mockRedemptionGroupBy.mockReset();
    mockUserCount.mockReset();
    mockUserFindUnique.mockReset();
});

describe('/community', () => {
    it('shows stats for a known slug: code, cap, pro count, last 5 redemptions', async () => {
        mockCommunityCodeFindFirst.mockResolvedValue(makeCode());
        setRedemptionMocks(
            ['u1', 'u2'],
            [
                { email: 'ted@x.com', redeemedAt: new Date() }, // just now
                { email: 'ada@x.com', redeemedAt: new Date(Date.now() - 3 * DAY) }, // 3 days ago
            ],
        );
        mockUserCount.mockResolvedValue(1);

        const reply = await handleTelegramCommand('/community nlp-academy');

        expect(mockCommunityCodeFindFirst).toHaveBeenCalledWith(
            expect.objectContaining({ where: { OR: [{ communitySlug: 'nlp-academy' }, { code: 'nlp-academy' }] } }),
        );
        expect(reply.text).toContain('<b>NLP Academy</b>');
        expect(reply.text).toContain('Code: <code>NLP-CODE-1</code>');
        expect(reply.text).toContain('Active: yes');
        expect(reply.text).toContain('Cap: 500');
        expect(reply.text).toContain('Valid until: no expiry');
        expect(reply.text).toContain('Redemptions: 2');
        expect(reply.text).toContain('Still Pro: 1 of 2');
        expect(reply.text).toContain('• ted@x.com — redeemed just now');
        expect(reply.text).toContain('• ada@x.com — redeemed 3 days ago');
    });

    it('treats null cap as unlimited and resolves by exact code', async () => {
        mockCommunityCodeFindFirst.mockResolvedValue(makeCode({ code: 'CAMP-XYZ', maxRedemptions: null }));
        setRedemptionMocks(['u1'], [{ email: 'ted@x.com', redeemedAt: new Date(Date.now() - 2 * DAY) }]);
        mockUserCount.mockResolvedValue(0);

        const reply = await handleTelegramCommand('/community CAMP-XYZ');

        expect(reply.text).toContain('Cap: unlimited');
        expect(reply.text).toContain('Still Pro: 0 of 1');
    });

    it('says nobody has redeemed yet and skips the Still Pro line at zero', async () => {
        mockCommunityCodeFindFirst.mockResolvedValue(makeCode());
        setRedemptionMocks([], []);
        mockUserCount.mockResolvedValue(0);

        const reply = await handleTelegramCommand('/community nlp-academy');

        expect(reply.text).toContain('Redemptions: 0');
        expect(reply.text).toContain('Nobody has redeemed this yet.');
        expect(reply.text).not.toContain('Still Pro');
    });

    it('replies friendly-not-found for an unknown slug', async () => {
        mockCommunityCodeFindFirst.mockResolvedValue(null);

        const reply = await handleTelegramCommand('/community nope');

        expect(reply.text).toBe('I could not find a community matching <code>nope</code>');
    });

    it('shows usage with available slugs when the argument is missing', async () => {
        mockCommunityCodeFindMany.mockResolvedValue([
            makeCode(),
            makeCode({ code: 'CAMP-XYZ', communityName: 'Code Camp', communitySlug: 'code-camp' }),
        ]);

        const reply = await handleTelegramCommand('/community');

        expect(reply.text).toContain('<code>/community nlp-academy</code>');
        expect(reply.text).toContain('Available: nlp-academy, code-camp');
    });

    it('with more than 10 communities, names the count instead of listing', async () => {
        const many = Array.from({ length: 11 }, (_, i) =>
            makeCode({ communitySlug: `comm-${i}`, communityName: `Comm ${i}`, code: `C-${i}` }),
        );
        mockCommunityCodeFindMany.mockResolvedValue(many);

        const reply = await handleTelegramCommand('/community');

        expect(reply.text).toContain('There are 11 communities — give me the slug or code.');
    });
});

describe('/communities', () => {
    it('ranks communities by redemption count with active state', async () => {
        mockCommunityCodeFindMany.mockResolvedValue([
            makeCode(),
            makeCode({ code: 'CAMP-XYZ', communityName: 'Code Camp', communitySlug: 'code-camp', active: false }),
        ]);
        mockRedemptionGroupBy.mockResolvedValue([
            { communitySlug: 'code-camp', _count: { _all: 7 } },
            { communitySlug: 'nlp-academy', _count: { _all: 42 } },
        ]);

        const reply = await handleTelegramCommand('/communities');

        const lines = reply.text.split('\n');
        expect(reply.text).toContain('<b>Communities</b>');
        const ranked = lines.filter((l) => /^\d+\./.test(l));
        expect(ranked).toEqual([
            '1. NLP Academy (nlp-academy) — 42 redemptions · active',
            '2. Code Camp (code-camp) — 7 redemptions · inactive',
        ]);
    });

    it('counts slugs with no redemptions as zero and keeps them in the list', async () => {
        mockCommunityCodeFindMany.mockResolvedValue([makeCode()]);
        mockRedemptionGroupBy.mockResolvedValue([]);

        const reply = await handleTelegramCommand('/communities');

        expect(reply.text).toContain('1. NLP Academy (nlp-academy) — 0 redemptions · active');
    });

    it('says no communities yet when the list is empty', async () => {
        mockCommunityCodeFindMany.mockResolvedValue([]);

        const reply = await handleTelegramCommand('/communities');

        expect(reply.text).toBe('No communities yet.');
    });
});

describe('/find community line', () => {
    const user = {
        id: 'u1',
        name: 'Ted Tester',
        email: 'ted@x.com',
        method: 'email',
        plan: 'free',
        isPro: true,
        country: 'Nigeria',
        howDidYouFindUs: null,
        createdAt: new Date(Date.now() - 30 * DAY),
        lastLogin: new Date(Date.now() - DAY),
        subscriptionStatus: 'active',
        subscriptionExpiresAt: new Date(Date.now() + 30 * DAY),
    };

    it('appends the community line when the user redeemed a partner code', async () => {
        mockUserFindUnique.mockImplementation((args: any) => {
            if (args?.select) {
                // The second lookup: revenuecat + partner fields.
                return Promise.resolve({
                    revenuecatUserId: null, // skip the live RevenueCat HTTP check
                    partnerCommunity: 'NLP Academy',
                    partnerRedeemedAt: new Date(Date.now() - 6 * DAY),
                });
            }
            return Promise.resolve(user); // findUser's email lookup
        });

        const reply = await handleTelegramCommand('/find ted@x.com');

        expect(reply.text).toContain('🎓 Community: NLP Academy (redeemed 6 days ago)');
        // It comes after the rest of the card.
        expect(reply.text.indexOf('🎓 Community')).toBeGreaterThan(reply.text.indexOf('Subscription'));
    });

    it('adds no community line when the user did not redeem', async () => {
        mockUserFindUnique.mockImplementation((args: any) => {
            if (args?.select) return Promise.resolve({ revenuecatUserId: null, partnerCommunity: null, partnerRedeemedAt: null });
            return Promise.resolve(user);
        });

        const reply = await handleTelegramCommand('/find ted@x.com');

        expect(reply.text).not.toContain('🎓 Community');
    });
});
