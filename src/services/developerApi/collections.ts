/**
 * Developer API storage: MongoDB collections reached with raw commands
 * (prisma.$runCommandRaw), so nothing here is in prisma/schema.prisma (the
 * schema is shared with the web and mobile apps and stays untouched).
 *
 * Every collection is prefixed `devapi_`. Documents use string `_id`s and
 * plain numbers for timestamps (ms), so no BSON-only types cross the boundary.
 *
 * `Coll` is the small surface the store needs. MongoColl talks to Mongo;
 * MemoryColl implements the same operators in memory for tests.
 */
import prisma from '@/config/db/prisma';

export type Doc = Record<string, any> & { _id: string };
export type Filter = Record<string, any>;
export interface Update {
  $set?: Record<string, any>;
  $inc?: Record<string, number>;
  $setOnInsert?: Record<string, any>;
}
export interface FindOptions {
  sort?: Record<string, 1 | -1>;
  limit?: number;
  skip?: number;
}

export interface Coll {
  /** False when a document with this _id already exists. */
  insert(doc: Doc): Promise<boolean>;
  findOne(filter: Filter): Promise<Doc | null>;
  find(filter: Filter, options?: FindOptions): Promise<Doc[]>;
  /** Applies the update atomically and returns the document after it (null when nothing matched and upsert is off). */
  findAndModify(filter: Filter, update: Update, upsert?: boolean): Promise<Doc | null>;
  deleteMany(filter: Filter): Promise<void>;
}

export const MAX_FIND = 500;

/** Prisma returns some numbers as extended JSON ({ $numberLong: "…" }); flatten them. */
export function plain(value: any): any {
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 1) {
      const k = keys[0];
      if (k === '$numberLong' || k === '$numberInt' || k === '$numberDouble' || k === '$numberDecimal') return Number(value[k]);
      if (k === '$oid') return String(value[k]);
    }
    const out: Record<string, any> = {};
    for (const k of keys) out[k] = plain(value[k]);
    return out;
  }
  return value;
}

export class MongoColl implements Coll {
  constructor(private readonly name: string) {}

  private run(command: Record<string, unknown>): Promise<any> {
    return (prisma as any).$runCommandRaw(command);
  }

  async insert(doc: Doc): Promise<boolean> {
    const res = await this.run({ insert: this.name, documents: [doc] });
    const errors = res?.writeErrors as Array<{ code?: number; errmsg?: string }> | undefined;
    if (errors?.length) {
      if (plain(errors[0].code) === 11000) return false;
      throw new Error(`devapi insert failed: ${errors[0].errmsg ?? 'write error'}`);
    }
    return true;
  }

  async findOne(filter: Filter): Promise<Doc | null> {
    return (await this.find(filter, { limit: 1 }))[0] ?? null;
  }

  async find(filter: Filter, options: FindOptions = {}): Promise<Doc[]> {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), MAX_FIND);
    const res = await this.run({
      find: this.name,
      filter,
      ...(options.sort ? { sort: options.sort } : {}),
      ...(options.skip ? { skip: options.skip } : {}),
      limit,
      batchSize: limit,
      singleBatch: true,
    });
    return plain(res?.cursor?.firstBatch ?? []) as Doc[];
  }

  async findAndModify(filter: Filter, update: Update, upsert = false): Promise<Doc | null> {
    const res = await this.run({ findAndModify: this.name, query: filter, update, new: true, upsert });
    return res?.value ? (plain(res.value) as Doc) : null;
  }

  async deleteMany(filter: Filter): Promise<void> {
    await this.run({ delete: this.name, deletes: [{ q: filter, limit: 0 }] });
  }
}

function matches(doc: Doc, filter: Filter): boolean {
  for (const [key, cond] of Object.entries(filter)) {
    const value = doc[key];
    if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
      for (const [op, arg] of Object.entries(cond as Record<string, any>)) {
        if (op === '$lt' && !(value < arg)) return false;
        if (op === '$lte' && !(value <= arg)) return false;
        if (op === '$gt' && !(value > arg)) return false;
        if (op === '$gte' && !(value >= arg)) return false;
        if (op === '$ne' && value === arg) return false;
      }
    } else if (value !== cond) return false;
  }
  return true;
}

export class MemoryColl implements Coll {
  readonly docs = new Map<string, Doc>();

  async insert(doc: Doc): Promise<boolean> {
    if (this.docs.has(doc._id)) return false;
    this.docs.set(doc._id, structuredClone(doc));
    return true;
  }

  async findOne(filter: Filter): Promise<Doc | null> {
    return (await this.find(filter, { limit: 1 }))[0] ?? null;
  }

  async find(filter: Filter, options: FindOptions = {}): Promise<Doc[]> {
    let out = [...this.docs.values()].filter((d) => matches(d, filter));
    const sort = Object.entries(options.sort ?? {});
    if (sort.length) {
      out.sort((a, b) => {
        for (const [k, dir] of sort) {
          if (a[k] === b[k]) continue;
          return (a[k] < b[k] ? -1 : 1) * dir;
        }
        return 0;
      });
    }
    out = out.slice(options.skip ?? 0, (options.skip ?? 0) + Math.min(options.limit ?? 100, MAX_FIND));
    return structuredClone(out);
  }

  async findAndModify(filter: Filter, update: Update, upsert = false): Promise<Doc | null> {
    let doc = [...this.docs.values()].find((d) => matches(d, filter));
    if (!doc) {
      if (!upsert) return null;
      const seed: Record<string, any> = {};
      for (const [k, v] of Object.entries(filter)) if (v === null || typeof v !== 'object') seed[k] = v;
      doc = { ...seed, ...(update.$setOnInsert ?? {}) } as Doc;
      this.docs.set(doc._id, doc);
    }
    Object.assign(doc, structuredClone(update.$set ?? {}));
    for (const [k, n] of Object.entries(update.$inc ?? {})) doc[k] = (doc[k] ?? 0) + n;
    return structuredClone(doc);
  }

  async deleteMany(filter: Filter): Promise<void> {
    for (const [id, d] of this.docs) if (matches(d, filter)) this.docs.delete(id);
  }
}
