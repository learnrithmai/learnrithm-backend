import { vi } from 'vitest';

function matches(doc: any, filter: Record<string, any>): boolean {
  return Object.entries(filter ?? {}).every(([k, cond]) => {
    const v = doc[k] ?? null;
    if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
      if ('$ne' in cond) return v !== cond.$ne;
      if ('$gte' in cond) return v >= cond.$gte;
    }
    return v === cond;
  });
}

/** In-memory stand-in for the raw collection commands the study services use. */
export function fakeMongo() {
  const cols = new Map<string, Map<string, any>>();
  const col = (name: string) => {
    if (!cols.has(name)) cols.set(name, new Map());
    return cols.get(name)!;
  };
  const run = vi.fn(async (cmd: any) => {
    if (cmd.createIndexes) return { ok: 1 };
    if (cmd.find) {
      let rows = [...col(cmd.find).values()].filter((d) => matches(d, cmd.filter));
      const [sortKey, dir] = Object.entries(cmd.sort ?? {})[0] ?? [];
      if (sortKey) rows = rows.sort((a, b) => (a[sortKey] > b[sortKey] ? 1 : a[sortKey] < b[sortKey] ? -1 : 0) * Number(dir));
      return { cursor: { firstBatch: rows.slice(0, cmd.limit ?? 100).map((d) => JSON.parse(JSON.stringify(d))) } };
    }
    if (cmd.insert) {
      for (const d of cmd.documents) col(cmd.insert).set(d._id, JSON.parse(JSON.stringify(d)));
      return { ok: 1, n: cmd.documents.length };
    }
    if (cmd.findAndModify) {
      const cur = [...col(cmd.findAndModify).values()].find((d) => matches(d, cmd.query));
      if (!cur) return { value: null };
      Object.assign(cur, cmd.update.$set);
      return { value: { ...cur } };
    }
    if (cmd.update) {
      for (const u of cmd.updates) {
        const cur = [...col(cmd.update).values()].find((d) => matches(d, u.q));
        if (cur && u.u.$set) Object.assign(cur, JSON.parse(JSON.stringify(u.u.$set)));
      }
      return { ok: 1 };
    }
    if (cmd.delete) {
      let n = 0;
      for (const del of cmd.deletes) {
        const cur = [...col(cmd.delete).values()].find((d) => matches(d, del.q));
        if (cur) {
          col(cmd.delete).delete(cur._id);
          n++;
        }
      }
      return { ok: 1, n };
    }
    throw new Error('unexpected command ' + JSON.stringify(cmd));
  });
  return { col, run };
}
