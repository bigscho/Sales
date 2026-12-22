// Plain-English labels and Open Chat copy for the Missive sidebar. Kept pure
// so collapsed-row errors, timeouts, and stale thread-match races are unit-tested
// without rendering React.

export const OPEN_CHAT_TIMEOUT_MS = 10_000;
export const OPEN_CHAT_TIMEOUT_MESSAGE = "Still looking — try again";

/** Abort signal for a sidebar fetch. Omit timeoutMs for unbounded list/search/save calls. */
export function sidebarFetchSignal(
  timeoutMs?: number,
  existing?: AbortSignal | null
): AbortSignal | undefined {
  if (!timeoutMs || timeoutMs <= 0) return existing ?? undefined;
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!existing) return timeout;
  return AbortSignal.any([existing, timeout]);
}

/** Honest Missive-link coverage: only rows with a stored conversation id count. */
export function linkedMissiveThreadCount(
  items: Array<{ conversationId?: string | null }>
): number {
  return items.filter((item) => !!item.conversationId).length;
}

export type OpenChatReason =
  | "no_sendblue_group"
  | "internal_group"
  | "create_failed"
  | "bridge_disabled"
  | "unavailable"
  | string;

export function openChatReasonMessage(reason: string | null | undefined): string {
  switch (reason) {
    case "no_sendblue_group":
      return "No text thread yet for this prospect";
    case "internal_group":
      return "This is an internal team chat, not a prospect thread";
    case "create_failed":
      return "Could not create the text thread — try again";
    case "bridge_disabled":
      return "Missive text bridge is turned off";
    case "unavailable":
      return "Could not open the text thread — try again";
    default:
      return "Could not open the text thread";
  }
}

export function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: string }).name;
  return name === "TimeoutError" || name === "AbortError";
}

export function openChatFailureMessage(err: unknown): string {
  if (isTimeoutError(err)) return OPEN_CHAT_TIMEOUT_MESSAGE;
  return "Could not open the text thread";
}

/** Ignore a thread-match response that belongs to an older conversation click. */
export function shouldApplyThreadMatch(requestId: number, currentId: number): boolean {
  return requestId === currentId;
}

const RESCHEDULE_REASON_LABELS: Record<string, string> = {
  calendly_cancel: "Calendly canceled",
  keyword: "Asked to reschedule by text",
  no_show: "No-show",
  email: "Emailed to reschedule",
  manual: "Added manually",
  cancelled: "Canceled",
  canceled: "Canceled",
};

const CONFIRM_STATUS_LABELS: Record<string, string> = {
  pending: "Needs call",
  confirmed: "Confirmed",
  no_answer: "No answer",
  cancelled: "Canceled",
  canceled: "Canceled",
  reschedule_requested: "Reschedule requested",
};

export function formatRescheduleReason(reason: string | null | undefined): string | null {
  if (!reason) return null;
  return RESCHEDULE_REASON_LABELS[reason] || reason.replace(/_/g, " ");
}

export function formatConfirmStatus(status: string | null | undefined): string {
  if (!status) return "Needs call";
  return CONFIRM_STATUS_LABELS[status] || status.replace(/_/g, " ");
}

export function sendblueCoverageLabel(linked: number, total: number): string {
  if (total <= 0) return "No demos on this list";
  return `${linked} of ${total} have text threads linked`;
}

export function collapsedChatStatus(opts: {
  busy: boolean;
  message: string | null;
}): string | null {
  if (opts.busy) return "Looking up text thread…";
  return opts.message;
}
