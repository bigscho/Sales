// Pure list helpers for Solomon's private confirms page. Tomorrow's calls
// come first; today's past and cancelled demos stay available but collapsed.

export interface SolomonListCard {
  demoDate: string | null;
  confirmStatus: string;
  demoStatus: string | null;
}

export function isCancelledDemo(card: SolomonListCard): boolean {
  return card.confirmStatus === "cancelled" || card.demoStatus === "cancelled";
}

export function isPastDemo(card: SolomonListCard, now: Date): boolean {
  if (!card.demoDate) return false;
  const at = new Date(card.demoDate).getTime();
  return Number.isFinite(at) && at < now.getTime();
}

/** Today, split so the calls still ahead stay visible and the rest collapse. */
export function splitSolomonToday<T extends SolomonListCard>(
  items: T[],
  now: Date
): { upcoming: T[]; earlier: T[]; cancelled: T[] } {
  const upcoming: T[] = [];
  const earlier: T[] = [];
  const cancelled: T[] = [];
  for (const item of items) {
    if (isCancelledDemo(item)) cancelled.push(item);
    else if (isPastDemo(item, now)) earlier.push(item);
    else upcoming.push(item);
  }
  return { upcoming, earlier, cancelled };
}

/** Tomorrow: people still to call first, cancelled last. */
export function splitSolomonTomorrow<T extends SolomonListCard>(
  items: T[]
): { active: T[]; cancelled: T[] } {
  const active: T[] = [];
  const cancelled: T[] = [];
  for (const item of items) {
    if (isCancelledDemo(item)) cancelled.push(item);
    else active.push(item);
  }
  return { active, cancelled };
}

export function updatedAgoLabel(fetchedAtMs: number, nowMs: number): string {
  const seconds = Math.max(0, Math.floor((nowMs - fetchedAtMs) / 1000));
  if (seconds < 10) return "Updated just now";
  if (seconds < 60) return `Updated ${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `Updated ${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return `Updated ${hours} hr ago`;
}
