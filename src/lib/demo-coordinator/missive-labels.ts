// Missive shared-label helpers for Mia's unified Demos inbox.
// Parent `Demos` (`MISSIVE_LABEL_MIA_INBOX_ID`) is applied alongside any of the
// four category subtags. Unset parent is a no-op so existing label-only
// behavior stays intact. These helpers never close, archive, or drop labels.

export type LabelEnv = { [key: string]: string | undefined };

function present(id: string | undefined | null): id is string {
  return typeof id === "string" && id.length > 0;
}

export function uniqueLabelIds(ids: Array<string | undefined | null>): string[] {
  const out: string[] = [];
  for (const id of ids) {
    if (present(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

export function miaInboxLabelId(env: LabelEnv = process.env): string | undefined {
  return present(env.MISSIVE_LABEL_MIA_INBOX_ID) ? env.MISSIVE_LABEL_MIA_INBOX_ID : undefined;
}

/**
 * Append parent Demos when at least one category/subtag label is present.
 * Empty input stays empty so a thread with no demo category is not parked in Demos.
 */
export function withMiaInboxParent(
  labelIds: Array<string | undefined | null>,
  env: LabelEnv = process.env
): string[] {
  const ids = uniqueLabelIds(labelIds);
  if (ids.length === 0) return ids;
  return uniqueLabelIds([...ids, miaInboxLabelId(env)]);
}

/** Demo Emails + parent Demos, or [] when the Demo Emails label is unset. */
export function demoEmailRouteLabelIds(env: LabelEnv = process.env): string[] {
  const demo = env.MISSIVE_LABEL_MIA_DEMO_EMAIL_ID;
  if (!present(demo)) return [];
  return withMiaInboxParent([demo], env);
}

/** Same-Day Reschedules + parent Demos when each id is configured. */
export function sameDayRescheduleLabelIds(env: LabelEnv = process.env): string[] {
  return withMiaInboxParent([env.MISSIVE_LABEL_SAME_DAY_RESCHEDULES_ID], env);
}

export interface CoordinatorLabelIds {
  today?: string;
  tomorrow?: string;
  sameDay?: string;
  miaInbox?: string;
}

export interface CoordinatorLabelSyncInput {
  demoDay: string | null;
  today: string;
  nextDemoDay: string;
  hasOpenReschedule: boolean;
  hasActivity?: boolean;
  labels: CoordinatorLabelIds;
}

/**
 * Label add/remove set for one linked SendBlue thread. Parent Demos stays on
 * through Tomorrow's Confirms → Today's Demos rollover, and comes off once
 * none of Today's Demos / Tomorrow's Confirms / Same-Day Reschedules apply.
 * Demo Emails is never added or removed here.
 */
export function coordinatorConversationLabelUpdate(
  input: CoordinatorLabelSyncInput
): { add: string[]; remove: string[] } {
  const add: string[] = [];
  const remove: string[] = [];
  const { labels } = input;
  const isToday = input.demoDay === input.today;
  const isNextDemoDay =
    !!input.demoDay && input.demoDay === input.nextDemoDay && input.nextDemoDay !== input.today;

  if (labels.today) {
    (isToday ? add : remove).push(labels.today);
  }
  if (labels.tomorrow) {
    (isNextDemoDay ? add : remove).push(labels.tomorrow);
  }
  if (labels.sameDay) {
    (input.hasOpenReschedule ? add : remove).push(labels.sameDay);
  }

  const keepParent = isToday || isNextDemoDay || input.hasOpenReschedule || input.hasActivity;
  if (labels.miaInbox) {
    (keepParent ? add : remove).push(labels.miaInbox);
  }

  return { add: uniqueLabelIds(add), remove: uniqueLabelIds(remove) };
}
