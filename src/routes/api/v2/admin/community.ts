/**
 * Community partner admin routes — /api/v2/admin/community-codes +
 * /api/v2/admin/community-redemptions. Gated by the shared admin key
 * (x-admin-key header, requireAdminKey — same as src/routes/api/v2/admin.ts).
 *
 * Mounted in src/routes/api/v2/index.ts alongside the existing adminRouter:
 *   router.use("/admin", communityAdminRouter);
 * so the effective paths are /api/v2/admin/community-codes and
 * /api/v2/admin/community-redemptions.
 */
import { Router, Request, Response } from 'express';
import { randomInt } from 'crypto';
import prisma from '@/config/db/prisma';
import requireAdminKey from '@/middleware/requireAdminKey';
import { asyncWrapper } from '@/middleware/asyncWrapper';
import { Prisma } from '@prisma/client';

const router = Router();

// No I, L, O, 0, 1 — unambiguous when read aloud or re-typed.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_TAIL_LENGTH = 5;
const MAX_COLLISION_RETRIES = 5;
const REDEEM_URL_BASE = 'https://app.learnrithm.com/redeem/';

/** "Lagos Tech Academy" → "lagos-tech-academy". */
function toKebabSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function randomCodeTail(): string {
  let tail = '';
  for (let i = 0; i < CODE_TAIL_LENGTH; i += 1) {
    tail += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  }
  return tail;
}

function isHexObjectId(id: string): boolean {
  return /^[0-9a-f]{24}$/i.test(id);
}

function parseValidUntil(value: unknown): Date | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const d = new Date(String(value));
  return Number.isNaN(d.getTime()) ? undefined : d;
}

interface CreateItemInput {
  communityName?: unknown;
  communitySlug?: unknown;
  maxRedemptions?: unknown;
  validUntil?: unknown;
  durationMonths?: unknown;
}

/**
 * POST /community-codes
 * @route POST /api/v2/admin/community-codes
 * @header x-admin-key — server secret
 * @body { items: [{ communityName, communitySlug?, maxRedemptions?, validUntil?, durationMonths? }] }
 */
router.post('/community-codes', requireAdminKey, asyncWrapper(async (req: Request, res: Response) => {
  const items = req.body?.items;
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ success: false, error: 'items must be a non-empty array' });
  }

  const created: Array<{
    code: string;
    communityName: string;
    communitySlug: string;
    redeemUrl: string;
    maxRedemptions: number | null;
    validUntil: string | null;
    durationMonths: number;
  }> = [];

  for (let i = 0; i < items.length; i += 1) {
    const item: CreateItemInput = items[i];
    const communityName = typeof item.communityName === 'string' ? item.communityName.trim() : '';
    if (!communityName) {
      return res
        .status(400)
        .json({ success: false, error: `items[${i}].communityName is required` });
    }

    const rawSlug =
      typeof item.communitySlug === 'string' && item.communitySlug.trim()
        ? item.communitySlug.trim()
        : toKebabSlug(communityName);
    if (!rawSlug) {
      return res
        .status(400)
        .json({ success: false, error: `items[${i}] produced an empty communitySlug` });
    }

    let durationMonths = 12;
    if (item.durationMonths !== undefined && item.durationMonths !== null) {
      const parsed = Number(item.durationMonths);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        return res
          .status(400)
          .json({ success: false, error: `items[${i}].durationMonths must be a positive integer` });
      }
      durationMonths = parsed;
    }

    let maxRedemptions: number | null = null;
    if (item.maxRedemptions !== undefined && item.maxRedemptions !== null) {
      const parsed = Number(item.maxRedemptions);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        return res.status(400).json({
          success: false,
          error: `items[${i}].maxRedemptions must be a positive integer or null`,
        });
      }
      maxRedemptions = parsed;
    }

    const validUntil = parseValidUntil(item.validUntil);
    if (item.validUntil !== undefined && item.validUntil !== null && item.validUntil !== '' && validUntil === undefined) {
      return res
        .status(400)
        .json({ success: false, error: `items[${i}].validUntil is not a valid date` });
    }

    const slugUpper = rawSlug.toUpperCase();
    let row: Awaited<ReturnType<typeof prisma.communityCode.create>> | null = null;
    for (let attempt = 0; attempt < MAX_COLLISION_RETRIES && !row; attempt += 1) {
      const code = `${slugUpper}-${randomCodeTail()}`;
      try {
        row = await prisma.communityCode.create({
          data: {
            code,
            communityName,
            communitySlug: rawSlug,
            durationMonths,
            maxRedemptions,
            validUntil,
          },
        });
      } catch (err) {
        // Code collision → regenerate and retry; anything else bubbles up.
        if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) {
          throw err;
        }
      }
    }
    if (!row) {
      return res.status(500).json({
        success: false,
        error: `items[${i}]: could not generate a unique code after ${MAX_COLLISION_RETRIES} attempts`,
      });
    }

    created.push({
      code: row.code,
      communityName: row.communityName,
      communitySlug: row.communitySlug,
      redeemUrl: `${REDEEM_URL_BASE}${row.code}`,
      maxRedemptions: row.maxRedemptions,
      validUntil: row.validUntil ? row.validUntil.toISOString() : null,
      durationMonths: row.durationMonths,
    });
  }

  return res.status(201).json({ success: true, created });
}));

/**
 * GET /community-codes
 * @route GET /api/v2/admin/community-codes
 * @header x-admin-key — server secret
 */
router.get('/community-codes', requireAdminKey, asyncWrapper(async (_req: Request, res: Response) => {
  const [codes, counts] = await Promise.all([
    prisma.communityCode.findMany({ orderBy: { createdAt: 'desc' } }),
    prisma.communityRedemption.groupBy({ by: ['code'], _count: { _all: true } }),
  ]);
  const countByCode = new Map(counts.map((c) => [c.code, c._count._all]));

  return res.status(200).json({
    success: true,
    codes: codes.map((c) => ({
      id: c.id,
      code: c.code,
      communityName: c.communityName,
      communitySlug: c.communitySlug,
      active: c.active,
      maxRedemptions: c.maxRedemptions,
      validUntil: c.validUntil ? c.validUntil.toISOString() : null,
      durationMonths: c.durationMonths,
      redemptionCount: countByCode.get(c.code) ?? 0,
      createdAt: c.createdAt.toISOString(),
    })),
  });
}));

/**
 * PATCH /community-codes/:id
 * @route PATCH /api/v2/admin/community-codes/:id
 * @header x-admin-key — server secret
 * @body { active?, maxRedemptions?, validUntil? }
 */
router.patch('/community-codes/:id', requireAdminKey, asyncWrapper(async (req: Request, res: Response) => {
  const { id } = req.params;
  if (!id || !isHexObjectId(id)) {
    return res.status(404).json({ success: false, error: 'Code not found' });
  }

  const body = req.body ?? {};
  const data: {
    active?: boolean;
    maxRedemptions?: number | null;
    validUntil?: Date | null;
  } = {};

  if (body.active !== undefined) {
    if (typeof body.active !== 'boolean') {
      return res.status(400).json({ success: false, error: 'active must be a boolean' });
    }
    data.active = body.active;
  }
  if (body.maxRedemptions !== undefined) {
    if (body.maxRedemptions === null) {
      data.maxRedemptions = null;
    } else {
      const parsed = Number(body.maxRedemptions);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        return res
          .status(400)
          .json({ success: false, error: 'maxRedemptions must be a positive integer or null' });
      }
      data.maxRedemptions = parsed;
    }
  }
  if (body.validUntil !== undefined) {
    const validUntil = parseValidUntil(body.validUntil);
    if (body.validUntil !== null && body.validUntil !== '' && validUntil === undefined) {
      return res.status(400).json({ success: false, error: 'validUntil is not a valid date' });
    }
    data.validUntil = validUntil ?? null;
  }

  if (Object.keys(data).length === 0) {
    return res
      .status(400)
      .json({ success: false, error: 'Nothing to update: supply active, maxRedemptions or validUntil' });
  }

  const existing = await prisma.communityCode.findUnique({ where: { id } });
  if (!existing) {
    return res.status(404).json({ success: false, error: 'Code not found' });
  }

  const updated = await prisma.communityCode.update({ where: { id }, data });
  const redemptionCount = await prisma.communityRedemption.count({ where: { code: updated.code } });

  return res.status(200).json({
    success: true,
    code: {
      id: updated.id,
      code: updated.code,
      communityName: updated.communityName,
      communitySlug: updated.communitySlug,
      active: updated.active,
      maxRedemptions: updated.maxRedemptions,
      validUntil: updated.validUntil ? updated.validUntil.toISOString() : null,
      durationMonths: updated.durationMonths,
      redemptionCount,
      createdAt: updated.createdAt.toISOString(),
    },
  });
}));

/**
 * GET /community-redemptions?query=<email|name|code|community fragment>&community=<slug>&limit=<n>
 * @route GET /api/v2/admin/community-redemptions
 * @header x-admin-key — server secret
 */
router.get('/community-redemptions', requireAdminKey, asyncWrapper(async (req: Request, res: Response) => {
  const query = typeof req.query.query === 'string' ? req.query.query.trim() : '';
  const community = typeof req.query.community === 'string' ? req.query.community.trim() : '';
  const rawLimit = Number(req.query.limit);
  const limit =
    Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.trunc(rawLimit), 200) : 50;

  const where: Prisma.CommunityRedemptionWhereInput = {};
  if (community) {
    where.communitySlug = community;
  }
  if (query) {
    // code / communityName / email live ON the redemption row; the user's
    // display name needs one cheap User lookup (capped) feeding userId IN.
    const matchingUsers = await prisma.user.findMany({
      where: {
        OR: [
          { email: { contains: query, mode: 'insensitive' } },
          { name: { contains: query, mode: 'insensitive' } },
        ],
      },
      select: { id: true },
      take: 200,
    });
    where.OR = [
      { email: { contains: query, mode: 'insensitive' } },
      { code: { contains: query, mode: 'insensitive' } },
      { communityName: { contains: query, mode: 'insensitive' } },
      ...(matchingUsers.length > 0 ? [{ userId: { in: matchingUsers.map((u) => u.id) } }] : []),
    ];
  }

  const [total, redemptions, communityGroups] = await Promise.all([
    prisma.communityRedemption.count({ where }),
    prisma.communityRedemption.findMany({
      where,
      orderBy: { redeemedAt: 'desc' },
      take: limit,
    }),
    // Community directory over ALL redemptions (not query-filtered) — powers
    // the UI's community filter.
    prisma.communityRedemption.groupBy({
      by: ['communitySlug', 'communityName'],
      _count: { _all: true },
    }),
  ]);

  // Join the User display name where cheap: one batched lookup for the page.
  const userIds = Array.from(new Set(redemptions.map((r) => r.userId)));
  const users = userIds.length
    ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } })
    : [];
  const nameByUserId = new Map(users.map((u) => [u.id, u.name]));

  const communities = communityGroups
    .map((g) => ({ slug: g.communitySlug, name: g.communityName, count: g._count._all }))
    .sort((a, b) => b.count - a.count || a.slug.localeCompare(b.slug));

  return res.status(200).json({
    success: true,
    total,
    redemptions: redemptions.map((r) => ({
      userId: r.userId,
      email: r.email,
      name: nameByUserId.get(r.userId) ?? null,
      code: r.code,
      communityName: r.communityName,
      communitySlug: r.communitySlug,
      redeemedAt: r.redeemedAt.toISOString(),
    })),
    communities,
  });
}));

export default router;
