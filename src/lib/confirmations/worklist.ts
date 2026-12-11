// Confirmations worklist builder — computes the T-1 and day-of lists live from
// Booking/Demo + the ConfirmationSend log. Nothing here is cached: the case
// type, address variable and frozen count derive deterministically from the
// booking row, so what the rep sees is always current and exactly what sends.
import { prisma } from "@/lib/db";
import { isLive } from "@/lib/sendblue";
import { loadOptOutIndex, matchesOptOut, type OptOutIndex } from "./opt-out";
import {
  classifyListingInput,
  frozenCount,
  isCleanSingleAddress,
  t1MessageBody,
  renderDayOf,
  firstNameOf,
  formatDemoTime,
  type CaseType,
  type AddressSource,
  type DayOfVariant,
} from "./copy";
import {
  classifyInboundGroup,
  confirmationGroupWhere,
  internalGroupConfigFromEnv,
  internalGroupWrite,
  mergeParticipants,
  normalizeStoredParticipants,
  participantsToStore,
  pinnedInternalGroupIds,
  storedParticipantsLookNested,
  DOUBLE_ENCODED_JSON_PREFIX,
} from "./internal-group";

// === PHONE NORMALIZATION ===

/** Last 10 digits — good enough to match US numbers across formats. */
export function normalizePhone(p: string | number | null | undefined): string | null {
  // SendBlue returns some phone fields as numbers, not strings — coerce before
  // .replace or the whole group sync throws and silently persists nothing.
  const digits = String(p ?? "").replace(/\D/g, "");
  if (digits.length < 10) return digits || null;
  return digits.slice(-10);
}

// === ET DAY BOUNDARIES (mirrors api/demos/today) ===

export function etDayRange(offsetDays: number): { start: Date; end: Date } {
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const year = parseInt(parts.find((p) => p.type === "year")!.value);
  const month = parseInt(parts.find((p) => p.type === "month")!.value) - 1;
  const day = parseInt(parts.find((p) => p.type === "day")!.value);

  const etString = now.toLocaleString("en-US", { timeZone: "America/New_York" });
  const diffMs = now.getTime() - new Date(etString).getTime();

  const start = new Date(Date.UTC(year, month, day + offsetDays) + diffMs);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return { start, end };
}

// === ROW SHAPE ===

export type Touchpoint =
  | "t1"
  | "day_of"
  | "origination"
  | "reconnect_recap_email"
  | "reconnect_t1_text"
  | "reconnect_t1_email";

/** origination logs its match tier in the same variant column as day-of. */
export type SendVariant = DayOfVariant | "phone_matched" | "time_matched";

export interface WorklistRow {
  bookingId: string;
  prospectName: string;
  prospectFirstName: string;
  prospectPhone: string | null;
  prospectEmail: string | null;
  demoDate: string; // ISO
  demoTimeLabel: string; // prospect-local, e.g. "10:00 AM PDT"
  prospectTimezone?: string | null; // IANA, drives the send-window guard
  closerName: string | null;
  setterName: string | null;
  // Prospect's GCal invite RSVP (invitee-only, captured by the gcal sync).
  // Surfaced so the show-rate rep pushes for the accept on the call — it does
  // NOT change the SendBlue copy or send gating.
  inviteStatus: string | null;
  // T-1 variable resolution
  caseType: CaseType;
  addressVariable: string | null;
  addressSource: AddressSource;
  ambiguous: boolean;
  emailCount: number | null;
  // Message
  body: string;
  variant?: SendVariant; // day-of + origination
  // Send routing
  groupId: string | null;
  // State
  sendable: boolean;
  skipReason: string | null; // already_contacted | rescheduled_in | cancelled | no_phone
  blockReason: string | null; // no_group
  sendStatus: "not_sent" | "sent" | "failed" | "queued";
  sentDryRun: boolean;
  sentAt: string | null;
}

export interface ReadinessMetrics {
  windowDays: number;
  totalSent: number;
  editedCount: number;
  editRate: number | null;
  skippedCount: number;
  fallbackEdited: number;
  autoSentShare: number | null;
}

// === HELPERS ===

type BookingWithRels = Awaited<ReturnType<typeof fetchBookingsInRange>>[number];

async function fetchBookingsInRange(start: Date, end: Date) {
  return prisma.booking.findMany({
    where: {
      demoDate: { gte: start, lt: end },
      supersededAt: null,
    },
    include: {
      demo: { include: { closer: true } },
      setter: true,
    },
    orderBy: { demoDate: "asc" },
  });
}

/** DB area fallback: prospect's city from the Agent table, matched by email. */
async function lookupFallbackArea(email: string | null): Promise<string | null> {
  if (!email) return null;
  const agent = await prisma.agent.findFirst({
    where: { email: { equals: email, mode: "insensitive" } },
    select: { city: true, state: true },
  });
  return agent?.city || agent?.state || null;
}

/** Find the SendBlue group for a booking (by explicit match or phone). */
export async function lookupGroup(bookingId: string, phone: string | null): Promise<string | null> {
  const norm = normalizePhone(phone);
  const groupIds = pinnedInternalGroupIds(internalGroupConfigFromEnv().groups);
  // internal: false (and any pinned group id) keeps every coaching chat —
  // setters, closers, and any later entry — out of T-1, day-of, and reconnect.
  // Prospect rows are internal=false, so the phone / booking match below is
  // unchanged for them.
  const group = await prisma.sendblueGroup.findFirst({
    where: confirmationGroupWhere(bookingId, norm, groupIds),
    orderBy: { lastInboundAt: "desc" },
  });
  return group?.groupId || null;
}

/**
 * One-time repair for rows whose participants JSON is a nest of the same
 * roster appended on every sync. Idempotent: a flat row is not selected, and
 * a second pass writes nothing. Batched so one worklist load cannot have to
 * rewrite every bloated row. Returns how many rows were rewritten.
 */
export async function flattenNestedParticipantRows(
  lineNumber?: string | null,
  limit = 40
): Promise<number> {
  const rows = await prisma.sendblueGroup.findMany({
    where: {
      OR: [
        { participants: { contains: ",[" } },
        { participants: { startsWith: "[[" } },
        { participants: { startsWith: '"[' } },
        { participants: { startsWith: DOUBLE_ENCODED_JSON_PREFIX } },
        { participants: { contains: ",{" } },
      ],
    },
    select: { id: true, groupId: true, participants: true },
    orderBy: { updatedAt: "desc" },
    take: limit,
  });
  let updated = 0;
  for (const row of rows) {
    if (!storedParticipantsLookNested(row.participants)) continue;
    const next = normalizeStoredParticipants(row.participants, lineNumber);
    if (!next || next === row.participants) continue;
    if (storedParticipantsLookNested(next)) {
      console.error(`SendBlue group ${row.groupId} participants stayed nested after flatten; left unchanged`);
      continue;
    }
    await prisma.sendblueGroup.update({
      where: { id: row.id },
      data: { participants: next },
    });
    updated++;
  }
  return updated;
}

/**
 * Discover groups by polling SendBlue's message history (no webhook needed).
 * Runs before each worklist build; the inbound webhook, if configured, just
 * makes the same data arrive sooner. Never throws — a SendBlue hiccup
 * shouldn't take down the worklist. Also flattens a batch of already-nested
 * participant rows so older groups self-heal without a new message.
 */
export async function syncGroupsFromApi(): Promise<void> {
  try {
    const { listMessages, SENDBLUE_LINE } = await import("@/lib/sendblue");
    try {
      const flattened = await flattenNestedParticipantRows(SENDBLUE_LINE);
      if (flattened > 0) {
        console.log(`Flattened participants on ${flattened} SendBlue group(s)`);
      }
    } catch (err) {
      console.error("SendBlue participant flatten failed (sync continues):", err);
    }
    const msgs = await listMessages(500);
    const cfg = internalGroupConfigFromEnv();
    if (cfg.error) console.error(cfg.error);

    // group_id -> identifiers seen (phones and iMessage emails; the line is
    // stripped when the set is stored).
    const groups = new Map<string, { raw: unknown[]; lastInbound: string | null; sawParticipants: boolean }>();
    for (const m of msgs) {
      if (!m.group_id) continue;
      const entry = groups.get(m.group_id) || {
        raw: [] as unknown[],
        lastInbound: null,
        sawParticipants: false,
      };
      // Capture the WHOLE group roster, not just the sender. SendBlue's message
      // object carries a `participants` array of every member (E.164 or Apple
      // ID email); from_number is only whoever sent this one message (usually
      // the setter or our line), so matching a booking by the prospect's phone
      // fails if you store just that. An email sender's from_number is that
      // email and is kept the same way.
      if (Array.isArray(m.participants) && m.participants.length > 0) entry.sawParticipants = true;
      const candidates = [
        ...(Array.isArray(m.participants) ? m.participants : []),
        m.from_number,
        m.number,
        m.to_number,
      ];
      for (const c of candidates) {
        if (c) entry.raw.push(c);
      }
      if (!m.is_outbound && m.date_sent && (!entry.lastInbound || m.date_sent > entry.lastInbound)) {
        entry.lastInbound = m.date_sent;
      }
      groups.set(m.group_id, entry);
    }

    for (const [groupId, entry] of groups) {
      const numbers = participantsToStore(entry.raw, SENDBLUE_LINE);
      const existing = await prisma.sendblueGroup.findUnique({ where: { groupId } });
      // Phone classification only when a real participants array was seen.
      // from_number history alone is the setter, which is also true of prospect groups.
      const match = classifyInboundGroup({
        groupId,
        participants: numbers,
        participantsExplicit: entry.sawParticipants,
        lineNumber: SENDBLUE_LINE,
        groups: cfg.groups,
        alreadyInternal: existing?.internal === true,
        alreadyName: existing?.internalName,
      });
      const internal = match.internal;
      if (internal && !existing?.internal) {
        console.log(
          `SendBlue group ${groupId} classified as internal group "${match.name ?? "unnamed"}" during sync; excluded from worklists`
        );
      }
      // internalGroupWrite() is {} for prospect groups, so their columns are unchanged.
      const internalFields = internalGroupWrite(match);
      const merged = mergeParticipants(existing?.participants, entry.raw, SENDBLUE_LINE);
      if (existing) {
        await prisma.sendblueGroup.update({
          where: { groupId },
          data: {
            participants: JSON.stringify(merged),
            ...(entry.lastInbound ? { lastInboundAt: new Date(entry.lastInbound) } : {}),
            ...internalFields,
          },
        });
      } else {
        await prisma.sendblueGroup.create({
          data: {
            groupId,
            participants: JSON.stringify(numbers),
            // Coaching chat must not keep a setter number in prospectPhone.
            // Prospect creates still store numbers[0], same as before.
            prospectPhone: internal ? null : numbers[0] || null,
            lastInboundAt: entry.lastInbound ? new Date(entry.lastInbound) : null,
            ...(internal ? { internal: true, bookingId: null, internalName: match.name } : {}),
          },
        });
      }
    }
  } catch (err) {
    console.error("SendBlue group sync failed (worklist continues):", err);
  }
}

/**
 * "Ever texted this prospect this touchpoint" — the hard dedup gate. Counts
 * REAL sends only (dry runs don't mark a prospect as contacted).
 */
export async function everSent(
  touchpoint: Touchpoint,
  email: string | null,
  phone: string | null
): Promise<boolean> {
  const norm = normalizePhone(phone);
  const conds: object[] = [];
  if (email) conds.push({ prospectEmail: { equals: email, mode: "insensitive" } });
  if (norm) conds.push({ prospectPhone: { contains: norm } });
  if (conds.length === 0) return false;
  const hit = await prisma.confirmationSend.findFirst({
    where: { touchpoint, status: "sent", dryRun: false, OR: conds },
    select: { id: true },
  });
  return !!hit;
}

/**
 * Latest open claim for this booking+touchpoint — drives row status.
 * A live claim always wins, so a dry-run row cannot hide a real send.
 * While SENDBLUE_LIVE is on, a dry-run row does not block the real send.
 * Queued claims count: the text is already reserved and must not be sent again.
 */
async function latestSend(bookingId: string, touchpoint: Touchpoint) {
  const open = { bookingId, touchpoint, status: { in: ["queued", "sent", "failed"] } };
  const live = await prisma.confirmationSend.findFirst({
    where: { ...open, dryRun: false },
    orderBy: { createdAt: "desc" },
  });
  if (live) return live;
  if (isLive()) return null;
  return prisma.confirmationSend.findFirst({
    where: { ...open, dryRun: true },
    orderBy: { createdAt: "desc" },
  });
}

function statusOf(send: { status: string } | null): WorklistRow["sendStatus"] {
  if (send?.status === "sent" || send?.status === "failed" || send?.status === "queued") return send.status;
  return "not_sent";
}

// === T-1 WORKLIST (tomorrow's brand-new demos) ===

export async function buildT1Worklist(): Promise<WorklistRow[]> {
  await syncGroupsFromApi(); // learn any new setter-created groups first
  const { start, end } = etDayRange(1); // tomorrow ET
  const bookings = await fetchBookingsInRange(start, end);
  const optOuts = await loadOptOutIndex();
  const rows: WorklistRow[] = [];
  for (const b of bookings) {
    rows.push(await buildT1Row(b, optOuts));
  }
  return rows;
}

async function buildT1Row(b: BookingWithRels, optOuts: OptOutIndex): Promise<WorklistRow> {
  const fallbackArea = b.listingAddress ? null : await lookupFallbackArea(b.prospectEmail);
  const cls = classifyListingInput(b.listingAddress, fallbackArea);
  // The count is only spoken for one clean property. Other rows use the
  // generic fallback, which does not invent a number.
  const count = isCleanSingleAddress(cls) ? frozenCount(b.id) : null;
  const body = t1MessageBody(cls, count);

  const groupId = await lookupGroup(b.id, b.prospectPhone);
  const send = await latestSend(b.id, "t1");

  // Brand-new-only rule, layered:
  //  1. send-log (primary): ever really texted this prospect the T-1 ask -> skip
  //  2. reschedule flag (secondary): row exists because a demo moved -> skip
  //  3. cancelled -> skip
  let skipReason: string | null = null;
  const demoStatus = b.demo?.status || "pending";
  if (demoStatus === "cancelled") skipReason = "cancelled";
  else if (!send && (await everSent("t1", b.prospectEmail, b.prospectPhone))) skipReason = "already_contacted";
  else if (b.rescheduledFromId) skipReason = "rescheduled_in";
  else if (!b.prospectPhone) skipReason = "no_phone";
  if (skipReason !== "cancelled" && matchesOptOut(optOuts, b.prospectPhone, groupId)) {
    skipReason = "opted_out";
  }

  const blockReason = !skipReason && !groupId ? "no_group" : null;

  return {
    bookingId: b.id,
    prospectName: b.prospectName,
    prospectFirstName: firstNameOf(b.prospectName),
    inviteStatus: b.inviteStatus ?? null,
    prospectPhone: b.prospectPhone,
    prospectEmail: b.prospectEmail,
    demoDate: b.demoDate.toISOString(),
    demoTimeLabel: formatDemoTime(b.demoDate, b.prospectTimezone, b.prospectPhone),
    prospectTimezone: b.prospectTimezone ?? null,
    closerName: b.demo?.closer?.name || null,
    setterName: b.setter?.name || null,
    caseType: cls.caseType,
    addressVariable: cls.addressVariable,
    addressSource: cls.addressSource,
    ambiguous: cls.ambiguous,
    emailCount: count,
    body,
    groupId,
    sendable: !skipReason && !blockReason && !send,
    skipReason,
    blockReason,
    sendStatus: statusOf(send),
    sentDryRun: send?.dryRun ?? false,
    sentAt: send?.sentAt?.toISOString() || null,
  };
}

// === DAY-OF WORKLIST (everyone with a pending demo today) ===

export async function buildDayOfWorklist(): Promise<WorklistRow[]> {
  await syncGroupsFromApi(); // learn any new setter-created groups first
  const { start, end } = etDayRange(0); // today ET
  const bookings = await fetchBookingsInRange(start, end);
  const optOuts = await loadOptOutIndex();
  const rows: WorklistRow[] = [];
  const now = new Date(); // cron is hourly: never text about a demo that already started
  for (const b of bookings) {
    const demoStatus = b.demo?.status || "pending";
    if (demoStatus !== "pending") continue; // cancelled/showed/etc drop off
    if (b.demoDate.getTime() <= now.getTime()) continue; // demo time already passed
    rows.push(await buildDayOfRow(b, optOuts));
  }
  return rows;
}

async function buildDayOfRow(b: BookingWithRels, optOuts: OptOutIndex): Promise<WorklistRow> {
  // Variant keys off the send-log, not the reschedule flag: only someone who
  // actually RECEIVED a day-of before gets the "again" copy.
  const gotOneBefore = await everSent("day_of", b.prospectEmail, b.prospectPhone);
  const variant: DayOfVariant = gotOneBefore ? "again" : "standard";
  const demoTimeLabel = formatDemoTime(b.demoDate, b.prospectTimezone, b.prospectPhone);
  const body = renderDayOf({ variant, demoTimeLabel, firstName: firstNameOf(b.prospectName) });

  const groupId = await lookupGroup(b.id, b.prospectPhone);
  const send = await latestSend(b.id, "day_of");

  let skipReason = !b.prospectPhone ? "no_phone" : null;
  if (matchesOptOut(optOuts, b.prospectPhone, groupId)) skipReason = "opted_out";
  const blockReason = !skipReason && !groupId ? "no_group" : null;

  // No listing classification needed day-of, but keep the shape consistent.
  return {
    bookingId: b.id,
    prospectName: b.prospectName,
    prospectFirstName: firstNameOf(b.prospectName),
    inviteStatus: b.inviteStatus ?? null,
    prospectPhone: b.prospectPhone,
    prospectEmail: b.prospectEmail,
    demoDate: b.demoDate.toISOString(),
    demoTimeLabel,
    prospectTimezone: b.prospectTimezone ?? null,
    closerName: b.demo?.closer?.name || null,
    setterName: b.setter?.name || null,
    caseType: "area",
    addressVariable: null,
    addressSource: "none",
    ambiguous: false,
    emailCount: null,
    body,
    variant,
    groupId,
    sendable: !skipReason && !blockReason && !send,
    skipReason,
    blockReason,
    sendStatus: statusOf(send),
    sentDryRun: send?.dryRun ?? false,
    sentAt: send?.sentAt?.toISOString() || null,
  };
}

// === AUTOMATION READINESS (trailing window over real approvals) ===

export async function readinessMetrics(windowDays = 14): Promise<ReadinessMetrics> {
  const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);
  const sends = await prisma.confirmationSend.findMany({
    where: { touchpoint: "t1", createdAt: { gte: since } },
    select: { status: true, edited: true, autoSent: true, dryRun: true, addressSource: true },
  });
  const sent = sends.filter((s) => s.status === "sent");
  const skipped = sends.filter((s) => s.status === "skipped");
  const edited = sent.filter((s) => s.edited);
  const auto = sent.filter((s) => s.autoSent);
  return {
    windowDays,
    totalSent: sent.length,
    editedCount: edited.length,
    editRate: sent.length ? edited.length / sent.length : null,
    skippedCount: skipped.length,
    fallbackEdited: edited.filter((s) => s.addressSource === "db_fallback").length,
    autoSentShare: sent.length ? auto.length / sent.length : null,
  };
}
