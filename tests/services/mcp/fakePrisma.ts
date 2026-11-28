/**
 * Minimal in-memory Prisma stand-in for the MCP tests. It implements only the
 * query shapes the MCP code uses (equality, null, Date, gt/gte/lt, in, not,
 * equals/contains with mode, isSet, OR/AND, compound unique keys, orderBy,
 * take) — and, unlike per-test vi.fn() stubs, really applies them, so the
 * single-use / rotation guarantees are exercised for real.
 */
import crypto from "node:crypto";

type Row = Record<string, any>;
type Where = Record<string, any>;

const COMPOUND_KEYS: Record<string, string[]> = {
  userId_courseIdentifier: ["userId", "courseIdentifier"],
};

function sameValue(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return a === b;
}

function compare(value: any, bound: any): number {
  const left = value instanceof Date ? value.getTime() : value;
  const right = bound instanceof Date ? bound.getTime() : bound;
  return left < right ? -1 : left > right ? 1 : 0;
}

function matchesField(value: any, cond: any): boolean {
  if (cond === null) return value === null || value === undefined;
  if (cond instanceof Date || typeof cond !== "object" || Array.isArray(cond)) return sameValue(value, cond);
  const insensitive = cond.mode === "insensitive";
  const norm = (v: any) => (insensitive && typeof v === "string" ? v.toLowerCase() : v);
  for (const [op, arg] of Object.entries(cond)) {
    switch (op) {
      case "mode":
        break;
      case "equals":
        if (!sameValue(norm(value), norm(arg))) return false;
        break;
      case "contains":
        if (typeof value !== "string" || !norm(value).includes(norm(arg))) return false;
        break;
      case "in":
        if (!(arg as any[]).some((item) => sameValue(norm(value), norm(item)))) return false;
        break;
      case "not":
        if (arg === null ? value === null || value === undefined : sameValue(value, arg)) return false;
        break;
      case "gt":
        if (value === null || value === undefined || compare(value, arg) <= 0) return false;
        break;
      case "gte":
        if (value === null || value === undefined || compare(value, arg) < 0) return false;
        break;
      case "lt":
        if (value === null || value === undefined || compare(value, arg) >= 0) return false;
        break;
      case "isSet":
        if ((value !== undefined) !== arg) return false;
        break;
      default:
        throw new Error(`fakePrisma: unsupported operator ${op}`);
    }
  }
  return true;
}

export function matches(row: Row, where: Where = {}): boolean {
  for (const [key, cond] of Object.entries(where)) {
    if (cond === undefined) continue;
    if (key === "OR") {
      if (!(cond as Where[]).some((sub) => matches(row, sub))) return false;
    } else if (key === "AND") {
      if (!(cond as Where[]).every((sub) => matches(row, sub))) return false;
    } else if (COMPOUND_KEYS[key]) {
      if (!COMPOUND_KEYS[key].every((field) => sameValue(row[field], cond[field]))) return false;
    } else if (!matchesField(row[key], cond)) {
      return false;
    }
  }
  return true;
}

function sortRows(rows: Row[], orderBy: any): Row[] {
  if (!orderBy) return rows;
  const [[field, direction]] = Object.entries(Array.isArray(orderBy) ? orderBy[0] : orderBy) as [string, string][];
  return [...rows].sort((a, b) => compare(a[field] ?? 0, b[field] ?? 0) * (direction === "desc" ? -1 : 1));
}

const objectId = () => crypto.randomBytes(12).toString("hex");

function collection(defaults: Row = {}) {
  const rows: Row[] = [];
  return {
    rows,
    async findUnique({ where }: { where: Where }) {
      return rows.find((row) => matches(row, where)) ?? null;
    },
    async findFirst({ where, orderBy }: { where?: Where; orderBy?: any } = {}) {
      return sortRows(rows.filter((row) => matches(row, where)), orderBy)[0] ?? null;
    },
    async findMany({ where, orderBy, take }: { where?: Where; orderBy?: any; take?: number } = {}) {
      const found = sortRows(rows.filter((row) => matches(row, where)), orderBy);
      return take ? found.slice(0, take) : found;
    },
    async create({ data }: { data: Row }) {
      const now = new Date();
      const row = { id: objectId(), createdAt: now, updatedAt: now, ...defaults, ...data };
      rows.push(row);
      return row;
    },
    async update({ where, data }: { where: Where; data: Row }) {
      const row = rows.find((candidate) => matches(candidate, where));
      if (!row) throw new Error("fakePrisma: record to update not found");
      Object.assign(row, data, { updatedAt: new Date() });
      return row;
    },
    async updateMany({ where, data }: { where: Where; data: Row }) {
      const hit = rows.filter((row) => matches(row, where));
      for (const row of hit) Object.assign(row, data, { updatedAt: new Date() });
      return { count: hit.length };
    },
    seed(data: Row) {
      const row = { id: objectId(), createdAt: new Date(), updatedAt: new Date(), ...defaults, ...data };
      rows.push(row);
      return row;
    },
  };
}

export function createFakePrisma() {
  return {
    mcpClient: collection(),
    mcpGrant: collection(),
    user: collection({ archived: false }),
    auditLog: collection(),
    quizResult: collection(),
    conceptMastery: collection(),
    concept: collection(),
    userProgress: collection(),
    streak: collection(),
    course: collection(),
    userCourse: collection(),
    topic: collection(),
    topicProgress: collection(),
    quizQuestion: collection(),
  };
}

export type FakePrisma = ReturnType<typeof createFakePrisma>;
