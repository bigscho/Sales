// Per-tab custom row order for the Missive sidebar. Pure merge/reorder helpers
// so polls can refresh card data without snapping Mia's arrangement back to
// time order. Persistence is localStorage keyed by tab + ET date.

export type SidebarOrderTab = "confirms" | "today" | "reschedules" | "solomon";

export interface OrderableRow {
  sourceKey: string;
  demoDate?: string | null;
  surfacedAt?: string | null;
}

export function orderStorageKey(tab: SidebarOrderTab, ymd: string): string {
  return `mdc_order:${tab}:${ymd}`;
}

export function parseSavedOrder(raw: string | null | undefined): string[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    const keys = parsed.filter((k): k is string => typeof k === "string" && k.length > 0);
    return keys.length ? keys : null;
  } catch {
    return null;
  }
}

export function chronoTime(row: OrderableRow): number {
  const iso = row.demoDate || row.surfacedAt;
  if (!iso) return Number.POSITIVE_INFINITY;
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? t : Number.POSITIVE_INFINITY;
}

export function sortChronological<T extends OrderableRow>(rows: T[]): T[] {
  return [...rows].sort((a, b) => {
    const dt = chronoTime(a) - chronoTime(b);
    if (dt !== 0) return dt;
    return a.sourceKey.localeCompare(b.sourceKey);
  });
}

/**
 * Keep Mia's saved order for rows that are still present. Newly arrived rows
 * append at the end in chronological order so a poll cannot scramble the
 * custom list. Missing/removed keys drop out. Null saved order means "use
 * the provided default order unchanged".
 */
export function mergeCustomOrder<T extends OrderableRow>(
  savedKeys: string[] | null | undefined,
  rows: T[],
  defaultOrder: T[] = rows
): T[] {
  if (!savedKeys || savedKeys.length === 0) return defaultOrder;
  const byKey = new Map(rows.map((r) => [r.sourceKey, r]));
  const kept: T[] = [];
  const seen = new Set<string>();
  for (const key of savedKeys) {
    const row = byKey.get(key);
    if (!row || seen.has(key)) continue;
    kept.push(row);
    seen.add(key);
  }
  const newcomers = sortChronological(rows.filter((r) => !seen.has(r.sourceKey)));
  return [...kept, ...newcomers];
}

/** Move `fromKey` so it lands at `toKey`'s current index. */
export function reorderKeys(keys: string[], fromKey: string, toKey: string): string[] {
  if (fromKey === toKey) return keys;
  const from = keys.indexOf(fromKey);
  const to = keys.indexOf(toKey);
  if (from < 0 || to < 0) return keys;
  const next = [...keys];
  next.splice(from, 1);
  next.splice(to, 0, fromKey);
  return next;
}

export function hasCustomOrder(savedKeys: string[] | null | undefined): boolean {
  return Array.isArray(savedKeys) && savedKeys.length > 0;
}
