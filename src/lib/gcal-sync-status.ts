// How a Google Calendar poll records calendars the service account cannot read.
// A 403/404 means that calendar is not shared. The other calendars still sync.
// The skip is a SyncLog failure (partial when something else was readable,
// error when every calendar was blocked) so a healthy-looking success row
// cannot hide a calendar that ingested nothing.

export type CalendarNotShared = {
  email: string;
  httpStatus: number;
};

export type GcalSyncLogStatus = "success" | "partial" | "error";

export function isCalendarNotSharedStatus(httpStatus: number): boolean {
  return httpStatus === 403 || httpStatus === 404;
}

export function formatCalendarNotShared(skip: CalendarNotShared): string {
  return `${skip.email} HTTP ${skip.httpStatus} (calendar not shared with the service account)`;
}

export function gcalSyncLogUpdate(args: {
  errors: string[];
  skippedNotShared: CalendarNotShared[];
  calendarsAttempted: number;
}): { status: GcalSyncLogStatus; errorMessage: string | null } {
  const parts = [
    ...args.errors,
    ...args.skippedNotShared.map(formatCalendarNotShared),
  ];
  if (parts.length === 0) {
    return { status: "success", errorMessage: null };
  }

  const accessible = Math.max(0, args.calendarsAttempted - args.skippedNotShared.length);
  // Not-shared calendars are a partial failure while any other calendar was
  // still polled. If every calendar was not shared, the poll ingested nothing.
  const status: GcalSyncLogStatus =
    args.skippedNotShared.length > 0 && accessible > 0 ? "partial" : "error";

  return {
    status,
    errorMessage: parts.join("; ").slice(0, 500),
  };
}

/**
 * The HTTP handler reports success when any calendar was still polled.
 * success is false only when every calendar was not shared (nothing ingested).
 * A hard API error on one calendar stays success: true — that calendar's
 * failure is already status "error" on SyncLog — so a 500 does not look like
 * the whole poll was aborted.
 */
export function gcalSyncSucceeded(args: {
  status: GcalSyncLogStatus;
  skippedCount: number;
  calendarsAttempted: number;
}): boolean {
  if (args.status === "success" || args.status === "partial") return true;
  return args.skippedCount < args.calendarsAttempted;
}
