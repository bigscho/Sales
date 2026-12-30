import { NextRequest, NextResponse } from "next/server";
import { keepCalendlyEvent } from "@/lib/demo-coordinator/live-demos";
import { isCurrentCoordinatorDay } from "@/lib/demo-coordinator/et-days";
import { prisma } from "@/lib/db";
import { getWeekRange } from "@/lib/utils";
import { isSelfSourcedViaIdentity, LEAD_SOURCE_FED, LEAD_SOURCE_SELF } from "@/lib/lead-source";
import { resolveBookedByAttribution } from "@/lib/setter-match";
import { isDemoEventType, isSharedDemoCalendarEmail, provisionalCloserFromHost } from "@/lib/demo-calendars";
import { CLOSER_SOURCE_CALENDAR } from "@/lib/closer-from-transcript";
import { resolveCalendlyGoogleEventId } from "@/lib/calendly-google-event-id";

// Calendly sends: invitee.created, invitee.canceled
// GCal sync may have already created the booking with a different calendarEventId format.
// We check both by calendly ID and by email+date to avoid duplicates.

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const event = body.event; // "invitee.created" or "invitee.canceled"
    const payload = body.payload;

    if (!payload) {
      return NextResponse.json({ error: "No payload" }, { status: 400 });
    }

    const inviteeEmail = payload.email;
    let inviteeName = payload.name;
    const inviteeUri = payload.uri;
    const eventUri = payload.event;
    const tracking = payload.tracking || {};
    const rescheduled = payload.rescheduled || false;

    // Clean prospect name — Calendly sometimes includes closer name
    // "c c Schofield" or "Nick Mercado and Colin Schofield" → strip it
    if (inviteeName) {
      // Remove "and [Closer Name]" pattern
      inviteeName = inviteeName.replace(/\s+and\s+.*$/i, "").trim();
      // Dynamic: pull closer last names from DB + known spelling variants
      const closers = await prisma.teamMember.findMany({ where: { role: "closer" } });
      const closerLastNames = closers.flatMap(c => c.name.split(/\s+/).slice(1));
      const variants = ["Wittlesey", "Whittelsey", "Schofield", "Farrell"];
      for (const v of variants) {
        if (!closerLastNames.includes(v)) closerLastNames.push(v);
      }
      for (const ln of closerLastNames) {
        if (inviteeName.endsWith(` ${ln}`)) {
          inviteeName = inviteeName.slice(0, -(ln.length + 1)).trim();
        }
      }
    }

    const eventUuid = eventUri?.split("/scheduled_events/")[1]?.split("/")[0] || "";
    const calendlyId = `calendly_${eventUuid}`;

    // Fetch event details from Calendly API
    let demoDate: Date | null = null;
    let phone: string | null = null;
    let membershipEmails: string[] = [];
    let poolingType: string | null = null;
    let eventTypeOwnerEmail: string | null = null;
    let setterFromDescription: string | null = null;
    let eventTypeName: string | null = null;
    let listingAddress: string | null = null; // "Listing address / zip codes" custom Q&A
    let prospectTimezone: string | null = null; // IANA tz from invitee
    let googleEventId: string | null = null; // calendar_event.external_id — gcal cross-channel key

    const calendlyToken = process.env.CALENDLY_API_TOKEN;
    if (calendlyToken && eventUri) {
      try {
        const eventRes = await fetch(eventUri, {
          headers: { Authorization: `Bearer ${calendlyToken}` },
        });
        if (eventRes.ok) {
          const eventData = await eventRes.json();
          const resource = eventData.resource;
          demoDate = resource.start_time ? new Date(resource.start_time) : null;
          eventTypeName = resource.name || null;
          // Google Calendar event id for this meeting — the deterministic key the
          // gcal sync also stores, so both channels resolve the same booking.
          googleEventId = resource.calendar_event?.external_id || null;

          // Provisional closer comes from a personal closer EMAIL, never from
          // the profile display name. colin@grassfed.tech is named "Colin
          // Schofield" and must not be credited to Colin. Co-host memberships
          // are ignored except on a round robin, where the assigned host's
          // email is the calendar the booking landed on.
          const memberships = resource.event_memberships || [];
          membershipEmails = memberships
            .map((m: { user_email?: string }) => m.user_email)
            .filter((email: string | undefined): email is string => !!email);
          if (resource.event_type) {
            try {
              const etRes = await fetch(resource.event_type, {
                headers: { Authorization: `Bearer ${calendlyToken}` },
              });
              if (etRes.ok) {
                const etData = await etRes.json();
                const et = etData.resource;
                poolingType = et?.pooling_type || null;
                const ownerUri = et?.profile?.owner;
                if (ownerUri) {
                  const userRes = await fetch(ownerUri, {
                    headers: { Authorization: `Bearer ${calendlyToken}` },
                  });
                  if (userRes.ok) {
                    const userData = await userRes.json();
                    eventTypeOwnerEmail = userData.resource?.email || null;
                  }
                }
              }
            } catch { /* no provisional closer; the recording will credit the call */ }
          }

          // Parse "Booked by" from Calendly event description (if present)
          const eventDescription = resource.description || "";
          const bookedByMatch = eventDescription.match(/Booked\s+[Bb]y:?\s*([A-Za-z]+(?:\s+[A-Za-z]+)*)/i);
          if (bookedByMatch) {
            setterFromDescription = bookedByMatch[1].trim();
          }
        }

        if (inviteeUri) {
          const inviteeRes = await fetch(inviteeUri, {
            headers: { Authorization: `Bearer ${calendlyToken}` },
          });
          if (inviteeRes.ok) {
            const inviteeData = await inviteeRes.json();
            const qna = inviteeData.resource?.questions_and_answers || [];
            const phoneAnswer = qna.find((q: { question: string }) =>
              q.question.toLowerCase().includes("phone")
            );
            if (phoneAnswer) phone = phoneAnswer.answer;

            // "Listing address / zip codes" — drives the show-rate T-1 confirmation text
            const listingQ = qna.find((q: { question: string }) => {
              const ql = q.question.toLowerCase();
              return ql.includes("listing") || ql.includes("address") || ql.includes("zip");
            });
            if (listingQ?.answer?.trim()) listingAddress = listingQ.answer.trim();

            // Invitee timezone — used for prospect-local send timing
            prospectTimezone = inviteeData.resource?.timezone || null;

            // Also check Q&A for "Booked by" as a custom question
            if (!setterFromDescription) {
              const bookedByQ = qna.find((q: { question: string }) =>
                q.question.toLowerCase().includes("booked")
              );
              if (bookedByQ) setterFromDescription = bookedByQ.answer?.trim() || null;
            }

            // Check tracking/UTM for setter name as last resort
            const tracking2 = inviteeData.resource?.tracking || {};
            if (!setterFromDescription) {
              setterFromDescription = tracking2.utm_source || tracking2.utm_campaign || null;
            }
          }
        }
      } catch {
        // API call failed, continue with what we have
      }
    }

    // Google sometimes creates the calendar event a few seconds after Calendly
    // fires invitee.created, so the first read's external_id is null. Re-fetch
    // the scheduled event briefly. A still-null id or a failed call does not
    // fail the webhook — the booking is created either way and gcal can link later.
    if (!googleEventId && calendlyToken && eventUri) {
      googleEventId = await resolveCalendlyGoogleEventId({
        initialExternalId: null,
        eventUri,
        tokenConfigured: true,
        fetchEvent: async (uri) => {
          const res = await fetch(uri, {
            headers: { Authorization: `Bearer ${calendlyToken}` },
          });
          if (!res.ok) return { ok: false, externalId: null };
          const data = await res.json();
          const externalId = data?.resource?.calendar_event?.external_id;
          return { ok: true, externalId: typeof externalId === "string" ? externalId : null };
        },
      });
    }

    // === RECONNECT SEQUENCE (closer books a 2nd call; event type name contains
    // "reconnect"). Handled BEFORE the demo filter and BEFORE findExistingBooking
    // — a reconnect for a prospect with a live booking would otherwise be
    // absorbed as a reschedule of that booking (immutable-history split), and a
    // Booking row here would leak into setter activity/scoreboard/payroll/demos.
    // Creates a ReconnectSequence instead; the /api/reconnect/process cron sends
    // the touches. Never falls through to booking creation. ===
    if (event === "invitee.created" && eventTypeName?.toLowerCase().includes("reconnect")) {
      return handleReconnectCreated();
    }

    async function handleReconnectCreated() {
      // Replay guard — duplicate webhook delivery for the same Calendly event.
      const replaySeq = await prisma.reconnectSequence.findUnique({ where: { calendlyEventId: calendlyId } });
      if (replaySeq) {
        return NextResponse.json({ received: true, action: "reconnect_replay_ignored", reconnectId: replaySeq.id });
      }
      if (!demoDate) {
        // Calendly API fetch failed — no call time means nothing to schedule.
        await prisma.auditLog.create({
          data: {
            entityType: "reconnect",
            entityId: calendlyId,
            action: "reconnect_missing_time",
            newValue: JSON.stringify({ inviteeName, inviteeEmail }),
            performedBy: "calendly_webhook",
          },
        });
        return NextResponse.json({ received: true, action: "reconnect_missing_time" });
      }

      // Prior booking = the prospect's first call. Most recent LIVE row by email
      // (NOT findExistingBooking — that matcher is same-week-scoped), fallback
      // normalized-phone match. Phone alone is safe here because it only links
      // context (group routing, closer fallback), never merges identities.
      const norm10 = (p: string | null | undefined) => {
        const d = String(p || "").replace(/\D/g, "");
        return d.length >= 10 ? d.slice(-10) : null;
      };
      let originalBooking = null;
      if (inviteeEmail) {
        originalBooking = await prisma.booking.findFirst({
          where: { prospectEmail: { equals: inviteeEmail, mode: "insensitive" }, supersededAt: null },
          orderBy: { demoDate: "desc" },
          include: { demo: { include: { closer: true } } },
        });
      }
      const phone10 = norm10(phone);
      if (!originalBooking && phone10) {
        originalBooking = await prisma.booking.findFirst({
          where: { prospectPhone: { contains: phone10 }, supersededAt: null },
          orderBy: { demoDate: "desc" },
          include: { demo: { include: { closer: true } } },
        });
      }

      // Closer = the reconnect event's personal-calendar host (email, not
      // display name). Falls back to the original demo's closer below.
      let reconnectCloserId: string | null = null;
      const reconnectCloserName = provisionalCloserFromHost({
        eventTypeOwnerEmail,
        poolingType,
        membershipEmails,
      });
      if (reconnectCloserName) {
        const closer = await prisma.teamMember.findFirst({
          where: { name: { contains: reconnectCloserName, mode: "insensitive" }, role: "closer", isActive: true },
        });
        reconnectCloserId = closer?.id || null;
      }

      // Name fallback: reconnects are often booked on a minimal form with a
      // different email (personal vs work) and no phone, so email/phone miss the
      // prospect's first-call booking — that null originalBooking is what made
      // the Chris Spencer sequence unloggable and loop (2026-10-01). Match the
      // most recent live booking by exact name; if several people share a name,
      // only link when the reconnect's closer ran one of them (else leave null
      // rather than risk grabbing a stranger's booking).
      if (!originalBooking && inviteeName?.trim()) {
        const named = await prisma.booking.findMany({
          where: { prospectName: { equals: inviteeName.trim(), mode: "insensitive" }, supersededAt: null },
          orderBy: { demoDate: "desc" },
          include: { demo: { include: { closer: true } } },
          take: 10,
        });
        if (named.length === 1) {
          originalBooking = named[0];
        } else if (named.length > 1 && reconnectCloserId) {
          originalBooking = named.find((b) => b.demo?.closerId === reconnectCloserId) || null;
        }
      }

      if (!reconnectCloserId) reconnectCloserId = originalBooking?.demo?.closerId || null;

      // Only the latest reconnect per prospect stays active.
      if (inviteeEmail) {
        await prisma.reconnectSequence.updateMany({
          where: { status: "active", prospectEmail: { equals: inviteeEmail, mode: "insensitive" } },
          data: { status: "superseded" },
        });
      }

      const seq = await prisma.reconnectSequence.create({
        data: {
          calendlyEventId: calendlyId,
          prospectName: inviteeName || originalBooking?.prospectName || "Unknown",
          prospectEmail: inviteeEmail || originalBooking?.prospectEmail || null,
          // Minimal reconnect form is fine: fall back to the FIRST booking's
          // phone/tz so group matching + quiet hours still work.
          prospectPhone: phone || originalBooking?.prospectPhone || null,
          prospectTimezone: prospectTimezone || originalBooking?.prospectTimezone || null,
          callAt: demoDate,
          originalBookingId: originalBooking?.id || null,
          closerId: reconnectCloserId,
        },
      });

      await prisma.auditLog.create({
        data: {
          entityType: "reconnect",
          entityId: seq.id,
          action: "reconnect_created",
          newValue: JSON.stringify({
            name: seq.prospectName,
            email: seq.prospectEmail,
            callAt: demoDate,
            originalBookingId: originalBooking?.id || null,
            closerId: reconnectCloserId,
          }),
          performedBy: "calendly_webhook",
        },
      });

      return NextResponse.json({ received: true, action: "reconnect_created", reconnectId: seq.id });
    }

    // Filter: only process demo event types (skip onboarding, launch calls, quick calls, etc.)
    // The cold-email calendar ("Grassfed Cold Email: Just Listed/Sold/Closed")
    // is a demo. Onboarding is not, even when the title also says "just".
    if (eventTypeName && event === "invitee.created") {
      if (!isDemoEventType(eventTypeName)) {
        await prisma.auditLog.create({
          data: {
            entityType: "booking",
            entityId: "n/a",
            action: "calendly_non_demo_skipped",
            newValue: JSON.stringify({ eventType: eventTypeName, inviteeName, inviteeEmail }),
            performedBy: "calendly_webhook",
          },
        });
        return NextResponse.json({ received: true, action: "non_demo_skipped", eventType: eventTypeName });
      }
    }

    // Helper: find existing LIVE booking by calendly ID OR by email+date match.
    // Superseded rows (closed out by a later reschedule) are frozen history and
    // must never be matched/mutated — always resolve to the live successor instead.
    async function findExistingBooking() {
      // First try calendly ID
      const byCalendlyId = await prisma.booking.findUnique({
        where: { calendarEventId: calendlyId },
        include: { demo: true },
      });
      if (byCalendlyId && !byCalendlyId.supersededAt) return byCalendlyId;

      // Deterministic cross-channel key: calendar_event.external_id == the Google
      // event id the gcal sync keys on. Finds the SAME meeting even after the gcal
      // sync has overwritten calendarEventId (the duplicate-booking root cause), and
      // across reschedules (Calendly reuses the Google event). Resolve to the live row.
      if (googleEventId) {
        const byGoogle = await prisma.booking.findFirst({
          where: { googleEventId, supersededAt: null },
          orderBy: { demoDate: "desc" },
          include: { demo: true },
        });
        if (byGoogle) return byGoogle;
      }

      // Find by email + date (within 4 hour window to account for timezone shifts)
      if (inviteeEmail && demoDate) {
        const windowStart = new Date(demoDate.getTime() - 4 * 60 * 60 * 1000);
        const windowEnd = new Date(demoDate.getTime() + 4 * 60 * 60 * 1000);
        const byEmailDate = await prisma.booking.findFirst({
          where: {
            prospectEmail: { equals: inviteeEmail, mode: "insensitive" },
            demoDate: { gte: windowStart, lte: windowEnd },
            supersededAt: null,
          },
          include: { demo: true },
        });
        if (byEmailDate) return byEmailDate;
      }

      // Find by email alone (same week) — catches cases where time offset is large
      if (inviteeEmail) {
        const byEmail = await prisma.booking.findFirst({
          where: {
            prospectEmail: { equals: inviteeEmail, mode: "insensitive" },
            supersededAt: null,
          },
          orderBy: { demoDate: "desc" },
          include: { demo: true },
        });
        if (byEmail && demoDate) {
          // Only match if within same week. Inclusive of exactly 7 days:
          // "same slot, one week earlier/later" is the most common double-book
          // pattern and a strict < missed it by 0ms (Ilia Durham, 2026-09-01).
          const diff = Math.abs(new Date(byEmail.demoDate).getTime() - demoDate.getTime());
          if (diff <= 7 * 24 * 60 * 60 * 1000) return byEmail;
        }
      }

      // Find by name + date (fallback if no email match). This matcher decides
      // "same person" — a wrong match MERGES two different prospects (marks one
      // rescheduled, jumbles the other's identity), which is far worse than the
      // duplicate row a missed match creates. So it is deliberately strict:
      //
      //  1) WHOLE-token prefix match, not first-name prefix. "Nick Mercado" ↔
      //     "Nick Mercado Schofield" matches (the motivating case); "Jan Norris"
      //     ↔ "Janice Pruss" does NOT ("Jan" ≠ "Janice" as a whole token —
      //     2026-08-13: first-name startsWith merged those two real prospects
      //     booked 30 minutes apart).
      //  2) If both sides have an email and they differ, they are different
      //     people — UNLESS the phone matches too. Both channels capture the
      //     Calendly form phone, so same name + same phone survives typo'd,
      //     alias, and guest emails (soberlink@onesothebysrea.com rebooked as
      //     ...realty.com, 2026-08-26 — duplicate live rows). Phone alone never
      //     matches: office-mates share numbers (Rayburn/Luker, 2026-09-17).
      if (inviteeName && demoDate) {
        const windowStart = new Date(demoDate.getTime() - 4 * 60 * 60 * 1000);
        const windowEnd = new Date(demoDate.getTime() + 4 * 60 * 60 * 1000);
        const tokens = (s: string) => s.toLowerCase().replace(/[^a-z\s]/g, " ").split(/\s+/).filter(Boolean);
        const inviteeTokens = tokens(inviteeName);
        const sameNameStrict = (otherName: string) => {
          const otherTokens = tokens(otherName);
          if (inviteeTokens.length === 0 || otherTokens.length === 0) return false;
          const short = inviteeTokens.length <= otherTokens.length ? inviteeTokens : otherTokens;
          const long = short === inviteeTokens ? otherTokens : inviteeTokens;
          // A lone first name ("Jan") may only match exactly — never absorb "Jan Hart".
          if (short.length < 2 && long.length !== short.length) return false;
          return short.every((t, i) => t === long[i]);
        };
        if (inviteeTokens[0] && inviteeTokens[0].length > 2) {
          const windowCandidates = await prisma.booking.findMany({
            where: {
              demoDate: { gte: windowStart, lte: windowEnd },
              supersededAt: null,
            },
            include: { demo: true },
          });
          const norm10 = (p: string | null | undefined) => {
            const d = String(p || "").replace(/\D/g, "");
            return d.length >= 10 ? d.slice(-10) : null;
          };
          const inviteePhone10 = norm10(phone);
          const byNameDate = windowCandidates.find(
            (b) =>
              sameNameStrict(b.prospectName) &&
              (!(b.prospectEmail && inviteeEmail && b.prospectEmail.toLowerCase() !== inviteeEmail.toLowerCase()) ||
                (!!inviteePhone10 && norm10(b.prospectPhone) === inviteePhone10))
          );
          if (byNameDate) return byNameDate;
        }
      }

      return null;
    }

    // === HANDLE invitee.canceled ===
    if (event === "invitee.canceled") {
      // Reconnect cancels are matched by exact calendlyEventId and handled here
      // — returning early keeps the generic email-fallback matchers below from
      // cancelling the prospect's ORIGINAL pending demo by mistake.
      const reconnectSeq = await prisma.reconnectSequence.findUnique({ where: { calendlyEventId: calendlyId } });
      if (reconnectSeq) {
        if (reconnectSeq.status === "active") {
          // A reschedule-cancel also supersedes immediately (safer than waiting
          // for the paired created event): the new booking creates a fresh
          // active sequence; if it never arrives, a moved meeting gets no sends.
          await prisma.reconnectSequence.update({
            where: { id: reconnectSeq.id },
            data: { status: rescheduled ? "superseded" : "cancelled" },
          });
        }
        await prisma.auditLog.create({
          data: {
            entityType: "reconnect",
            entityId: reconnectSeq.id,
            action: rescheduled ? "reconnect_reschedule_pending" : "reconnect_cancelled",
            performedBy: "calendly_webhook",
          },
        });
        return NextResponse.json({
          received: true,
          action: rescheduled ? "reconnect_reschedule_pending" : "reconnect_cancelled",
        });
      }

      // If this cancel is for an event whose row was already superseded by a
      // reschedule, it's history — do NOT let the email fallback matchers cancel
      // the live successor's pending demo.
      // Creation can use a fuzzy time window to find a moved meeting.
      // Cancellation cannot: the same lead may already have a replacement.
      if (!eventUuid || (eventTypeName && !keepCalendlyEvent(eventTypeName))) {
        return NextResponse.json({ received: true, action: "non_demo_skipped" });
      }
      let existing = await prisma.booking.findUnique({
        where: { calendarEventId: calendlyId }, include: { demo: true },
      });
      if (existing?.supersededAt) {
        return NextResponse.json({ received: true, action: "canceled_superseded_ignored" });
      }
      if (!existing && demoDate && (googleEventId || (inviteeEmail && eventTypeName))) {
        // A Google mirror can have its own ID. Require the same slot and
        // unique identity, and never fall back to another Calendly event.
        const candidates = await prisma.booking.findMany({
          where: {
            supersededAt: null, demoDate,
            ...(googleEventId ? { googleEventId } : { prospectEmail: { equals: inviteeEmail, mode: "insensitive" } }),
            OR: [{ calendarEventId: null }, { calendarEventId: { not: { startsWith: "calendly_" } } }],
          },
          include: { demo: true }, take: 2,
        });
        if (candidates.length === 1) existing = candidates[0];
      }
      if (existing && existing.demo) {
        if (rescheduled) {
          // Don't mark as rescheduled yet — the invitee.created webhook will fire
          // next with the new time and update the booking's demoDate in place.
          // Just log that we received the cancellation.
          await prisma.auditLog.create({
            data: {
              entityType: "demo",
              entityId: existing.demo.id,
              action: "calendly_reschedule_pending",
              oldValue: JSON.stringify({ demoDate: existing.demoDate }),
              performedBy: "calendly_webhook",
            },
          });
        } else {
          // Only cancel demos that are still pending — never overwrite showed/no_show/rescheduled
          await prisma.demo.updateMany({
            where: { bookingId: existing.id, status: "pending" },
            data: { status: "cancelled", confirmedBy: "calendly_webhook", confirmedAt: new Date() },
          });
        }
      }

      // Missive demo coordinator: a TRUE cancel (not a reschedule-cancel) with no
      // other active demo in the next 14 days goes on today's reschedule queue.
      // Display-only; wrapped so a coordinator failure (including P2021 before
      // the migration is applied) never changes this webhook's response. The
      // cancellation.reason text is deliberately never stored.
      try {
        const { shouldQueueCalendlyCancel, hasOtherActiveDemoSoon, upsertRescheduleItem } =
          await import("@/lib/demo-coordinator/coordinator-items");
        const { canonicalSourceKey } = await import("@/lib/demo-coordinator/keys");
        const cancelEmail = existing?.prospectEmail || inviteeEmail || null;
        const cancelPhone = existing?.prospectPhone || phone || null;
        const cancelName = existing?.prospectName || inviteeName || "Unknown";
        const verified = existing?.demo
          ? ["pending", "cancelled"].includes(existing.demo.status)
          : !!(eventTypeName && demoDate && cancelEmail);
        const queue = verified && !rescheduled && shouldQueueCalendlyCancel({
          rescheduled,
          hasOtherActiveDemoSoon: await hasOtherActiveDemoSoon({
            email: cancelEmail, phone: cancelPhone, excludeCalendarEventId: calendlyId,
          }),
        });
        // Webhook retries can arrive the day after the cancellation.
        const canceledAt = new Date(payload.cancellation?.created_at ?? body.created_at ?? Date.now());
        if (queue && isCurrentCoordinatorDay(canceledAt, new Date())) {
          const { prodEmailFilterLookups } = await import("@/lib/demo-coordinator/email-filter-prod");
          const lookups = prodEmailFilterLookups();
          if ((cancelEmail && await lookups.findClientByEmail(cancelEmail)) || await lookups.findClientByName(cancelName)) {
            return NextResponse.json({ received: true, action: "canceled" });
          }
          const { lookupGroup } = await import("@/lib/confirmations/worklist");
          const cancelGroupId = existing ? await lookupGroup(existing.id, cancelPhone) : null;
          const item = await upsertRescheduleItem({
            now: canceledAt,
            inboundAt: payload.cancellation?.created_at || body.created_at ? canceledAt : undefined,
            sourceKey: canonicalSourceKey(
              existing && !existing.supersededAt
                ? { bookingId: existing.id }
                : { calendlyEventUuid: eventUuid || calendlyId }
            ),
            bookingId: existing && !existing.supersededAt ? existing.id : null,
            demoDate: existing?.demoDate ?? demoDate ?? null,
            prospectName: cancelName,
            prospectEmail: cancelEmail,
            prospectPhone: cancelPhone,
            listingAddress: existing?.listingAddress ?? null,
            groupId: cancelGroupId,
            rescheduleReason: "calendly_cancel",
            source: "calendly",
            addedBy: "calendly_webhook",
          });
          // Same-Day Reschedules + parent Demos when the group's thread is mapped.
          const { sameDayRescheduleLabelIds } = await import(
            "@/lib/demo-coordinator/missive-labels"
          );
          const labels = sameDayRescheduleLabelIds();
          if (!item.rebookedAt && labels.length && item.groupId) {
            const conv = await prisma.missiveConversation.findUnique({
              where: { groupId: item.groupId },
            });
            if (conv?.missiveConversationId) {
              const { setConversationLabelsBatch } = await import("@/lib/missive");
              await setConversationLabelsBatch([
                { id: conv.missiveConversationId, addSharedLabels: labels },
              ]);
            }
          }
        }
      } catch (err) {
        console.error(
          "coordinator cancel hook failed (webhook unaffected):",
          err instanceof Error ? err.message : "error"
        );
      }

      return NextResponse.json({ received: true, action: rescheduled ? "reschedule_pending" : "canceled" });
    }

    // === HANDLE invitee.created ===
    if (event === "invitee.created") {
      // Skip if this event was manually dismissed/deleted
      const dismissed = await prisma.dismissedEvent.findUnique({
        where: { calendarEventId: calendlyId },
      });
      if (dismissed) {
        return NextResponse.json({ received: true, action: "dismissed_skipped" });
      }

      const rawBookedBy = setterFromDescription || tracking.utm_source || tracking.utm_campaign || null;

      const existing = await findExistingBooking();
      if (existing) {
        // === IMMUTABLE-HISTORY MODEL ===
        // A row never leaves its week. Two cases:
        //  1) Same meeting arriving again (duplicate delivery / cross-channel echo):
        //     enrich missing contact fields only. NO bookedAt bump — bumping here used
        //     to silently migrate activity credit out of the original week.
        //  2) Real reschedule/rebook (time changed): freeze the old row where it sits
        //     (its week keeps the booking + outcome forever) and create a successor
        //     row in the new week, credited to the most-recent setter.
        const enrich: Record<string, unknown> = {};
        if (inviteeEmail && !existing.prospectEmail) enrich.prospectEmail = inviteeEmail;
        if (phone && !existing.prospectPhone) enrich.prospectPhone = phone;
        if (listingAddress && !existing.listingAddress) enrich.listingAddress = listingAddress;
        if (prospectTimezone && !existing.prospectTimezone) enrich.prospectTimezone = prospectTimezone;
        if (googleEventId && !existing.googleEventId) enrich.googleEventId = googleEventId;

        const isReschedule = !!demoDate && Math.abs(new Date(existing.demoDate).getTime() - demoDate.getTime()) > 60000;

        if (!isReschedule) {
          // Fill setter only if the row has none (never overwrite operator corrections
          // on a mere duplicate delivery). Do not mint a setter from a duplicate.
          if (!existing.setterId && rawBookedBy?.trim()) {
            const attributed = await resolveBookedByAttribution(rawBookedBy, { allowCreate: false });
            if (attributed.setterId) enrich.setterId = attributed.setterId;
          }
          if (Object.keys(enrich).length > 0) {
            await prisma.booking.update({ where: { id: existing.id }, data: enrich });
          }
          return NextResponse.json({ received: true, action: "duplicate_enriched", bookingId: existing.id });
        }

        // Replay guard: if this exact Calendly event already produced a row (live or
        // superseded), this webhook is a redelivery — never spawn another successor.
        const replay = await prisma.booking.findUnique({ where: { calendarEventId: calendlyId } });
        if (replay) {
          return NextResponse.json({ received: true, action: "replay_ignored", bookingId: replay.id });
        }

        // Most-recent setter gets credit for the rebook (falls back to previous setter).
        // Closers double as setters. A known alias that does not match a real member
        // does not mint a junk row — credit stays with the previous setter.
        let successorSetterId: string | null = existing.setterId;
        if (rawBookedBy?.trim()) {
          const attributed = await resolveBookedByAttribution(rawBookedBy, { allowCreate: true });
          if (attributed.setterId) successorSetterId = attributed.setterId;
        }

        const { start, end } = getWeekRange(demoDate!);
        const newWeek = await prisma.week.upsert({
          where: { weekStart: start },
          create: { weekStart: start, weekEnd: end },
          update: {},
        });

        // Freeze the old row. Terminal outcomes (showed / no_show / cancelled) are
        // untouchable; a still-pending demo is closed out as 'rescheduled' (excluded
        // from show rate — the meeting moved before it could happen).
        await prisma.booking.update({
          where: { id: existing.id },
          data: { supersededAt: new Date(), ...enrich },
        });
        if (existing.demo && existing.demo.status === "pending") {
          await prisma.demo.update({
            where: { id: existing.demo.id },
            data: { status: "rescheduled", confirmedBy: "reschedule_split", confirmedAt: new Date() },
          });
        }

        // Activity credit (bookedAt) stays anchored to the ORIGINAL booking. A
        // reschedule of a still-pending demo is the SAME booking moving to a new
        // time, not a new booking, so the successor inherits the original's
        // bookedAt — mirroring the gcal in-place drag path ("a drag is not a new
        // booking event"). Only a re-engagement AFTER a terminal outcome
        // (showed / no_show / cancelled) is a genuinely new meeting and earns a
        // fresh bookedAt on the day it was rebooked.
        const priorTerminal =
          !!existing.demo && ["showed", "no_show", "cancelled"].includes(existing.demo.status);
        const successorBookedAt = priorTerminal ? new Date() : existing.bookedAt ?? existing.createdAt;
        // A fresh bookedAt = a genuine new booking event (re-book after a terminal outcome)
        // and earns its own activity credit; an inherited bookedAt = the same meeting moved,
        // so it must not double-count. Mirrors the isBookingEvent backfill definition exactly.
        const successorIsBookingEvent =
          existing.bookedAt == null || successorBookedAt.getTime() !== existing.bookedAt.getTime();

        const successor = await prisma.booking.create({
          data: {
            weekId: newWeek.id,
            // The new invitee's name is the freshest identity — same rule as email/
            // phone below. Carrying the old row's name forward propagated Calendly's
            // browser-autofill mistakes: a setter booking two prospects back-to-back
            // got prospect A's name on prospect B's booking, then the corrected
            // rebook matched by email and kept the wrong name (Erica Anderson,
            // 2026-09-03). The frozen original keeps its name as history.
            prospectName: inviteeName?.trim() ? inviteeName : existing.prospectName,
            prospectEmail: inviteeEmail || existing.prospectEmail,
            prospectPhone: phone || existing.prospectPhone,
            listingAddress: listingAddress || existing.listingAddress,
            prospectTimezone: prospectTimezone || existing.prospectTimezone,
            googleEventId: googleEventId || existing.googleEventId,
            setterId: successorSetterId,
            bookedAt: successorBookedAt,
            isBookingEvent: successorIsBookingEvent,
            demoDate: demoDate!,
            calendarEventId: calendlyId,
            source: "calendly_webhook",
            // Lead source is fixed at the ORIGINAL booking (§4.6) — a reschedule
            // never changes fed vs self-sourced, no matter who handled it.
            leadSource: existing.leadSource,
            rescheduledFromId: existing.id,
          },
        });
        const successorCloserName = provisionalCloserFromHost({
          eventTypeOwnerEmail,
          poolingType,
          membershipEmails,
        });
        let successorCloserId: string | null = null;
        let successorCloserSource: string | null = null;
        if (successorCloserName) {
          const successorCloser = await prisma.teamMember.findFirst({
            where: { name: { contains: successorCloserName, mode: "insensitive" }, role: "closer", isActive: true },
          });
          successorCloserId = successorCloser?.id || null;
          successorCloserSource = successorCloserId ? CLOSER_SOURCE_CALENDAR : null;
        } else if (isSharedDemoCalendarEmail(eventTypeOwnerEmail)) {
          // Moved onto the cold-email or admin calendar. Don't carry the
          // previous closer forward just because that calendar is named Colin.
          successorCloserId = null;
        } else if (!eventTypeOwnerEmail && membershipEmails.length === 0) {
          // Host email didn't come back. Keep the previous credit until a
          // recording arrives rather than blanking a reschedule on an API miss.
          successorCloserId = existing.demo?.closerId || null;
          successorCloserSource = existing.demo?.closerSource || (successorCloserId ? CLOSER_SOURCE_CALENDAR : null);
        }
        await prisma.demo.create({
          data: {
            bookingId: successor.id,
            weekId: newWeek.id,
            closerId: successorCloserId,
            closerSource: successorCloserSource,
          },
        });

        await prisma.auditLog.create({
          data: {
            entityType: "booking",
            entityId: existing.id,
            action: "calendly_rescheduled_split",
            oldValue: JSON.stringify({ demoDate: existing.demoDate, demoStatus: existing.demo?.status, setterId: existing.setterId }),
            newValue: JSON.stringify({ successorId: successor.id, demoDate, setterId: successorSetterId }),
            performedBy: "calendly_webhook",
          },
        });

        return NextResponse.json({ received: true, action: "rescheduled_split", bookingId: successor.id });
      }

      const effectiveDate = demoDate || new Date();

      const { start, end } = getWeekRange(effectiveDate);
      const week = await prisma.week.upsert({
        where: { weekStart: start },
        create: { weekStart: start, weekEnd: end },
        update: {},
      });

      // Provisional closer from the personal calendar email. Shared calendars
      // (cold email, admin) stay uncredited until the recording is in.
      const closerName = provisionalCloserFromHost({
        eventTypeOwnerEmail,
        poolingType,
        membershipEmails,
      });
      let closerId: string | null = null;
      if (closerName) {
        const closer = await prisma.teamMember.findFirst({
          where: { name: { contains: closerName, mode: "insensitive" }, role: "closer", isActive: true },
        });
        closerId = closer?.id || null;
      }
      const closerSource = closerId ? CLOSER_SOURCE_CALENDAR : null;

      // "Booked by" naming a closer = the closer booked it themselves. On their
      // own calendar that's a self-sourced deal (contract §4.6). Closers double
      // as setters, so either way they take the setter credit (scoreboard
      // activity) — commission still keys off leadSource, and setter PAY is
      // role-gated, so this never pays them per-show. Known aliases never mint
      // a junk setter row (a short "Cal" must not create or match "Calendly").
      let setterId: string | null = null;
      let leadSource = LEAD_SOURCE_FED;
      if (rawBookedBy?.trim()) {
        const attributed = await resolveBookedByAttribution(rawBookedBy, { allowCreate: true });
        setterId = attributed.setterId;
        if (attributed.closerId && closerId && attributed.closerId === closerId) {
          leadSource = LEAD_SOURCE_SELF;
        } else if (isSelfSourcedViaIdentity(setterId, closerId)) {
          // Setter alias of the host closer (Ming = Matthew) → full-cycle self-sourced
          leadSource = LEAD_SOURCE_SELF;
        }
      }

      const booking = await prisma.booking.create({
        data: {
          weekId: week.id,
          prospectName: inviteeName || "Unknown",
          prospectEmail: inviteeEmail || null,
          prospectPhone: phone,
          listingAddress,
          prospectTimezone,
          googleEventId,
          setterId,
          bookedAt: new Date(),
          demoDate: effectiveDate,
          calendarEventId: calendlyId,
          source: "calendly_webhook",
          leadSource,
        },
      });

      await prisma.demo.create({
        data: {
          bookingId: booking.id,
          weekId: week.id,
          closerId,
          closerSource,
        },
      });

      await prisma.auditLog.create({
        data: {
          entityType: "booking",
          entityId: booking.id,
          action: "calendly_webhook_created",
          newValue: JSON.stringify({ name: inviteeName, email: inviteeEmail, date: effectiveDate, leadSource }),
          performedBy: "calendly_webhook",
        },
      });

      // Blast attribution — check if prospect was SMS-blasted in last 14 days
      try {
        const fourteenDaysAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
        const matchConditions = [];
        if (phone) matchConditions.push({ phone, lastContactedChannel: "ghl", lastContactedAt: { gte: fourteenDaysAgo } });
        if (inviteeEmail) matchConditions.push({ email: inviteeEmail.toLowerCase(), lastContactedChannel: "ghl", lastContactedAt: { gte: fourteenDaysAgo } });

        if (matchConditions.length > 0) {
          const blastMatch = await prisma.agent.findFirst({ where: { OR: matchConditions } });
          if (blastMatch) {
            await prisma.booking.update({ where: { id: booking.id }, data: { blastSourced: true } });
          }
        }
      } catch (err) {
        console.error("Blast attribution check failed:", err);
      }

      // Setter pigeon game — refresh today's score and award a tier-crossing credit.
      // Weekday-only, matching the previous gate around this block.
      if (setterId) {
        try {
          const { getSetterTodayBookings, checkAndFireTierCrossing, isWeekday } = await import("@/lib/setter-game");

          if (isWeekday()) {
            const { count } = await getSetterTodayBookings(setterId);
            await checkAndFireTierCrossing(setterId, count);
          }
        } catch (err) { console.error("setter score update failed:", err); }
      }

      return NextResponse.json({
        received: true,
        action: "created",
        booking: { id: booking.id, prospect: inviteeName, date: effectiveDate },
      });
    }

    return NextResponse.json({ received: true, action: "unhandled_event" });
  } catch (error) {
    console.error("Calendly webhook error:", error);
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

export async function GET() {
  return NextResponse.json({ status: "ok", webhook: "calendly" });
}
