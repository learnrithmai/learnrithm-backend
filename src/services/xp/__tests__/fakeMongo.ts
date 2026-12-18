/**
 * A small in-memory stand-in for the raw Mongo commands services/xp uses
 * (find / insert / update / findAndModify / delete / createIndexes), plus the
 * few aggregation expressions the pipeline updates use.
 */
type Doc = Record<string, any>;

const get = (doc: Doc, path: string): any => path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), doc);
function set(doc: Doc, path: string, value: any): void {
  const keys = path.split(".");
  let o = doc;
  for (const k of keys.slice(0, -1)) o = o[k] ??= {};
  o[keys[keys.length - 1]] = value;
}

function matches(doc: Doc, filter: Doc): boolean {
  return Object.entries(filter).every(([path, cond]) => {
    const v = get(doc, path);
    if (cond && typeof cond === "object" && !Array.isArray(cond) && Object.keys(cond).some((k) => k.startsWith("$"))) {
      return Object.entries(cond).every(([op, arg]: [string, any]) => {
        switch (op) {
          case "$lt": return v != null && v < arg;
          case "$lte": return v != null && v <= arg;
          case "$gt": return v != null && v > arg;
          case "$gte": return v != null && v >= arg;
          case "$ne": return (v ?? null) !== (arg ?? null);
          case "$in": return arg.includes(v);
          default: throw new Error(`fakeMongo: unsupported operator ${op}`);
        }
      });
    }
    return (v ?? null) === (cond ?? null);
  });
}

/** Aggregation expressions used by pipeline updates: "$field", $max, $add, $ifNull, $cond, $gt. */
function evalExpr(doc: Doc, e: any): any {
  if (typeof e === "string" && e.startsWith("$")) return get(doc, e.slice(1));
  if (!e || typeof e !== "object" || Array.isArray(e)) return e;
  const [op, args] = Object.entries(e)[0] as [string, any[]];
  const a = (args as any[]).map((x) => evalExpr(doc, x));
  switch (op) {
    case "$max": return Math.max(...a.map(Number));
    case "$add": return a.reduce((s, x) => s + Number(x), 0);
    case "$ifNull": return a[0] ?? a[1];
    case "$cond": return a[0] ? a[1] : a[2];
    case "$gt": return a[0] > a[1];
    default: throw new Error(`fakeMongo: unsupported expression ${op}`);
  }
}

function apply(doc: Doc, update: Doc | Doc[], inserting: boolean): void {
  if (Array.isArray(update)) {
    for (const stage of update) {
      const before = structuredClone(doc);
      for (const [k, v] of Object.entries(stage.$set ?? {})) set(doc, k, evalExpr(before, v));
    }
    return;
  }
  for (const [k, v] of Object.entries(update.$set ?? {})) set(doc, k, v);
  for (const [k, v] of Object.entries(update.$inc ?? {})) set(doc, k, Number(get(doc, k) ?? 0) + Number(v));
  if (inserting) for (const [k, v] of Object.entries(update.$setOnInsert ?? {})) set(doc, k, v);
}

function seedFromQuery(q: Doc): Doc {
  const doc: Doc = {};
  for (const [k, v] of Object.entries(q)) {
    if (v === null || typeof v !== "object") set(doc, k, v);
  }
  return doc;
}

const dup = () => Object.assign(new Error("E11000 duplicate key error"), { code: 11000 });

export function createFakeMongo() {
  const cols = new Map<string, Map<string, Doc>>();
  const col = (name: string) => {
    if (!cols.has(name)) cols.set(name, new Map());
    return cols.get(name)!;
  };
  const sorted = (docs: Doc[], sort?: Doc) => {
    if (!sort) return docs;
    const keys = Object.entries(sort);
    return [...docs].sort((a, b) => {
      for (const [k, dir] of keys) {
        const x = get(a, k), y = get(b, k);
        if (x < y) return -1 * Number(dir);
        if (x > y) return 1 * Number(dir);
      }
      return 0;
    });
  };
  const upsertOne = (c: Map<string, Doc>, q: Doc, u: Doc): Doc => {
    const doc = seedFromQuery(q);
    apply(doc, u, true);
    if (doc._id === undefined) doc._id = `auto-${c.size + 1}`;
    if (c.has(doc._id)) throw dup();
    c.set(doc._id, doc);
    return doc;
  };

  const run = async (cmd: Doc): Promise<any> => {
    if (cmd.createIndexes) return { ok: 1 };
    if (cmd.find && typeof cmd.find === 'string') {
      const docs = sorted([...col(cmd.find).values()].filter((d) => matches(d, cmd.filter ?? {})), cmd.sort);
      return { cursor: { firstBatch: docs.slice(0, cmd.limit ?? docs.length).map((d) => structuredClone(d)) } };
    }
    if (cmd.insert) {
      const c = col(cmd.insert);
      const writeErrors: Doc[] = [];
      for (const d of cmd.documents) {
        if (c.has(d._id)) writeErrors.push({ code: 11000, errmsg: "E11000 duplicate key error" });
        else c.set(d._id, structuredClone(d));
      }
      return writeErrors.length ? { n: 0, writeErrors } : { n: cmd.documents.length };
    }
    if (cmd.update && !cmd.findAndModify) {
      const c = col(cmd.update);
      let n = 0;
      for (const { q, u, upsert } of cmd.updates) {
        const hit = [...c.values()].find((d) => matches(d, q));
        if (hit) {
          apply(hit, u, false);
          n++;
        } else if (upsert) {
          try {
            upsertOne(c, q, u);
            n++;
          } catch {
            return { n, writeErrors: [{ code: 11000, errmsg: "E11000 duplicate key error" }] };
          }
        }
      }
      return { n };
    }
    if (cmd.delete) {
      const c = col(cmd.delete);
      let n = 0;
      for (const { q } of cmd.deletes) {
        const hit = [...c.values()].find((d) => matches(d, q));
        if (hit) {
          c.delete(hit._id);
          n++;
        }
      }
      return { n };
    }
    if (cmd.findAndModify) {
      const c = col(cmd.findAndModify);
      const hit = sorted([...c.values()].filter((d) => matches(d, cmd.query)), cmd.sort)[0];
      if (hit) {
        const before = structuredClone(hit);
        apply(hit, cmd.update, false);
        return { value: cmd.new ? structuredClone(hit) : before };
      }
      if (cmd.upsert) {
        const doc = upsertOne(c, cmd.query, cmd.update);
        return { value: cmd.new ? structuredClone(doc) : null };
      }
      return { value: null };
    }
    throw new Error(`fakeMongo: unsupported command ${Object.keys(cmd)[0]}`);
  };

  return { run, col, cols };
}
