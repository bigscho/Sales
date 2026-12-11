import { computeShowRate } from "@/lib/utils";

// Shared-calendar demos (admin@grassfed.tech, colin@grassfed.tech) keep
// Demo.closerId null until a Fireflies recording names who ran the call.
// Pre-call views list that bucket as Unassigned / Shared calendar. They do
// not add the demo, the close, or the cash to Colin or Matthew.

export const UNASSIGNED_CLOSER_ID = "unassigned";
export const UNASSIGNED_CLOSER_LABEL = "Unassigned";
export const SHARED_CALENDAR_LABEL = "Shared calendar";

export function closerDisplayLabel(name: string | null | undefined): string {
  const trimmed = name?.trim();
  if (trimmed) return trimmed;
  return `${UNASSIGNED_CLOSER_LABEL} · ${SHARED_CALENDAR_LABEL}`;
}

export function isUnassignedCloserId(id: string | null | undefined): boolean {
  return !id || id === UNASSIGNED_CLOSER_ID;
}

export type CloserBoardDemo = {
  closerId: string | null;
  status: string;
};

export type CloserBoardRow = {
  id: string;
  name: string;
  sharedCalendar: boolean;
  demos: number;
  shows: number;
  noShows: number;
  pending: number;
  cancelled: number;
  showRate: number;
  closes: number;
  closeRate: number;
  cashCents: number;
};

type Counts = { shows: number; noShows: number; pending: number; cancelled: number };

function emptyCounts(): Counts {
  return { shows: 0, noShows: 0, pending: 0, cancelled: 0 };
}

function addStatus(bucket: Counts, status: string) {
  if (status === "showed") bucket.shows++;
  else if (status === "no_show") bucket.noShows++;
  else if (status === "pending") bucket.pending++;
  else if (status === "cancelled") bucket.cancelled++;
}

function demoCount(counts: Counts): number {
  return counts.shows + counts.noShows + counts.pending + counts.cancelled;
}

/**
 * Closer scoreboard rows. Demos with a null closerId land on the Unassigned
 * row (shared calendar) and are excluded from every named closer's counts.
 * Closes and cash stay on the closer id that owns them — the Unassigned row
 * never receives either, so a shared-calendar booking cannot mint credit.
 */
export function buildCloserBoard(args: {
  closers: { id: string; name: string }[];
  demos: CloserBoardDemo[];
  closesByCloser: Record<string, number>;
  cashByCloser: Record<string, number>;
}): CloserBoardRow[] {
  const byCloser: Record<string, Counts> = {};
  const unassigned = emptyCounts();

  for (const demo of args.demos) {
    if (!demo.closerId) {
      addStatus(unassigned, demo.status);
      continue;
    }
    if (!byCloser[demo.closerId]) byCloser[demo.closerId] = emptyCounts();
    addStatus(byCloser[demo.closerId], demo.status);
  }

  const rows: CloserBoardRow[] = args.closers
    .map((closer) => {
      const counts = byCloser[closer.id] || emptyCounts();
      const closes = args.closesByCloser[closer.id] || 0;
      return {
        id: closer.id,
        name: closer.name,
        sharedCalendar: false,
        demos: demoCount(counts),
        ...counts,
        showRate: computeShowRate(counts.shows, counts.noShows, counts.cancelled),
        closes,
        closeRate: counts.shows > 0 ? closes / counts.shows : 0,
        cashCents: args.cashByCloser[closer.id] || 0,
      };
    })
    .filter((row) => row.demos > 0 || row.closes > 0 || row.cashCents !== 0);

  const unassignedDemos = demoCount(unassigned);
  if (unassignedDemos > 0) {
    rows.unshift({
      id: UNASSIGNED_CLOSER_ID,
      name: UNASSIGNED_CLOSER_LABEL,
      sharedCalendar: true,
      demos: unassignedDemos,
      ...unassigned,
      showRate: computeShowRate(unassigned.shows, unassigned.noShows, unassigned.cancelled),
      closes: 0,
      closeRate: 0,
      cashCents: 0,
    });
  }

  return rows;
}
