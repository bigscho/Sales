# Grassfed Sales Dashboard — Complete Project Documentation

> **Last updated:** May 28, 2026
> **Deployed at:** barn.grsfd.ai (production branch: `main`)
> **Database:** Neon PostgreSQL via Prisma ORM

---

## What This Is

A real-time sales operations dashboard for Grassfed (cold email agency). Tracks the full sales pipeline: setter books demo → prospect shows up → closer runs demo → payment collected. Integrated with Calendly, Google Calendar, Stripe, and Fireflies.ai. The app does not post to Slack.

The sales team consists of:
- **Setters** (Ming, Luke, Jett) — book demos via cold calling
- **Closers** (Colin, Matthew, Will Farrell) — run demos and close deals. Will (`closer-will`) is the only comped closer (1099 contract, Aug 2026); Colin and Matthew are tracked for attribution but draw no pay. Mark departed Aug 2026 (`closer-mark`, isActive=false).
- **Show Rate Rep** (Belayneh) — ensures prospects show up to their demos

### Closer contract tracking (Aug 2026 — Will's 1099 contract)
- **Lead source (fed vs self-sourced), §4.6**: `Booking.leadSource` + `Deal.leadSource` (`fed` | `self_sourced`, default fed). Fixed at booking: when the Calendly/GCal "Booked by" field names the closer hosting the demo, the booking is `self_sourced`; everything else (setter name, blank, mismatched host) is `fed` — matching the contract's §4.12(b) presumption. Reschedule successors INHERIT the original row's leadSource; who handles a reschedule never changes it. Corrections: FED/SELF toggle on /demos (audit action `lead_source_update`) and /deals; a demo-side change syncs the linked deal. Convention: **when a closer books their own deal they type their own name in "Booked by"**.
- **Closer payroll** (`src/lib/payroll.ts` → `CLOSER_COMP`, keyed by TeamMember id): weekly commission on new-business cash collected that week (16% fed / 25% self; payments with effective customerStatus "returning" or revenueType "misc" excluded), clawback line for refunds/lost disputes within 60 days of collection (`Payment.refundedAt`, set by the Stripe webhook), and monthly base $3,500 emitted in the payroll week containing the month's last day — volume floor (<20 closes → $0) and quality floor (fed close rate <25% → −$200/full point, floor $1,500, applied only at 15+ fed demos showed).
- **Closer self-serve**: `/api/closer/stats` + "My Numbers" panel on /deals (closer role) — MTD closes, fed close rate, cash split, commission, projected base.
- **Closer view scoping**: closers double as setters — they see all demos, Bookings Today, and the scoreboard, but NO revenue figures (financial feed/day cash hidden on /demos; /api/deals scoped to their own deals, no unlinked-payments feed; dashboard + KPIs admin-only). Pages are read-mostly for them (status + FED/SELF edits; no add/delete/bulk/locks/reassign). Demo DELETE and day locks are admin-only server-side. All demo/deal edits audit-log the session user's name.
- **Shared calendars before the call (Dec 2026)**: `admin@grassfed.tech` and `colin@grassfed.tech` leave `Demo.closerId` null until Fireflies names the closer. Those demos stay visible as Unassigned / Shared calendar on `/demos` and as an Unassigned row on the closer scoreboard (`buildCloserBoard` in `src/lib/unassigned-closer.ts`; drill-down `?closerId=unassigned`). The row's closes and cash are 0 — do not credit Colin or Matthew from the calendar. A GCal 403/404 is SyncLog `partial` (other calendars still synced) or `error` (every calendar blocked), with each email and HTTP status in `errorMessage` (`gcalSyncLogUpdate`). When Calendly's `calendar_event.external_id` is null on `invitee.created`, `resolveCalendlyGoogleEventId` re-fetches for at most 2.5s and still creates the booking if the id never appears.
- **Cross-booking setter credit**: "Booked by: <closer>" on a different closer's calendar credits the booker as setter (fed); on their own calendar → self_sourced, no setter. Closer names never auto-create setter rows.
- **Pre-demo nurture sequence** (12 emails) is NOT this repo: grassfedlite on Railway (`app/api/routes/calendly.py`, org-scoped webhook at admin.grsfd.ai) schedules `demo_emails` sent via Resend. Event-type filtered like our webhook (farm|just|demo|e-mailers|setup, added 2026-08-12 after onboarding clients received nurture emails). New closer event types are covered automatically.

---

## Architecture Overview

```
Calendly ──webhook──→ /api/webhooks/calendly ──→ DB (Booking + Demo + weekday setter score)

Google Cal ──10min cron──→ /api/sync/gcal ──→ DB (reschedule detection, duplicate audit log)

Fireflies ──webhook──→ /api/webhooks/fireflies ──→ DB (mark showed)
           ──30min cron──→ /api/sync/fireflies

Stripe ──webhook──→ /api/webhooks/stripe ──→ DB (Payment, MRR events)

Dashboard ──60s auto-refresh──→ /api/demos, /api/kpis ──→ UI
```

---

## Database Schema

### TeamMember
```
id, name, role (setter|closer|show_rate_rep), tier (1-4),
slackUserId?, cumulativeShows, consecutive15PlusWeeks,
excludeFromLeaderboard (default false), isActive
```

### Week
```
id, weekStart (Monday UTC), weekEnd, status (draft|confirmed),
confirmedBy?, confirmedAt?, notes?
```

### Booking
```
id, weekId, prospectName, prospectEmail?, prospectPhone?,
setterId?, bookedAt?, demoDate, calendarEventId? (unique),
source (calendly_webhook|gcal_sync|manual). gcal_sync and manual both count toward scoreboard activity (see /api/scoreboard).
```

### Demo
```
id, bookingId (unique), weekId, closerId?,
status (pending|showed|no_show|cancelled|rescheduled),
confirmedBy?, confirmedAt?, firefliesTranscriptId?,
hasFirefliesRecording, notes?
```

### Deal
```
id, demoId? (unique), weekId, closerId?, prospectName,
prospectEmail?, stripeCustomerId?, stripeSubscriptionId?,
dealType (subscription|one_time), month1Cash (cents),
status (closed_won|closed_lost|pending|held), closedAt?
```

### Payment
```
id, dealId?, weekId?, stripePaymentIntentId? (unique),
stripeCustomerId?, amountCents, currency, status (succeeded|pending|failed),
paidAt, isMonth1, isSubscription,
revenueType (mrr|one_time|misc|unknown), revenueTypeOverride?,
customerStatus (new|returning|unknown), customerStatusOverride?,
customerName?, customerEmail?,
matchStatus (matched|unmatched|needs_review), matchReason?
```

### SetterDailyScore
```
id, setterId, date, bookings, pigeonTier, points,
tierCrossings (CSV: "4,9,12")
@@unique([setterId, date])
```

### DayLock
```
id, weekId, date, dayOfWeek, demoCount, showCount,
noShowCount, cancelledCount, cashCents, lockedBy, lockedAt
@@unique([weekId, date])
```
Show rate on locked days = showCount/(showCount+noShowCount+cancelledCount) — the one app-wide definition (`computeShowRate`), matching the scoreboard and payroll. `cancelledCount` added Sep 2026 (backfilled).

### DismissedEvent
```
id, calendarEventId (unique), reason, dismissedAt
```

### Also: PayrollRun, PayrollLineItem, Expense, ExpenseCategory, SyncLog, AuditLog

---

## Environment Variables (Vercel)

| Variable | Purpose |
|----------|---------|
| `DATABASE_URL` | Neon PostgreSQL connection string |
| `CALENDLY_API_TOKEN` | Calendly personal access token (colin@grsfd.co) |
| `GOOGLE_SERVICE_ACCOUNT_EMAIL` | `calendar-tracking@grassfed-calendar-tracking.iam.gserviceaccount.com` |
| `GOOGLE_SERVICE_ACCOUNT_KEY` | RSA private key for GCal service account |
| `STRIPE_WEBHOOK_SECRET` | Stripe webhook signing secret (whsec_...) |
| `STRIPE_SECRET_KEY` | Stripe secret key for API calls |
| `FIREFLIES_API_KEY` | Comma-separated. Colin's key is a Fireflies TEAM ADMIN key — verified Aug 2026 that it returns transcripts org-wide (Matthew, Danielle, Will incl.), so new closers need NO key change, just a seat in the Fireflies workspace. Mark's key still in the list is harmless dead weight. |
| `SLACK_*_WEBHOOK_URL` | Unused. The app no longer posts to Slack. Safe to delete `SLACK_WEBHOOK_URL`, `SLACK_CEO_WEBHOOK_URL`, `SLACK_SETTER_WEBHOOK_URL`, `SLACK_SHOWRATE_WEBHOOK_URL`, `SLACK_CLOSER_WEBHOOK_URL`, `SLACK_DATAVERIFICATION_WEBHOOK_URL`, `SLACK_NOSHOW_WEBHOOK_URL`. |
| `RECONNECT_LIVE` | Reconnect sequence kill-switch: unset = full dry-run (bodies logged, no sends); "true" = live |
| `RESEND_API_KEY` | Resend HTTP API key for reconnect emails (grsfd.co verified sending domain) |
| `ANTHROPIC_API_KEY` | UNUSED (AI recap cut 2026-09-29; set in prod, safe to delete). Optional fallback for Missive email-filter AI triage. |
| `RECONNECT_FROM_FALLBACK` | Optional from-address when a closer has no `TeamMember.email` (default colin@grsfd.co) |
| `MISSIVE_EMAIL_FILTER_ENABLED` | `true` records routing decisions for managed email and enables label additions and retries. Otherwise dry run |
| `MISSIVE_DEMO_EMAIL_CLEANUP` | Default off. Requires live email routing and Colin's approval to enable removal of stale managed labels |
| `MISSIVE_CATCHUP_SINCE` | ISO lower bound for SendBlue history, required for direct messages. Normal polling covers up to 48h and 300 messages |
| `MISSIVE_ORGANIZATION_ID` | Missive organization used for shared-label additions. Check this and all five label IDs before rollout |
| `MISSIVE_LABEL_MIA_DEMO_EMAIL_ID` | Shared Missive label applied when an email is routed to Mia |
| `MISSIVE_LABEL_MIA_INBOX_ID` | Optional parent `Demos` shared label (`da31e1b5-5e36-417d-9e83-84c33fc1b29a` in Production). Use only for today’s cancellation, decline and reschedule work (Eastern time). Keep confirmation calls and reference mail in separate views. Unset = no-op |
| `MISSIVE_EMAIL_FILTER_AI_API_KEY` | Optional AI key for triage of ambiguous replies linked to a demo; falls back to `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` |

---

## API Routes (30 endpoints)

### Webhooks (instant, event-driven)
| Route | Purpose |
|-------|---------|
| `POST /api/webhooks/calendly` | Calendly invitee.created/canceled → creates booking + demo, refreshes the weekday setter score. Identity matching: calendly ID → email+date → strict name+date; same name + same phone overrides the different-emails veto (typo'd/alias emails), phone alone never matches (Sep 2026) |
| `POST /api/webhooks/stripe` | payment_intent.succeeded → creates payment, classifies MRR/one-time + new/returning, auto-matches to demo |
| `POST /api/webhooks/fireflies` | Transcription completed → matches to demo, marks showed |
| `POST /api/webhooks/missive` | Signed custom-channel reply → SendBlue group or original direct line and prospect. Conflicting destinations fail closed |
| `POST /api/webhooks/missive-email-filter` | Four closer inboxes only. Exclude known clients, require a demo and assess the latest unquoted text or calendar change. An explicit invitee decline or event cancellation can override an update or confirmation subject. Label only |
| `GET /api/missive-sidebar/refresh` | Every 10 min, catch up SendBlue groups and direct messages, refresh demos, sync shared labels, retry early email and reconcile managed Demo Emails |

Migration `20261230170000_missive_demo_routing` adds `DemoCoordinatorItem.verifiedDemoAt`, demo attribution and direct reply addresses on `MissiveConversation`, plus `MissiveDemoEmail` and `MissiveDemoRetry`. No new message bodies. The Calendly cancellation hook checks the original cancellation day before adding work. Only the specific event or a unique calendar mirror at the same time can cancel a booking. Late booking sync carries over coordinator notes, call attempts, requests and conversation links. Retry order uses `MissiveDemoRetry.lastAttemptAt`. The refresh expires work at the Eastern day boundary and keeps Next Demo Day calls separate. See the [routing and approval guide](docs/demo-inbox/README.md). Never close, archive, delete or touch Gmail.

### Sync Crons (scheduled polling)
| Route | Schedule | Purpose |
|-------|----------|---------|
| `/api/sync/gcal` | Every 10 min | GCal service account reads active closer calendars (Colin + Matthew), detects reschedules, captures invite RSVP. Twin dedup matches ALL external attendee emails + name-with-phone-override (Sep 2026); "Canceled:"-renamed events cancel-don't-mint; `flagDuplicatePairs()` records any two live same-person rows within an hour (once per pair, AuditLog `duplicate_pair_flagged`) |
| `/api/sync/fireflies` | Every 30 min | Fetches transcripts, auto-marks shows, flags missing transcripts |
| `/api/sync` | Every 15 min | Legacy Stripe + Calendar sync |

Slack posting routes and their crons are gone (`/api/slack`, `/api/slack/daily`, `/api/slack/ceo`, `/api/slack/setter/{morning,midday,eod,confirm}`, `/api/slack/showrate/weekly`, `/api/slack/closer/verify`, `/api/sync/leaderboard`). `/api/ceo/audit` still returns a financial snapshot when called; its daily cron was removed because the snapshot was only posted to Slack and is not saved. `/api/verify` and `/api/verify/admin` still save confirmations, flags, and the week lock.

### Admin / Diagnostic
| Route | Methods | Purpose |
|-------|---------|---------|
| `/api/admin/lookup` | GET | Look up booking by name/email, optionally fix status/date |
| `/api/admin/setter-audit` | GET, POST | Find/correct bookings whose `setterId` disagrees with the latest Calendly "Booked by" (rebooking attribution backfill) |
| `/api/debug` | GET, POST | Booking/demo investigation + bulk fixes (fix_stale_noshows, fix_rescheduled_status, fix_dismissed_reschedule) |

### CRUD
| Route | Methods | Purpose |
|-------|---------|---------|
| `/api/demos` | GET, POST, PATCH, DELETE | Demo management, bulk confirm, status updates. Status writes are admin/closer-only; `showed`/`no_show` rejected before the meeting time (15-min grace). `bulk_confirm` is admin-only, skips not-yet-run demos + locked days, audit-logs per demo (Sep 2026 — was unauthenticated + unaudited, caused the phantom-shows incident) |
| `/api/demos/lock` | GET, POST, DELETE | Day locking system |
| `/api/deals` | GET, POST, PATCH | Deal management + unlinked payments |
| `/api/payments` | PATCH | Override revenue type, customer status, match to demo |
| `/api/team` | GET, POST, PATCH | Team member CRUD (name, role, tier, slackUserId) |
| `/api/weeks` | GET, POST | Week management, auto-creates current + future weeks |
| `/api/kpis` | GET | Weekly KPI calculations |
| `/api/scoreboard` | GET | Setter scoreboard with weekly + all-time stats; closer board. `?closerId=X` → drill-down: the raw demos + closed-won deals behind that closer's board numbers (same dateFilter as the board so detail cannot drift), tallies recomputed from the listed rows, no cash. `activity.gcals` (per-setter, teamTotals, unattributed, Dec 2026) = accepted GCal invites among the period's New-Bookings cohort (the gcal/hr numerator) — rendered as the green GCal bar under each Book bar on the New Bookings leaderboard |
| `/api/economics` | GET | Admin sales economics. `?granularity=weekly\|monthly\|all_time` → period series (cohort per-X metrics + landed cash); `?detail=true&start&end` → receipts: per-setter cohort economics, every demo row, every landed payment with counted/excluded verdict |
| `/api/expenses` | GET, POST, DELETE | Expense tracking |
| `/api/payroll` | GET, POST | Payroll generation |
| `/api/settings` | GET, POST | Sync logs, expense categories |
| `/api/setup` | GET, POST | Full re-import (wipes + re-seeds) |
| `/api/reconcile` | POST | Auto-match payments, auto-detect shows |

---

## Frontend Pages

| Page | Path | Key Features |
|------|------|-------------|
| Dashboard | `/` | KPI cards (New Revenue headline), setter/closer performance tables, auto-refresh 60s |
| Demos | `/demos` | Week calendar grid, day/week toggle, side-by-side financial feed, bulk select, day locking, clickable payment badges |
| Deals | `/deals` | Deal management, unlinked payments, revenue type tracking |
| Scoreboard | `/scoreboard` | Medal-ranked setter leaderboard, all-time stats, show rate rep bonus tracker |
| Payroll | `/payroll` | Weekly payroll generation with tier-based compensation |
| P&L | `/pnl` | Revenue breakdown, expense tracking, margin calculation |
| Team | `/team` | Add/edit team members. Slack user ID is still stored and unused by notifications. |
| Settings | `/settings` | Sync logs, expense categories |

---

## Setter Pigeon Tiers

Daily booking tiers still write `SetterDailyScore` and feed weekly credit bonuses. Nothing is posted to Slack.

| Tier | Bookings | Pigeon | Points |
|------|----------|--------|--------|
| Bad | 0-3 | Sad Pigeon | 0 |
| Decent | 4-8 | Common Pigeon | 1 |
| Great | 9-11 | TPD | 2 |
| Legendary | 12+ | Tuffest Pigeon | 5 |

A weekday booking still calls `getSetterTodayBookings` and `checkAndFireTierCrossing` (records the crossing and awards the pigeon credit).

---

## Key Library Functions

### src/lib/setter-game.ts
- `getTierForCount(count)` → pigeon tier
- `getETDateBounds()` → today's start/end in UTC (Eastern Time)
- `isWeekday()` → boolean
- `getSetterTodayBookings(setterId)` → count, tier, daily score (writes SetterDailyScore)
- `checkAndFireTierCrossing(setterId, count)` → records a new 4/9/12 crossing and awards the pigeon credit
- `getAllSetterScoresToday()` → all setter daily stats
- `getPipelineCount()` → future demos count
- `getWeeklyShowStats()` / `getSetterWeeklyShows()` → show counts for the current week

### src/lib/matching.ts
- `matchPaymentToDemo(payment)` → match by email then fuzzy name
- `matchTranscriptToDemo(title, date, bookings)` → match Fireflies to demo
- `autoDetectShows(weekId, transcripts)` → bulk mark demos as showed

### src/lib/kpis.ts
- `calculateWeeklyKPIs(weekId)` → full weekly metrics including New Revenue

### src/lib/utils.ts
- `getWeekRange(date)` → Monday-Sunday UTC boundaries
- `formatCents(cents)` → "$1,500.00"
- `formatPercent(value)` → "75.0%"

---

## Payment Classification System

Two separate dimensions:

**Revenue Type** (what kind of payment):
- `mrr` — subscription (detected by "Subscription" in Stripe description or invoice present)
- `one_time` — single purchase
- `misc` — delay fees, refunds, etc.
- `unknown` — needs manual classification

**Customer Status** (new vs existing):
- `new` — customer has zero prior succeeded payments in Stripe history
- `returning` — customer has at least one prior payment
- `unknown` — no customer ID on payment

Both have `Override` fields for manual correction via clickable badges in the UI.

**Weekly Sales KPI = New Revenue** = sum of payments where customerStatus = "new"

---

## Data Flow: New Demo Booking

1. Prospect books via Calendly
2. **Calendly webhook** fires instantly → creates Booking + Demo with setter attribution, and on weekdays refreshes the setter daily score / tier credit
3. **GCal sync** (10 min) → detects if already exists, skips or catches reschedules
4. **Fireflies** records the demo call
5. **Fireflies webhook/sync** → matches transcript to demo → marks as "showed"
6. **Stripe webhook** → payment arrives → classified + matched → deal created
7. **Dashboard** auto-refreshes every 60s, no flash/scroll reset

---

## Setter Attribution — How It Actually Works

**There is one Calendly link, owned by the CEO, used for all demo bookings.** Setters do not have individual Calendly links and there are no per-setter UTM tags. Attribution works entirely through a free-text **"Booked by"** field that the setter types into the Calendly intake form at booking time.

- The webhook reads `Booked by:` from the Calendly event description (and falls back to a `Booked by` Q&A answer or `utm_source`/`utm_campaign` if present, but the description is the primary signal).
- The gcal_sync (10-min cron) reads the same field from the GCal event description.
- Whatever name the setter typed → `resolveBookedByAttribution` (`src/lib/setter-match.ts`). Known shorthand is resolved by `resolveSetterAlias` (`src/lib/setter-aliases.ts` — "SG" → "Solomon Gerges", "Cal" / "Cal M" → "Cal McAuliffe", "Chris" / "CC" / "Chris Carr" → "Chris Card"; whole-string, case-insensitive). The ranker then prefers an exact alias or exact name, then an active leaderboard-visible setter, then any substring. A known alias matches only that exact canonical name, so "Cal" cannot credit the junk setter "Calendly" and "Chris" cannot credit "Christian". Consumers: Calendly webhook, gcal sync (new events and rebooks only), Calendly sync poll, and the setter-audit endpoint.
- No match found → the webhook creates a `TeamMember` with `excludeFromLeaderboard: true` (a typo or guest name stays off the leaderboard). A known alias that missed its canonical member does **not** auto-create. GCal sync and the Calendly poll do not create setters.
- Historical mis-credits are not fixed on deploy. Apply `prisma/migrations/20261210180000_recredit_setter_aliases/migration.sql` by hand (idempotent). It reassigns booking `cmxhr7zcf0017js084re9qv4u` from the junk "Calendly" setter to Cal McAuliffe, moves bookings whose setter row is named a Cal/Chris alias, and deactivates the Calendly member. Booking does not store the raw "Booked by" string.

**Consequences of this design:**
- If the setter forgets to type a name, the booking lands as **unattributed** (`setterId IS NULL`).
- If the setter typos their own name (or types a co-worker's name, or the prospect typed their own name into that field), the booking lands credited to the wrong person.
- Operators correct these via `manual_backfill` audit-logged updates from the admin UI.
- **Automation must not overwrite manual setter corrections.** The compositeId-match path in `sync/gcal/route.ts` does not re-parse the setter — see comment in that file. Only genuinely new booking events (reschedule splits, past-no-show rebooks) resolve a fresh setter, and even those fall back to the previous setter rather than clearing.

**Roster trim (2026-11-24):** the active setter team is **Solomon Gerges, Chris Card, Ryan Holt, Cal McAuliffe** — every other setter row was set `isActive=false` + `excludeFromLeaderboard=true` (no deletes; all historical bookings/scores preserved; their cash folds into /economics "Other"). Exception: **Geoffrey Ramikuba** is `excludeFromLeaderboard=true` but still `isActive=true` so his final November payroll generates — deactivate him from /team once that's settled. The no-setter bucket (`setterId IS NULL`) is displayed as **"Inbound/Referrals"** on the leaderboards, /economics, and /verify/admin (those bookings are inbound/referral traffic, not attribution mysteries); the internal key remains `"unattributed"`.

---

## Immutable Week History (Aug 2026 redesign)

**A booking row never leaves its week.** Weekly numbers are write-once: what you see during a week is what that week says forever. This replaced the old model where reschedules moved the row (demoDate, weekId, bookedAt bump), silently rewriting past weeks' booking counts, no-shows, and even migrating already-showed demos across payroll weeks.

- **Real reschedule/rebook (new Calendly/GCal event, or a dragged event whose demo already has an outcome):** the old row is **frozen** — `supersededAt` set, still-pending demo closed out as `rescheduled` (excluded from show rate); terminal outcomes (`showed` / `no_show` / `cancelled`) are untouchable — and a **successor row** is created in the new week, linked via `rescheduledFromId`, credited to the most-recent setter. **Activity credit (`bookedAt`) is INHERITED from the original row** when the prior demo was still pending — a reschedule is the same booking moving, not a new booking, so "New Bookings" stays in the original booking week (the successor's `weekId`/demo still live in the new week, so shows/pending land there). Only when the prior demo already had a terminal outcome (showed/no_show/cancelled) is the successor a genuinely new meeting and gets `bookedAt = now`. One prospect can therefore have a chain of rows: the original "set" plus one "reset" per cross-event reschedule — but the whole chain shares one booking-activity credit, counted once (via the live row) in the week it was first booked. (Fixed 2026-08-17, commit `4ffea0b` — successors previously always got `bookedAt = now`, so each reschedule re-counted as a new booking in the rebook week.) **Successor identity fields (name/email/phone) take the NEW invitee's values from the Calendly payload** (fallback to the old row's when absent) — carrying the old name forward propagated browser-autofill mistakes onto the corrected rebook (Erica Anderson, 2026-09-03; fixed in the webhook's rescheduled_split path).
- **Same GCal event dragged while the demo is still pending:** move-in-place (demoDate/weekId follow the meeting; `bookedAt` untouched — a drag is not a new booking event). Nothing had happened yet, so no history is lost.
- **Duplicate deliveries / cross-channel echoes (time unchanged):** enrich missing contact fields only. Never bump `bookedAt`, never overwrite setter (fill only if null).
- **Superseded rows are frozen history**: every dedup/matcher filters `supersededAt: null`; the cancel handler ignores cancels for superseded events; syncs skip them. When a same-event drag splits a terminal row, the successor takes over the `calendarEventId` and the old row's id gets a `_superseded_<id>` suffix.
- **Deletes** remain hard deletes (junk removal) but the audit log now stores a full JSON snapshot of booking + demo for recovery.
- **"As-booked" reference number** on the dashboard + scoreboard: live bookings (`supersededAt: null`) *created* in the period (`createdAt`, never mutated). Shown when it differs from the credited activity count; it is the immutable "what we saw live" number for any week. Because it counts by `createdAt` (the reschedule day) while New Bookings counts by the inherited `bookedAt` (original booking day), the two can diverge for a rescheduled booking — expected.
- `Booking.bookedAt` is set once and never bumped. For a pending reschedule the successor **inherits the original's `bookedAt`** (activity credit stays in the original booking week); only a re-engagement after a terminal outcome gets a fresh `bookedAt`. The scoreboard New Bookings + as-booked counts filter `supersededAt: null` so a multi-reschedule chain counts once. **Backfill trap:** re-anchoring `bookedAt` on live successors must precede any filter that drops frozen rows, or cross-week reschedules fall out of their original week.

---

## Deduplication Strategy

Both Calendly webhook and GCal sync can create the same booking. Dedup checks (all restricted to live rows, `supersededAt: null`):
1. `calendarEventId` exact match (different formats: `calendly_UUID` vs `eventId_Colin`)
2. Email + 4-hour date window match
3. First name + 4-hour date window match

Dismissed events: When a demo is deleted, its `calendarEventId` is added to `DismissedEvent` table. Both GCal sync and Calendly webhook check this before creating.

---

## Reconnect Sequence (Sep 2026)

Automated nurture between a closer booking a **second call** (Calendly event type name containing "reconnect", one per closer — owner resolves closer + email from-address) and that call happening. **Deliberately NOT a Booking row** — the Calendly webhook branches before the demo filter and `findExistingBooking` and creates a `ReconnectSequence` instead (a Booking would leak into setter activity, scoreboard, payroll, /demos, Fireflies show-verification, and the confirmations worklists). GCal sync excludes reconnects.

- Schema: `ReconnectSequence` (calendlyEventId unique, prospect fields with fallbacks from the original booking, callAt, originalBookingId, closerId, status active|cancelled|superseded|completed) + `ConfirmationSend.reconnectId` + `TeamMember.email`.
- Cron `/api/reconnect/process` (every 15 min) computes due touches live: generic "Great to chat." + testimonials email at bookedAt+90min (the AI-written Fireflies recap was built then cut on Colin's call 2026-09-29), T-1 text into the existing SendBlue group + T-1 email in the noon–10pm prospect-local window the day before (both skipped when booked <24h out).
- Emails from the closer's `TeamMember.email` via Resend (`src/lib/email.ts`). Gate: `RECONNECT_LIVE` (dry-run logs real rendered bodies to `ConfirmationSend` for QA).
- Full detail: CLAUDE.md → "Reconnect Sequence".

---

## Team members

Logan (setter) was deactivated May 2026 — `isActive: false`, historical data preserved.

Christian, Nick, and Oliver were promoted from auto-created Calendly attribution rows on 2026-06-12. They are active tier-1 setters, included in the leaderboard, have dashboard PIN `0000`, and keep their existing booking attribution.

`TeamMember.slackUserId` is still stored (and editable on the Team page) but nothing posts to Slack, so the field is unused. New team members: add via the Team page. Attribution is automatic once they're in the DB — GCal events with "Booked by: [name]" in the description will resolve to the matching setter.

---

## Remaining Pillars (not yet built)

1. **CEO Slack Deep Dive** — deeper P&L, anomaly detection, cash flow week-over-week
2. **UI Cleanup** — cleaner typography, mobile, cards (waiting on example UIs from Colin)
3. **Admin/Auth** — role-based access (admin sees all, closers see their stuff, setters see bookings). Filter returning revenue from sales team view
4. **Weekly Video Coaching** — aggregate Fireflies transcripts, AI coaching highlights with Tuff Pigeon Doctor moments
5. **Historical Data Import** — Colin will dump 2026 data at the end

---

## Build & Deploy

```bash
# Local development
npm run dev

# Build (prisma generate + next build; does not connect to or change the database)
npm run build

# Deploy: push to branch, promote latest deployment to production in Vercel
git push -u origin claude/recap-session-progress-CNZlu
# Then: Vercel → Deployments → latest → Promote to Production
```

---

## Project Structure

```
/home/user/Sales
├── CLAUDE.md                    # Session handoff (auto-read by Claude)
├── GrassfedSales.md             # This file — full project documentation
├── prisma/schema.prisma         # 16 models
├── vercel.json                  # 11 cron jobs
├── package.json                 # Next.js 14 + integrations
├── src/
│   ├── app/
│   │   ├── page.tsx             # Dashboard
│   │   ├── layout.tsx           # Sidebar + header + week selector
│   │   ├── globals.css          # Tailwind + CSS variables
│   │   ├── demos/page.tsx       # Demos page (largest file ~850 lines)
│   │   ├── deals/page.tsx       # Deals page
│   │   ├── scoreboard/page.tsx  # Setter scoreboard
│   │   ├── payroll/page.tsx     # Payroll
│   │   ├── pnl/page.tsx         # P&L
│   │   ├── team/page.tsx        # Team management
│   │   ├── settings/page.tsx    # Settings
│   │   └── api/                 # 29 API routes
│   │       ├── webhooks/        # Calendly, Stripe, Fireflies
│   │       ├── sync/            # GCal, Fireflies, Calendly, Stripe
│   │       ├── verify/          # Setter + CEO verification (no Slack)
│   │       ├── demos/           # CRUD + lock
│   │       ├── deals/           # CRUD
│   │       ├── payments/        # Override + match
│   │       ├── team/            # CRUD
│   │       ├── kpis/            # Weekly calculations
│   │       ├── scoreboard/      # Setter rankings
│   │       └── ...              # setup, seed, import, reconcile, etc.
│   ├── components/
│   │   ├── sidebar.tsx          # Navigation (8 items)
│   │   ├── week-selector.tsx    # Week dropdown with localStorage persistence
│   │   ├── sync-button.tsx      # Manual sync trigger
│   │   ├── dashboard/kpi-card.tsx
│   │   └── ui/                  # badge, button, card (Radix-based)
│   └── lib/
│       ├── db.ts                # Prisma client singleton
│       ├── setter-game.ts       # Pigeon tiers, daily scores, tier-crossing credits
│       ├── matching.ts          # Payment + transcript matching
│       ├── kpis.ts              # Weekly KPI calculations
│       └── utils.ts             # Formatting + date utilities
└── public/
    └── pigeons/                 # (placeholder for pigeon GIF assets)
```
