/**
 * A source's transform: plain data that says how to shape the rows, run on
 * the server. Never code: there is nothing in it that can run.
 *
 *   {
 *     "root":   "data.items",                       where the rows are in a JSON answer
 *     "filter": [{ "field": "status", "op": "eq", "value": "won" }],
 *     "group":  { "by": ["region"], "aggregates": [{ "op": "sum", "field": "amount", "as": "total" }] },
 *     "fields": ["region", "total"],                which columns to keep (dotted paths reach inside)
 *     "rename": { "total": "Revenue" },
 *     "sort":   [{ "field": "Revenue", "dir": "desc" }],
 *     "limit":  10
 *   }
 *
 * Steps run in that order, whatever order the keys come in: root, filter,
 * group, fields, rename, sort, limit. So sort names the columns as renamed.
 * Filter ops: eq, ne, gt, gte, lt, lte, contains, in, exists, missing.
 * Aggregates: count (rows, or non-empty values of a field), sum, avg (to 2 decimals), min, max.
 *
 * No runtime imports beyond the limits, so tests load it directly.
 */

import { MAX_COLUMNS, TRANSFORM_MAX_STEPS } from "./source-limits.ts";

export type Row = Record<string, unknown>;

export const FILTER_OPS = ["eq", "ne", "gt", "gte", "lt", "lte", "contains", "in", "exists", "missing"] as const;
export const AGGREGATE_OPS = ["count", "sum", "avg", "min", "max"] as const;
type FilterOp = (typeof FILTER_OPS)[number];
type AggregateOp = (typeof AGGREGATE_OPS)[number];

export type Transform = {
  root?: string;
  filter?: Array<{ field: string; op: FilterOp; value?: unknown }>;
  group?: { by: string[]; aggregates: Array<{ op: AggregateOp; field?: string; as: string }> };
  fields?: string[];
  rename?: Record<string, string>;
  sort?: Array<{ field: string; dir: "asc" | "desc" }>;
  limit?: number;
};

const FIELD = /^[^\u0000-\u001f]{1,100}$/;
const KEYS = new Set(["root", "filter", "group", "fields", "rename", "sort", "limit"]);

export type ParsedTransform = { ok: true; transform: Transform | null } | { ok: false; error: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const field = (v: unknown): v is string => typeof v === "string" && FIELD.test(v);

/** Check a transform as sent (JSON). null or {} is no transform. */
export function parseTransform(v: unknown): ParsedTransform {
  if (v === undefined || v === null) return { ok: true, transform: null };
  if (!isObj(v)) return { ok: false, error: "transform must be an object" };
  for (const k of Object.keys(v)) if (!KEYS.has(k)) return { ok: false, error: `transform has an unknown step "${k}". Use root, filter, group, fields, rename, sort, limit.` };
  const t: Transform = {};
  let steps = 0;
  if (v.root !== undefined) {
    if (typeof v.root !== "string" || v.root.length > 200) return { ok: false, error: "transform.root must be a dotted path, like data.items" };
    if (v.root !== "") t.root = v.root;
  }
  if (v.filter !== undefined) {
    if (!Array.isArray(v.filter)) return { ok: false, error: "transform.filter must be a list" };
    t.filter = [];
    for (const f of v.filter) {
      if (!isObj(f) || !field(f.field)) return { ok: false, error: "each filter needs a field" };
      if (!(FILTER_OPS as readonly string[]).includes(String(f.op))) return { ok: false, error: `filter op must be one of ${FILTER_OPS.join(", ")}` };
      if (f.op === "in" && !Array.isArray(f.value)) return { ok: false, error: 'filter op "in" takes a list as value' };
      const value = f.value;
      if (value !== undefined && JSON.stringify(value).length > 2000) return { ok: false, error: "a filter value is too long" };
      t.filter.push({ field: f.field, op: f.op as FilterOp, ...(value !== undefined ? { value } : {}) });
      steps++;
    }
  }
  if (v.group !== undefined) {
    const g = v.group;
    if (!isObj(g) || !Array.isArray(g.by) || !g.by.every(field)) return { ok: false, error: "transform.group needs by: a list of fields" };
    if (!Array.isArray(g.aggregates)) return { ok: false, error: "transform.group needs aggregates: a list" };
    const aggregates: NonNullable<Transform["group"]>["aggregates"] = [];
    for (const a of g.aggregates) {
      if (!isObj(a) || !(AGGREGATE_OPS as readonly string[]).includes(String(a.op))) return { ok: false, error: `aggregate op must be one of ${AGGREGATE_OPS.join(", ")}` };
      if (a.op !== "count" && !field(a.field)) return { ok: false, error: `aggregate ${String(a.op)} needs a field` };
      if (a.field !== undefined && !field(a.field)) return { ok: false, error: "aggregate field must be a field name" };
      const as = a.as ?? (a.field ? `${a.op}_${a.field}` : String(a.op));
      if (!field(as)) return { ok: false, error: "aggregate as must be a column name" };
      aggregates.push({ op: a.op as AggregateOp, ...(typeof a.field === "string" ? { field: a.field } : {}), as });
      steps++;
    }
    t.group = { by: g.by as string[], aggregates };
    steps += g.by.length;
  }
  if (v.fields !== undefined) {
    if (!Array.isArray(v.fields) || !v.fields.every(field) || v.fields.length > MAX_COLUMNS) return { ok: false, error: `transform.fields must be a list of up to ${MAX_COLUMNS} field names` };
    if (v.fields.length > 0) t.fields = v.fields as string[];
    steps += v.fields.length > 0 ? 1 : 0;
  }
  if (v.rename !== undefined) {
    if (!isObj(v.rename) || !Object.entries(v.rename).every(([k, to]) => field(k) && field(to))) return { ok: false, error: "transform.rename maps field names to new names" };
    if (Object.keys(v.rename).length > MAX_COLUMNS) return { ok: false, error: "transform.rename has too many names" };
    t.rename = v.rename as Record<string, string>;
    steps += Object.keys(v.rename).length > 0 ? 1 : 0;
  }
  if (v.sort !== undefined) {
    const list = Array.isArray(v.sort) ? v.sort : [v.sort];
    t.sort = [];
    for (const s of list) {
      if (typeof s === "string" && field(s.replace(/^-/, ""))) {
        t.sort.push(s.startsWith("-") ? { field: s.slice(1), dir: "desc" } : { field: s, dir: "asc" });
      } else if (isObj(s) && field(s.field) && (s.dir === undefined || s.dir === "asc" || s.dir === "desc")) {
        t.sort.push({ field: s.field, dir: (s.dir as "asc" | "desc" | undefined) ?? "asc" });
      } else {
        return { ok: false, error: 'each sort is a field, "-field" for descending, or { field, dir }' };
      }
      steps++;
    }
  }
  if (v.limit !== undefined) {
    if (typeof v.limit !== "number" || !Number.isInteger(v.limit) || v.limit < 1 || v.limit > 100_000) return { ok: false, error: "transform.limit must be a whole number from 1" };
    t.limit = v.limit;
  }
  if (steps > TRANSFORM_MAX_STEPS) return { ok: false, error: `a transform can have up to ${TRANSFORM_MAX_STEPS} steps` };
  return { ok: true, transform: Object.keys(t).length === 0 ? null : t };
}

/** The value at a dotted path ("fields.Name", "items.0.id"); a key that has the dots in it wins. */
export function getPath(value: unknown, path: string): unknown {
  if (isObj(value) && path in value) return value[path];
  let cur: unknown = value;
  for (const part of path.split(".")) {
    if (Array.isArray(cur) && /^\d+$/.test(part)) cur = cur[Number(part)];
    else if (isObj(cur) && Object.prototype.hasOwnProperty.call(cur, part)) cur = cur[part];
    else return undefined;
  }
  return cur;
}

function num(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "" && /^[-+]?(\d[\d,]*\.?\d*|\.\d+)(e[-+]?\d+)?%?$/i.test(v.trim())) {
    const n = Number(v.trim().replace(/,/g, "").replace(/%$/, ""));
    return Number.isFinite(n) ? n : null;
  }
  if (typeof v === "boolean") return v ? 1 : 0;
  return null;
}

function same(a: unknown, b: unknown): boolean {
  const na = num(a);
  const nb = num(b);
  if (na !== null && nb !== null && typeof a !== "boolean" && typeof b !== "boolean") return na === nb;
  if (a === null || a === undefined) return b === null || b === undefined || b === "";
  return String(a) === String(b);
}

function compare(a: unknown, b: unknown): number {
  const empty = (v: unknown) => v === null || v === undefined || v === "";
  if (empty(a) || empty(b)) return empty(a) ? (empty(b) ? 0 : 1) : -1; // empty sorts last
  const na = num(a);
  const nb = num(b);
  if (na !== null && nb !== null) return na - nb;
  return String(a).localeCompare(String(b), "en", { numeric: true, sensitivity: "base" });
}

function matches(row: Row, f: NonNullable<Transform["filter"]>[number]): boolean {
  const v = getPath(row, f.field);
  switch (f.op) {
    case "exists":
      return v !== undefined && v !== null && v !== "";
    case "missing":
      return v === undefined || v === null || v === "";
    case "eq":
      return same(v, f.value);
    case "ne":
      return !same(v, f.value);
    case "gt":
      return v !== undefined && v !== null && compare(v, f.value) > 0;
    case "gte":
      return v !== undefined && v !== null && compare(v, f.value) >= 0;
    case "lt":
      return v !== undefined && v !== null && compare(v, f.value) < 0;
    case "lte":
      return v !== undefined && v !== null && compare(v, f.value) <= 0;
    case "contains": {
      const needle = String(f.value ?? "").toLowerCase();
      if (Array.isArray(v)) return v.some((x) => String(x).toLowerCase() === needle);
      return v !== undefined && v !== null && String(typeof v === "object" ? JSON.stringify(v) : v).toLowerCase().includes(needle);
    }
    case "in":
      return Array.isArray(f.value) && f.value.some((x) => same(v, x));
  }
}

function aggregate(rows: Row[], a: NonNullable<Transform["group"]>["aggregates"][number]): unknown {
  if (a.op === "count") {
    if (a.field === undefined) return rows.length;
    return rows.filter((r) => {
      const v = getPath(r, a.field!);
      return v !== undefined && v !== null && v !== "";
    }).length;
  }
  const values = rows.map((r) => getPath(r, a.field!)).filter((v) => v !== undefined && v !== null && v !== "");
  if (a.op === "min" || a.op === "max") {
    if (values.length === 0) return null;
    return values.reduce((best, v) => ((a.op === "min" ? compare(v, best) < 0 : compare(v, best) > 0) ? v : best));
  }
  const nums = values.map(num).filter((n): n is number => n !== null);
  const sum = nums.reduce((s, n) => s + n, 0);
  if (a.op === "sum") return round(sum);
  // An average to 2 decimals: 13.45, not 13.454602184.
  return nums.length === 0 ? null : Math.round((sum / nums.length) * 100) / 100;
}

/** Float sums (0.1 + 0.2) shown the way a person would write them. */
function round(n: number): number {
  return Math.round(n * 1e9) / 1e9;
}

/** Any JSON answer as rows: a list of objects as it is, a header row + lists, a lone object as one row. */
export function toRows(value: unknown): Row[] {
  if (Array.isArray(value)) {
    if (value.length > 0 && value.every(Array.isArray) && (value[0] as unknown[]).every((h) => typeof h === "string")) {
      const [head, ...rest] = value as unknown[][];
      return rest.map((r) => Object.fromEntries((head as string[]).map((h, i) => [h, r[i] ?? null])));
    }
    return value.map((v) => (isObj(v) ? v : { value: v }));
  }
  if (isObj(value)) return [value];
  if (value === null || value === undefined) return [];
  return [{ value }];
}

/** Run a transform over a source's answer (already parsed JSON, or rows from CSV). */
export function applyTransform(input: unknown, t: Transform | null): Row[] {
  let rows = toRows(t?.root ? getPath(input, t.root) : input);
  if (t === null) return rows;
  if (t.filter) for (const f of t.filter) rows = rows.filter((r) => matches(r, f));
  if (t.group) {
    const groups = new Map<string, Row[]>();
    for (const r of rows) {
      const key = JSON.stringify(t.group.by.map((b) => getPath(r, b) ?? null));
      const list = groups.get(key);
      if (list) list.push(r);
      else groups.set(key, [r]);
    }
    rows = [...groups.values()].map((list) => {
      const out: Row = {};
      for (const b of t.group!.by) out[b] = getPath(list[0], b) ?? null;
      for (const a of t.group!.aggregates) out[a.as] = aggregate(list, a);
      return out;
    });
  }
  if (t.fields) rows = rows.map((r) => Object.fromEntries(t.fields!.map((f) => [f, getPath(r, f) ?? null])));
  if (t.rename) {
    const map = t.rename;
    rows = rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [map[k] ?? k, v])));
  }
  if (t.sort && t.sort.length > 0) {
    const sorts = t.sort;
    rows = rows
      .map((r, i) => ({ r, i }))
      .sort((x, y) => {
        for (const s of sorts) {
          const d = compare(getPath(x.r, s.field), getPath(y.r, s.field));
          if (d !== 0) {
            // Empty values sort last in both directions.
            const ex = getPath(x.r, s.field);
            const ey = getPath(y.r, s.field);
            const blank = (v: unknown) => v === null || v === undefined || v === "";
            if (blank(ex) || blank(ey)) return d;
            return s.dir === "desc" ? -d : d;
          }
        }
        return x.i - y.i;
      })
      .map((x) => x.r);
  }
  if (t.limit !== undefined) rows = rows.slice(0, t.limit);
  return rows;
}

/** The columns of these rows, in the order they first appear, at most MAX_COLUMNS. */
export function columnsOf(rows: Row[]): string[] {
  const seen = new Set<string>();
  for (const r of rows) {
    for (const k of Object.keys(r)) {
      if (seen.size >= MAX_COLUMNS) return [...seen];
      seen.add(k);
    }
  }
  return [...seen];
}
