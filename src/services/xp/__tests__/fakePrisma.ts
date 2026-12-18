/** A tiny stateful stand-in for the few Prisma calls services/xp makes. */
type Row = Record<string, any>;

const big = (v: any) => (typeof v === "bigint" ? Number(v) : v);

function cond(v: any, c: any): boolean {
  v = big(v);
  if (c instanceof Date) return v instanceof Date && v.getTime() === c.getTime();
  if (c === null || typeof c !== "object") return (v ?? null) === (big(c) ?? null);
  return Object.entries(c).every(([op, arg]: [string, any]) => {
    const a = big(arg);
    const n = (x: any) => (x instanceof Date ? x.getTime() : x);
    switch (op) {
      case "gte": return v != null && n(v) >= n(a);
      case "gt": return v != null && n(v) > n(a);
      case "lte": return v != null && n(v) <= n(a);
      case "lt": return v != null && n(v) < n(a);
      case "not": return (v ?? null) !== (a ?? null);
      case "in": return a.includes(v);
      case "isSet": return (v !== undefined) === a;
      case "startsWith": return typeof v === "string" && v.startsWith(a);
      default: throw new Error(`fakePrisma: unsupported operator ${op}`);
    }
  });
}

export function where(row: Row, w: Row = {}): boolean {
  return Object.entries(w).every(([k, c]) => {
    if (k === "OR") return (c as Row[]).some((x) => where(row, x));
    return cond(row[k], c);
  });
}

function patch(row: Row, data: Row): void {
  for (const [k, v] of Object.entries(data)) {
    if (v && typeof v === "object" && !(v instanceof Date) && ("increment" in v || "decrement" in v)) {
      row[k] = Number(big(row[k]) ?? 0) + Number(big(v.increment ?? 0)) - Number(big(v.decrement ?? 0));
    } else {
      row[k] = big(v);
    }
  }
}

function table(key: string) {
  const rows: Row[] = [];
  let seq = 0;
  return {
    rows,
    findUnique: async ({ where: w }: any) => rows.find((r) => where(r, w)) ?? null,
    findFirst: async ({ where: w, orderBy }: any = {}) => {
      const hits = rows.filter((r) => where(r, w));
      if (orderBy) {
        const [k, dir] = Object.entries(orderBy)[0] as [string, string];
        hits.sort((a, b) => (a[k] > b[k] ? 1 : -1) * (dir === "desc" ? -1 : 1));
      }
      return hits[0] ?? null;
    },
    findMany: async ({ where: w, take }: any = {}) => rows.filter((r) => where(r, w)).slice(0, take ?? rows.length),
    count: async ({ where: w }: any = {}) => rows.filter((r) => where(r, w)).length,
    create: async ({ data }: any) => {
      if (data?.id != null && rows.some((r) => r.id === data.id)) throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
      const row: Row = { id: `${key}-${++seq}`, createdAt: new Date() };
      patch(row, data);
      rows.push(row);
      return row;
    },
    update: async ({ where: w, data }: any) => {
      const row = rows.find((r) => where(r, w));
      if (!row) throw new Error(`fakePrisma: ${key} row not found`);
      patch(row, data);
      return row;
    },
    updateMany: async ({ where: w, data }: any) => {
      const hits = rows.filter((r) => where(r, w));
      hits.forEach((r) => patch(r, data));
      return { count: hits.length };
    },
    upsert: async ({ where: w, create, update }: any) => {
      const row = rows.find((r) => where(r, w));
      if (row) {
        patch(row, update);
        return row;
      }
      const made: Row = { id: `${key}-${++seq}` };
      patch(made, create);
      rows.push(made);
      return made;
    },
  };
}

export function createFakePrisma() {
  const db: Record<string, any> = {
    user: table("user"),
    userProgress: table("progress"),
    xpEvent: table("xp"),
    userPowerUp: table("powerup"),
    subscription: table("sub"),
    course: table("course"),
    notificationLog: table("log"),
    userDailyTask: table("task"),
  };
  db.$transaction = async (arg: any) => (typeof arg === "function" ? arg(db) : Promise.all(arg));
  return db;
}
