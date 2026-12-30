# Grassfed Sales Dashboard — Session Handoff (May 28, 2026)

## IMPORTANT: Documentation Rules
- **Read `GrassfedSales.md` first** for full project context (schema, routes, architecture)
- **After making changes**, update both this file AND `GrassfedSales.md` if you:
  - Add/modify API routes
  - Change the Prisma schema
  - Add new Slack channels or notifications
  - Add new cron jobs
  - Change integrations (Calendly, Stripe, GCal, Fireflies)
  - Add new environment variables
- **Before ending a session**, update the "Known Bugs" and "Remaining Pillars" sections below

## Project
Next.js sales tracker at /home/user/Sales, deployed on Vercel (sales-puce-six.vercel.app).
**Production branch: `main`** — Vercel auto-deploys from this.
DB: Neon PostgreSQL via Prisma ORM.

## CRITICAL: Setter Attribution Model — read before touching anything attribution-related
- **One Calendly link, owned by the CEO.** Setters do NOT have individual Calendly links and there are NO per-setter UTM tags.
- Setters give themselves credit by typing their name into a free-text **"Booked by"** field on the Calendly intake form.
- Known shorthand is resolved via `resolveSetterAlias` in `src/lib/setter-aliases.ts` (e.g. "SG" → "Solomon Gerges", "Cal" / "Cal M" → "Cal McAuliffe", "Chris" / "CC" / "Chris Carr" → "Chris Card"). Values are the EXACT `TeamMember.name`. Whole-string, case-insensitive, whitespace-collapsed. "Chris Carr" is not a person — those keys used to point at a nonexistent name and auto-create a junk row.
- Free-text setter credit goes through `resolveBookedByAttribution` (`src/lib/setter-match.ts`), not an unordered `contains` `findFirst`. Rank: exact alias or exact name, then active leaderboard-visible substring, then any substring. A known alias matches only the canonical name, so "Cal" cannot hit the junk setter "Calendly" and "Chris" cannot hit "Christian". A known alias never auto-creates a TeamMember. Callers: Calendly webhook (create, reschedule, duplicate fill), GCal sync (new events and rebooks only — the already-known-event branch still does not re-parse setter), Calendly poll, setter-audit.
- **Hand-applied recredit (not on deploy):** `prisma/migrations/20261210180000_recredit_setter_aliases/migration.sql`. Vercel does not run migrations. The file moves booking `cmxhr7zcf0017js084re9qv4u` off the junk "Calendly" setter onto `setter-cal-mcauliffe` (only while it is still on that junk row), moves bookings sitting on a TeamMember whose name is itself a Cal/Chris alias, and sets the Calendly member `isActive=false`. Raw "Booked by" text is not stored on Booking, so other Calendly-setter rows are left for review. Re-running is a no-op.
- Wrong / missing / typo'd names are common. Operators correct these via `manual_backfill` audit-logged updates.
- **Automation MUST NOT overwrite manual setter corrections.** Never re-parse the description on a routine cron poll of an already-known event — that silently reverts operator backfills. See `sync/gcal/route.ts` comment at the compositeId-match branch. PR #6 enforced this; do not regress it.
- For the activity counter (scoreboard "new bookings this week"), the source of truth is `Booking.bookedAt`, NOT `createdAt`.
- **Roster trim (2026-11-24):** active setters are Solomon Gerges, Chris Card, Ryan Holt, Cal McAuliffe; all others set `isActive=false` + `excludeFromLeaderboard=true` (no deletes, history preserved). Geoffrey Ramikuba is excluded-but-`isActive=true` pending his final November payroll — deactivate via /team after. The `setterId IS NULL` bucket displays as **"Inbound/Referrals"** (leaderboards, /economics, /verify/admin); internal key stays `"unattributed"`.

## CRITICAL: Sales money definition (Aug 2026) — do not regress
- **Every cash figure in sales views is UPFRONT CASH ONLY**: charges within 24h of a deal's first payment, first-time clients only, net of refunds — `dealUpfrontCents()` in `src/lib/cash.ts` is the single source. Renewals, reorders, later charges, and "returning revenue" are deliberately NOT displayed anywhere (Colin: "overall revenue is easy to look at on Stripe; this is the sales dashboard"). Closer commission uses the same rule (payroll.ts `UPFRONT_WINDOW_HOURS`). Never re-add total/returning revenue to dashboard, feeds, day locks, or Slack recaps.
- Amendment (Colin, Aug 13): the scoreboard closer board's Cash Collected column IS team-visible cash — the one deliberate exception to hiding money from closers/setters. See "Closer board Cash Collected column" below.
- Exception: UNMATCHED payments stay visible in the demos financial feed — they're the match work-queue, not revenue display.
- `Payment.isMonth1` is hardcoded true on every insert — meaningless, never use it.

## CRITICAL: Closer contract tracking (Aug 2026) — Will Farrell's 1099 comp
- Active closers: Colin (`closer-colin`), Matthew (`closer-matthew`). Departed: Mark (`closer-mark`) and Will Farrell (`closer-will`, departed Sep 2026) — both isActive=false; do NOT re-add their calendars to any sync list (they 404). Will's CLOSER_COMP entry is retained for historical payroll/clawback only.
- **Will is the only comped closer** — comp config lives in `CLOSER_COMP` (src/lib/payroll.ts), keyed by TeamMember id: 16% fed / 25% self-sourced weekly commission on new-business cash collected, $3,500 monthly base with volume floor (<20 closes → $0) + quality floor (fed close rate <25% → −$200/pt, floor $1,500, needs 15+ fed demos showed), 60-day refund clawback. Colin/Matthew have no entry → tracked, unpaid.
- **`leadSource` (fed | self_sourced)** on Booking + Deal is FIXED AT BOOKING (§4.6): self_sourced only when "Booked by" names the closer hosting the demo. Reschedule successors must always inherit the original row's leadSource — never re-derive it from the rescheduler. Ambiguity defaults to fed (§4.12(b) protects the company). Manual corrections via the FED/SELF toggle on /demos (audit `lead_source_update`); demo-side changes sync the linked deal.
- Every code path that creates a Deal must copy `leadSource` from the demo's booking (stripe webhook autoMatchAndLink, /api/payments matchToDemoId, /api/reconcile, /api/deals POST).
- Fireflies show-verification: Colin's API key is a TEAM ADMIN key that returns org-wide transcripts — new closers need only a Fireflies workspace seat, no env change.
- **Closer view scoping (non-admin closers)**: closers DOUBLE AS SETTERS, so they get full operational visibility (ALL demos, Bookings Today, scoreboard) but ZERO company revenue: demos-page financial feed + day-lock cash + week-accordion cash hidden; /api/deals returns only their own deals and no unlinked-payments feed; dashboard + /api/kpis blocked ("/" redirects them to /demos). Demo DELETE + day lock/unlock are admin-only server-side; pages render read-mostly for closers (status + FED/SELF toggle only). Audit `performedBy` = session name — do not regress to hardcoded "admin".
- **Cross-booking setter credit**: a closer's name in "Booked by" sets `setterId` to that closer (closers double as setters; self-sourced bookings credit them as their own setter). Never auto-create a setter TeamMember row for a closer's name.
- **Closer credit (do not regress)**: the closer is whoever ran the call on the Fireflies recording (Colin or Matthew — speaker name + talk time; a personal closer email only when nobody was labeled). `closerSource=transcript` once that lands. A calendar host is only a provisional `closerSource=calendar` guess, and only for `colin@grsfd.co` / `matthew@grsfd.co`. `colin@grassfed.tech` (cold email, "Grassfed Cold Email: Just Listed/Sold/Closed") and `admin@grassfed.tech` are demo calendars but must NOT be credited from the profile name "Colin Schofield". Round robin uses the assigned host's personal email. Both closers on the call, neither identifiable, or a silent/≤1 minute recording leaves `closerId` unchanged and sets `closerReviewReason`. `closerSource=manual` (and any human `closer_reassigned` audit) is never overwritten. Guest copies are still skipped (`eventBelongsToOtherDemoCalendar`) so a shadowed invite does not duplicate the booking. Never attribute a demo from the gcal composite-id suffix.
- **Unassigned shared-calendar demos stay visible before the call.** `closerId` stays null until the recording, but those rows are not hidden: `/demos` lists pending ones in an "Unassigned · Shared calendar" banner (and labels the closer cell / day chip the same way), the closer scoreboard (`/api/scoreboard`, daily included) adds an Unassigned row via `buildCloserBoard` (`src/lib/unassigned-closer.ts`) with closes and cash forced to 0, and `?closerId=unassigned` drills into the null-closer demos only. Do not fold that bucket into Colin or Matthew.
- **GCal not-shared calendars are a SyncLog failure, not a silent skip.** `syncCalendar` still continues after a 403/404, but `gcalSyncLogUpdate` writes status `partial` (some calendars readable) or `error` (every calendar blocked) with each email and HTTP status in `errorMessage`. The `/api/sync/gcal` JSON repeats `status`, `skippedCalendars` (`{email, httpStatus}`), and `error`. Settings colors `partial` amber.
- **Calendly `external_id` race.** `invitee.created` sometimes arrives before Google has an event id. When `calendar_event.external_id` is null and `CALENDLY_API_TOKEN` plus the scheduled-event URI are set, `resolveCalendlyGoogleEventId` re-fetches with sleeps of 400/800/1200ms capped at 2.5s. A still-null id or a failed call leaves `googleEventId` null and the webhook still creates the booking.
- **Pre-demo nurture emails live in grassfedlite** (Railway, admin.grsfd.ai `/api/webhooks/calendly`, org-scoped Calendly webhook → `demo_sequences`/`demo_emails`, sent via Resend every 15 min). NOT in this repo, NOT Calendly Workflows. Event-type filtered (farm|just|demo|e-mailers|setup) since 2026-08-12 — new closers are covered automatically, no wiring.

## Closer credit from the recording
- Colin and Matthew cover each other's demos, so the calendar owner is the wrong closer. When a Fireflies transcript is linked, `applyTranscriptCloser` (`src/lib/apply-transcript-closer.ts`, logic in `src/lib/closer-from-transcript.ts`) sets `closerId` from the recording and stamps `closerSource=transcript`. It also cascades `Deal.closerId` (audit `closer_from_transcript`) so commission follows. Ambiguous cases do not guess: `closerReviewReason` is `both_on_call`, `unidentified`, or `silent_or_short`, and `/demos` shows "Review closer".
- A day lock blocks the closer change (`closerReviewReason=day_locked`) the same way a manual edit does. Manual edits (`PATCH /api/demos`) set `closerSource=manual` and clear the review flag.
- The closer cell still shows "from calendar" / "from recording". The one-click "▲ ran" badge and the closer self-claim remain for a locked or manually held row whose recording names someone else.
- Schema: nullable `Demo.closerSource` and `Demo.closerReviewReason`. Apply `prisma/migrations/20261119190000_demo_closer_source/migration.sql` by hand before deploy. Do not `db push` production. Past rows: `npx tsx scripts/backfill-closer-from-transcript.ts` (dry-run), then `--apply`.
- **KNOWN pre-existing bug this surfaced (not caused by this feature):** the transcript→demo matcher fuzzy-matches on name substrings — the "Jan Norris" demo linked to the **"Janice Pruss"** transcript because the title contains "jan" — so a mis-linked demo's detection reflects the wrong call. The matcher (`matchTranscriptToDemo` / the sync's name-in-title check) needs a tighter name match; tracked separately.

## CRITICAL: Immutable Week History (Aug 2026) — do not regress
- **A booking row never leaves its week and `bookedAt` is NEVER bumped after row creation.** A real reschedule/rebook freezes the old row (`supersededAt` set; pending demo → `rescheduled`; showed/no_show/cancelled untouchable) and creates a successor row (`rescheduledFromId` link) in the new week, credited to the most-recent setter. The Calendly-webhook successor takes the NEW invitee's name/email/phone (fallback to the old row's when absent) — never carry the old name forward; Calendly browser-autofill puts the previous prospect's name on back-to-back bookings and the corrected rebook must win (Erica Anderson, 2026-09-03). Same-event GCal drags of still-pending demos move in place without touching `bookedAt`.
- **Reschedule successors INHERIT the original row's `bookedAt`** (like they already inherit `leadSource`) — a reschedule of a still-pending demo is the SAME booking moving, so its *activity* credit ("New Bookings") stays in the week it was first booked. EXCEPTION: a re-engagement after a terminal outcome (showed/no_show/cancelled) is a genuinely new meeting and its successor gets a fresh `bookedAt = now`. The successor's `weekId`/demo still live in the new week, so *results* (shows/pending) land there — activity and results deliberately split. (Fixed 2026-08-17, commit `4ffea0b`; see [[project_sales_scoreboard_reschedule_newbooking_fix_2026_08_17]] — was stamping `now` on every successor, inflating the rebooking week's New Bookings.)
- **"New Bookings" activity counts booking EVENTS via `Booking.isBookingEvent`, NOT `supersededAt: null` (changed 2026-08-27).** The old `supersededAt: null` filter dropped a terminal original the moment its prospect rebooked, so past weeks silently shrank; the other five surfaces (kpis/setter-game/credits/slack setter confirm+eod/demos-today) had no such filter and double-counted rebooks. Now every activity surface routes through **one** helper — `newBookingActivityWhere()` in `src/lib/booking-activity.ts` — which filters `isBookingEvent: true`. Never re-derive this where-clause inline; the whole point is that all surfaces agree. Dedup matchers still (correctly) filter `supersededAt: null` — that is unrelated to counting.
- **`isBookingEvent` semantics:** true = a real booking event (an original booking, OR a genuine re-book after a terminal outcome — new setter effort earns its own credit in the rebooker's week). false = a pending-reschedule successor (same meeting moved to a new time, inherited `bookedAt`) so a time change never double-counts. Set at write time (gcal split = always terminal → true; Calendly-webhook reschedule = true iff `bookedAt` is fresh vs the parent's) and frozen forever. Consequence (intended, Colin 2026-08-27): a no-show that rebooks = **2 bookings but 1 show** — activity is a leading/effort metric (>1 per prospect OK), a show is an outcome counted once by `demoDate` (results counting is unchanged).
- Because `isBookingEvent` and `bookedAt` are frozen at creation and never restated, a past week's New Bookings count is stable forever — this is what fixed the "past weeks shrink" bug. Never mutate a superseded row.
- The "as-booked" number (dashboard + scoreboard) = live rows `createdAt` in the period; the immutable "what we saw live" reference. It still filters `supersededAt: null` and counts by `createdAt` (reschedule day), so for a rescheduled booking it can differ from New Bookings — the UI shows both when they diverge.
- Full explanation in `GrassfedSales.md` → "Immutable Week History" + "Setter Attribution — How It Actually Works".

## CRITICAL: Branch Rules
1. **Always branch from `origin/main`** — run `git fetch origin main` first
2. **Never branch from other `claude/*` branches** — they go stale fast
3. **Before starting work**, verify your branch is up to date with main: `git log --oneline origin/main..HEAD` should only show YOUR commits
4. **Merge to main when done** — don't leave work stranded on feature branches
5. **Delete stale branches** — if a `claude/*` branch is >1 week old and merged, delete it

## Debug Endpoint
`GET /api/debug` — query the DB directly to investigate booking issues:
- `?name=andrea` — find bookings by prospect name (case-insensitive)
- `?email=foo@bar.com` — find bookings by email
- `?all_dismissed=true` — list all dismissed events
- `?all_no_shows=true` — list all no-show/rescheduled demos
- `?calendar_event_id=xxx` — look up by specific calendarEventId
- Always returns summary stats (total bookings, demos, dismissed, status counts)

## Setter Attribution Audit
`/api/admin/setter-audit` — finds and corrects bookings where the Calendly "Booked by" setter disagrees with `setterId` (caused by a pre-fix bug where rebookings through a different setter's link didn't overwrite the original setter on dedup-matched records).
- `GET ?since=YYYY-MM-DD&limit=100` → dry-run: returns mismatched rows with current vs Calendly setter
- `POST { bookingIds: ["..."] }` → fix specific bookings, audit-logged as `setter_audit_backfill`
- `POST { applyAll: true, since, limit }` → fix every detected mismatch in window

## Enterprise Claude Permissions Needed
If using Enterprise Claude (without MCP tools), it needs:
- **Read access to Vercel env vars** or `.env.local` — the GCal service account credentials, DB URL
- **Ability to run `npx prisma studio`** or hit the debug endpoint above to query the DB
- **Access to Google Calendar API** responses — to see what events look like for specific attendees
- Without these, it can write code fixes but cannot verify if they work for specific records

## What's Working
- **Calendly webhook** → instant demo creation. Weekday bookings still refresh the setter daily score and award a pigeon-tier credit. No Slack post.
- **GCal sync** every 10 min → reschedule detection + backup
- **Fireflies sync** every 30 min + webhook → auto show verification
- **Stripe webhook** → instant payment with MRR/one-time + new/returning classification
- **Financial feed** with clickable badges (revenue type, customer status) + match dropdown
- **/economics — Sales Economics page** (Aug 13, admin-only): Colin's headline metrics — cash/booked call, cash/show, cash/close, total cash collected — weekly/monthly/all-time. LANDED basis for ALL headline metrics (Colin, Aug 13 pm: "shows new revenue THIS WEEK vs almost hiding it because the demo was last week") — per-X = cash landed in the period (payroll's `isCommissionable` rule, matches scoreboard + commission) ÷ that period's own activity (calls/shows by demoDate, closes by closedAt, same as the scoreboard); numerator and denominator are different cohorts BY CHOICE, the trade-off for never hiding late-collected money and never restating. Cohort Cash (demos' eventual upfront via `dealUpfrontCents`, restates upward) is kept as a reference COLUMN in the history table only. Setter cash = landed payments attributed via deal→demo→booking→setter (demo-less organic deals → "Organic (no demo)" line); the setter table sums to the landed total. Closes have their own receipts table (closed-won by closedAt, demo-outside-period flagged). Period history table (click a row to inspect), receipts per period: per-setter cohort economics (cash/call + cash/show per setter; excludeFromLeaderboard bookers fold into "Other", no-setter into "Unattributed" so the table always sums to the total; show rate uses the app-wide shows/(shows+noShows+cancelled) definition), every demo row in the cohort, every landed payment with counted/excluded verdicts. **Receipts layout (Colin, Aug 13 pm: "every transaction shouldn't be in there")**: each receipts block is a collapsible ReceiptSection card; only "New revenue landed" is open by default and it shows ONLY counted rows + refunds + unmatched-new warnings; excluded/reorder/returning-unlinked rows fold behind a "Show N excluded ($X)" toggle. The money-in reconciliation line stays visible so the total still proves out. The by-week methodology paragraph folds behind a "How this math works" details. Do not flatten these back into always-open tables. `/api/economics?granularity=` for the series, `?detail=true&start&end` for receipts. Setter cash is deliberately admin-only (Colin, Aug 13) — do NOT surface setter cash on team views. **Unmatched-NEW-cash surfacing (Colin, Aug 13: "surface it so we don't lose it silently")**: dealId-null payments with effective customerStatus "new" render as ONE slim strip (Colin, Aug 13: the big banner read as a false alarm) — amber ONLY when the selected period has unmatched new cash, gray otherwise, all-time backlog as an aside, "Reconcile →" button opens the drawer — plus a warning line on the landed tile + amber rows in the landed receipts; returning-status unlinked payments show grayed for full money-in reconciliation ("Total money in = counted new · reorders/excluded · unlinked"). Found $43.7k of historical unmatched new cash at launch (much of it pre-tracking-era or Farm subs with no demo). **Reconcile drawer (Aug 13)**: "Reconcile transactions" button on the receipts header → right slide-over listing EVERY transaction in the period with its verdict; per-row "New revenue"/"Not new"/"Auto" buttons write `Payment.upfrontOverride` (include|exclude|null) via the audited /api/payments PATCH, and unlinked rows get a search-any-week demo matcher (`/api/economics?demoSearch=` — late cash usually belongs to a PAST demo; matching it makes that week's cohort cash/show right) plus an "organic — no demo" path (`organicCloserId` on /api/payments PATCH: creates a demo-less closed_won deal in the payment's week under the chosen closer, leadSource fed by default, upfrontOverride=include). Organic cash flows to landed totals + closer scoreboard + commission but deliberately stays OUT of cohort per-call/show metrics — no call produced it. `upfrontOverride` is the HUMAN FINAL WORD: checked first (after no-deal/failed) by payroll `commissionExclusionReason` AND `cash.dealUpfrontCents`, so one override moves economics, scoreboard cash, and commission identically (verified end-to-end: include on a $275 reorder moved weekly landed 800→1075 and the closer's scoreboard cash in the same write). Overridden rows show a "reconciled by hand" badge.
- **Scoreboard page = two-view toggle** (Aug 13): Setter Scoreboard | Closer Scoreboard segmented control at the top of /scoreboard (deep-linkable with `?view=closers`). Setter view = summary cards + leaderboards (the show-rate-rep card was REMOVED Aug 13 — it displayed Belayneh's bonus comp to the whole team; do not re-add, his pay lives on /payroll). **GCal acceptance is paired INTO the Shows leaderboard (Sep 13): each setter row stacks a Show bar (StatusBar: showed/pending/no-show/cancelled) over a GCal `InviteBar` (accepted/no-response/declined) — a static RSVP breakdown, NOT a demo-timeline signal — each with its own rate, so you read show-rate-vs-acceptance correlation straight down the ranked list. The standalone "GCal Invite Accepts" third card (commit 4a101d7) was RETIRED into this — do not re-add it. `/api/scoreboard` returns per-setter `invites {accepted, declined, captured}` (no-response = captured−accepted−declined); accept rate = accepted/captured (tracked invites only, so coverage depends on the closer's calendar being shared with the tracking service account). Boards are side-by-side (New Bookings | Shows & GCal), do not stack them full-width — Colin wants no vertical scroll. New Bookings board rows (Dec 2026) stack a blue Book bar over a green GCal bar = accepted invites among that period's new bookings — the SAME cohort as New Bookings and the gcal/hr numerator (`activity.gcals` on /api/scoreboard per-setter, teamTotals, unattributed), NOT the right board's demo-date invites cohort.** Closer view = closer summary cards (derived client-side from the same closerBoard rows as the table, so they can't disagree) + the closer table with drill-downs. The demos tile is labeled "Demos Booked" (Colin, Aug 13: "Demos Run" was misleading — the closers didn't run no-shows; it counts demos booked onto their calendars). Both views share the daily/weekly/monthly/all-time dimension toggle.
- **Closer board drill-down** (Aug 13): every closer row on /scoreboard expands to show the raw demos + closed-won deals behind its numbers, with the formula math spelled out (show-rate denominator, pending excluded, rescheduled rows listed-but-not-counted, closes-by-close-date vs demos-by-demo-date mismatch flagged per deal). Served by `/api/scoreboard?closerId=X` — same route, same dateFilter as the board, so detail can NEVER drift from the aggregate.
- **Closer board Cash Collected column** (Aug 13, Colin's explicit exception to the no-cash-on-scoreboard rule): per-closer upfront cash that LANDED in the period on closed-won deals, minus refunds landed in the period — cash-collected basis via payroll's `isCommissionable`/`loadDealMeta` (exported from payroll.ts) so the column always reconciles with commission. Drill-down lists every payment: counted (green), excluded grayed with verbatim reason from `commissionExclusionReason()` (reorder / later-charge>24h / misc / deal-not-closed-won), refunds as red negatives; total row = board cell by construction. Unattributed cash (closed-won deals with no closer) surfaces as a warning under the table. Admin gets an inline per-row reassign dropdown → existing audited /api/deals PATCH (moves the whole deal: its cash AND its close). This column is the ONLY cash on team-visible views — demos-page/day-lock/deals scoping for closers is unchanged.
- **Demos page**: day/week view, bulk select, side-by-side financials, no-flash refresh
- **Cross-channel duplicate defense (Sep 14, 2026 — do not regress)**: the same meeting arrives via BOTH the Calendly webhook and the 10-min GCal sync with no shared key, so identity matching is the only dedup. Rules now: (1) the gcal twin/rebook matchers compare against ALL external attendee emails, never just `attendees[0]` (a guest's email can be listed first — Douglas Harper 09-14 dup); (2) same name + same normalized phone overrides the different-emails-=-different-people veto in BOTH matchers (typo'd/alias/guest emails — both channels capture the Calendly form phone); (3) phone alone NEVER matches — office-mates share numbers (Rayburn/Luker); (4) `flagDuplicatePairs()` tripwire in the gcal sync records each pair once (AuditLog `duplicate_pair_flagged`) whenever two live rows for the same person sit within an hour — review them on /demos; there is no Slack alert; (5) "Canceled:"-renamed mirror events (Calendly renames instead of deleting, status stays confirmed) cancel a pending row and never mint one. 9 historical dup pairs repaired 09-14 (audit `duplicate_booking_repair`): 6 deleted w/ DismissedEvent blocks, 3 cancel-then-rebook pairs converted to reschedule chains. ~23 stale pending same-name pairs remain in the March 2026 `source='auto'` import era — left alone deliberately.
- **Demo status write rules (Sep 14, 2026 — do not regress)**: `/api/demos` PATCH status = admin/closer only; `showed`/`no_show` are REJECTED before the meeting time (15-min grace; cancelled/rescheduled may be recorded early). POST `bulk_confirm` = admin-only, status whitelisted, skips not-yet-run demos + locked days, audit-logs per-demo `status_update` rows, and stamps `confirmedBy` with the session name. The `/demos` All Showed / bulk-bar buttons render for admins only. Cause: the endpoint previously had NO auth/lock/date checks and NO audit — on 2026-09-14 unaudited bulk_confirm sweeps marked all 30 of Tuesday's pending demos (plus Monday's not-yet-run ones) as `showed`, putting phantom shows on the scoreboard.
- **Day locking** system
- **Dismissed events** (deleted demos stay deleted)
- **No Slack posts.** Incoming-webhook env vars are unused. Setter scores, credits, verify flags, day locks, and payments are written to the database and read by the dashboard.
- **Reschedule handling**: Calendly reschedules update booking date in-place (not mark+recreate)
- **Show rate formula**: ONE definition everywhere — `computeShowRate` in `src/lib/utils.ts` = shows/(shows+noShows+cancelled), pending/rescheduled excluded (standardized Sep 2026; the demos-page day-lock card previously excluded cancelled and disagreed with the scoreboard/payroll). `DayLock.cancelledCount` is persisted at lock time (backfilled for all 124 historical locks) so frozen days render the official rate. The lock card's "X/Y showed" fraction uses the same denominator. `kpis.ts` `confirmedShowRate` (shows/(shows+noShows)) is a deliberately separate reference metric — leave it.
- **Booking feed**: shows all bookings created today across all weeks
- **Team page**: Slack user ID is still stored on TeamMember. Nothing reads it for notifications.
- **Video game tier system**: COMMON/UNCOMMON/RARE/LEGENDARY pigeon tiers
- **Dashboard**: New Revenue as headline KPI
- **Setter pigeon gamification**: daily score tracking, tier crossings (4/9/12), points system
- **Dynamic closer name stripping**: pulls closer last names from DB + known variants (no more hardcoded list)
- **Self-booking attribution**: non-setter bookers auto-created as excludeFromLeaderboard TeamMembers (real name, excluded from leaderboards)
- **Dashboard setter leaderboards**: medal-style leaderboard cards replace plain setter table (shared component with scoreboard)
- **Demos setter filter**: `/demos?weekId=X&setter=Y` filters to specific setter's demos
- **Setter verification system**: `/verify?weekId=X&setter=Y` read-only confirmation UI — setters confirm credit or flag issues. Flags are stored on SetterFlag and reviewed on `/verify/admin`. No Slack summary.
- **CEO verification dashboard**: `/verify/admin?weekId=X` — per-setter summary, resolve flags, add missing demos, Lock Week button
- **Payroll gate**: payroll generation blocked until week is verified via Lock Week
- **Auth**: PIN-based login with role-based middleware — setters see verify+scoreboard, closers see demos+deals, admin sees everything
- **CEO Financial Dashboard** (Phase 1): `/ceo`, `/ceo/review`, `/ceo/pnl`, `/ceo/transactions` — Mercury API sync, Amex CSV import, auto-categorization with learning merchant mappings (60+ vendors seeded), weekly review workflow, monthly P&L with MoM comparison, live MRR tracker with churn flagging, monthly close. Admin-only sidebar section. Needs `MERCURY_API_KEY` env var + `POST /api/ceo/seed` to initialize categories.

## Solomon confirmation experiment (temporary)
Mia's Missive sidebar Confirms list hides demos booked by Solomon Gerges (`setter-solomon`, aliases SG / Solomon Gergs / Solomon Gerget, plus the hidden typo row `cmtyj54110001l704l49bqppf` / "Solonon"). Those demos appear on a separate **Solomon** tab with the same call / confirm / Open Chat / Email actions, covering today's demos and the next demo day. Today and the current-thread card still show his demos, marked so Mia does not call them. Reschedules, labels, email filter, and SendBlue stay with Mia. Solomon uses the same Missive sidebar. Turn off by setting `SOLOMON_EXPERIMENT.enabled = false` in `src/lib/demo-coordinator/solomon-experiment.ts` (or `SOLOMON_CONFIRMS_EXPERIMENT=false`). Calls logged from the Solomon tab stamp `by: "solomon"` on the existing callLog JSON. Solomon can also open `/solomon-confirms#auth=…` in a normal browser (no Missive, no login). Copy Solomon's link is on the Missive Solomon tab and on Settings. The private link cannot fetch that copy endpoint. The secret is derived from SESSION_SECRET and `SOLOMON_EXPERIMENT.linkVersion`; bump `linkVersion` to revoke. The standalone page and the Missive Solomon tab share the same coordinator rows and refresh on a timer and when the tab is focused. Notes saves send the previously loaded notes and refuse a stale overwrite.

## Confirmations (SendBlue show-rate system — Aug 2026)
Show-rate rep work surface at `/confirmations` (role: `show_rate_rep` + admin). Three touchpoints sent into setter-created iMessage groups via SendBlue (AI Agent line +13137683591 — reply-only, can't cold-initiate; the setter adding the line to the group at booking is what registers it):
- **Origination** (webhook-driven, Sep 2026): instant reply to the setter's first text in a brand-new group — "Thanks {setter}, talk {today|tomorrow|weekday} {prospect}. Definitely check out the FAQ^!" (text-only; the ^ points at the setter's message, which carries the FAQ link). Fires from `/api/webhooks/sendblue` → `maybeSendOriginationReply` (`src/lib/confirmations/origination.ts`) — NEVER from polling (a poll-discovered group is stale by definition; freshness cap 60 min on `SendblueGroup.createdAt` guarantees the reply is near-instant or absent). Matching is TWO-TIER: phone match (same as t1/day-of) → full personalized copy; else TIME match — exactly ONE unclaimed, ungreeted, upcoming booking created within ±30 min of the group → GENERIC copy with no names ("Thanks, talk tomorrow. Definitely check out the FAQ^!"; a wrong name would sit visibly contradicted in the thread, the day is protected by the exactly-one rule); zero or 2+ candidates → silence. The time match feeds the greeting ONLY — it never writes `SendblueGroup.bookingId`, so T-1/day-of still require the phone match. Match tier logged in `ConfirmationSend.variant` (phone_matched | time_matched). Other gates: once-per-prospect-ever + per-booking retrigger guard via ConfirmationSend, demo pending + upcoming, prospect-local 7am–10pm; no match at all = silence (ops/non-prospect groups). Any group whose roster contains a `SENDBLUE_INTERNAL_GROUPS` handle or a TeamMember email also skips origination (`internal_handle`) even when it is not an exact coaching chat. REQUIRES the webhook URL (`https://barn.grsfd.ai/api/webhooks/sendblue`) registered in the SendBlue dashboard, and real sends need `CONFIRMATIONS_ORIGINATION_LIVE=true` ON TOP of `SENDBLUE_LIVE` (dry-run rows otherwise — prod is already SENDBLUE_LIVE for t1/day-of, so the per-touchpoint flag is the actual switch).
- **T-1** (cron `/api/confirmations/t1`, 2pm ET): confirmation for tomorrow's BRAND-NEW demos only. Vercel cron is UTC, so the path is scheduled at both 18:00 and 19:00 UTC and the handler runs only when the America/New_York hour is 14 (2 PM EDT in summer, 2 PM EST in winter). GET is the Vercel invocation and requires `Authorization: Bearer $CRON_SECRET` (`authorizeScheduler`); a link preview has no secret and cannot send. Rescheduled/already-asked prospects are skipped via the `ConfirmationSend` log (primary, dedup by email/phone on REAL sends) + `rescheduledFromId` (secondary). Copy: a clean single Calendly street address uses the locked address-led text (frozen count 250-300 seeded off booking id). Missing, messy, ambiguous, multiple, zip, or DB-area rows auto-send the generic fallback and are not held for a person: "The property count is done. There's a solid amount of valid emails we can hit. We can show you this more visually tomorrow. Are there any other active listings/sales or zip codes you want us to do beforehand? We might as well — happy to do it." The cron does not text a rep.
- **Day-of** (cron `/api/confirmations/dayof`, hourly): testimonial (`TESTIMONIAL_VIDEO_URL` media) + invite reminder to ALL pending demos today; "again" variant iff a prior day-of really sent. Auto-sends when `CONFIRMATIONS_DAYOF_AUTO=true`.
- **Safety**: NO real text fires unless `SENDBLUE_LIVE=true` (everything logs as dry-run otherwise). T-1 auto-send off unless `CONFIRMATIONS_AUTO_SEND=true`. When that flag is on, the 2 PM ET cron sends every sendable row (clean single address, or the generic fallback). Prospect-local quiet hours stay 8 AM–8 PM. Duplicate claims still block a second text. The T-1 cron does not nudge a rep.
- **Key files**: `src/lib/sendblue.ts`, `src/lib/confirmations/{copy,worklist,send,t1-cron,nudge,internal-group,origination}.ts`, `src/app/api/confirmations/*`, `src/app/api/webhooks/sendblue/route.ts`, `src/app/confirmations/page.tsx`.
- **Group discovery**: poll-based (`syncGroupsFromApi` — `GET /api/v2/messages` before every worklist build) for t1/day-of, PLUS the inbound webhook (`src/app/api/webhooks/sendblue/route.ts`) — no longer optional: the origination touchpoint only fires from it. Day-of sends as TWO messages: video first, text second (text owns the inbox preview).
- **Group matching gotchas (fixed Aug 11 2026 — don't regress):** every SendBlue message carries a full `participants[]` roster; `syncGroupsFromApi` MUST record all of it, not just `from_number` (the sender is usually the setter/line, so matching a booking by *prospect* phone fails if you store only the sender). And `normalizePhone` MUST coerce with `String(p ?? "")` — SendBlue returns some phone fields as numbers, and a raw `.replace` throws a `TypeError` that the sync's try/catch swallows, silently persisting zero groups (symptom: every row shows `no_group` / "call-only"). Existing rows self-heal on the next sync via the participants union. That union must stay a flat deduped list of strings: a `Set` of the raw parsed JSON appends a fresh copy of any nested array on every sync (arrays are not equal by value), which is how older `SendblueGroup.participants` rows grew to hundreds of KB. `mergeParticipants` flattens before write, and `syncGroupsFromApi` rewrites a batch of still-nested rows each worklist build (`npx tsx scripts/flatten-sendblue-participants.ts` does the rest in one pass). Remaining real cause of `no_group` after these fixes = the setter never made the group (add the line +13137683591 to an iMessage group with the prospect at booking).
- **Internal coaching groups** (Oct 2026): the same line is a member of the setters' iMessage group and the closers' group (Colin, Matthew, and the line) so a bot can post there. Each group is still written to `SendblueGroup` (the bot reads `groupId`) but none of them is phone-matched, time-matched, sent origination / T-1 / day-of / reconnect, or returned by `lookupGroup` onto a worklist. The id is unknown until the first inbound, so `SENDBLUE_INTERNAL_GROUPS` is a list of named member sets — not one shared phone list. A group matches an entry only when its humans (SendBlue `participants`, line removed) EQUAL that entry's handles. Handles are E.164 phones or iMessage Apple Account emails, trimmed, emails lowercased (`solomonnassa@icloud.com`). SendBlue's webhook lists both as plain strings in `participants`. When the sender uses an Apple ID email, `from_number` and `number` are that email, and it is folded into an explicit roster if the array omitted it. The groups API object field is `handle` (same raw phone or email); `participant_numbers` drops email-only members, so matching never reads that list. The closers pair therefore does not match the setters list, and a prospect group (setter or closer + prospect) equals neither. A one-handle entry is ignored (it would match every group that person opens). `from_number` alone is not a roster. Optional `|groupId` pins an entry after the first message. The flag sticks on `SendblueGroup.internal` with `internalName` (`setters`, `closers`, …). Inbound messages for every matched group are appended to `SendblueInternalMessage` (`groupId`, `internalName`, `senderNumber`, `text`, `mediaUrl`, `sentAt`; `messageHandle` dedupes webhook retries). Prospect message text is not stored. Origination has a wider safety net than that exact match: `maybeSendOriginationReply` skips (`internal_handle`) when any stored participant is an internal-list phone or email, or any `TeamMember.email` (active or not). A prospect group that includes a listed setter number therefore gets no automatic greeting. That skip does not set `internal`, clear `bookingId`, store message text, or remove the group from T-1 / day-of / reconnect worklists. Set the env and deploy BEFORE adding the line to either chat. Logic: `src/lib/confirmations/internal-group.ts`.
- **Schema**: `SendblueGroup` (+ `internal`, `internalName`), `SendblueInternalMessage` (inbound from every configured internal group), `ConfirmationSend` (append-only send log — dedup + instrumentation), `Booking.listingAddress` + `Booking.prospectTimezone` (captured in the Calendly webhook). Worklist state is computed live, never cached.
- Suppression is re-checked at send time (the send route rebuilds the worklist server-side; the client can't send to a row that stopped being sendable).

## Env Vars on Vercel
- DATABASE_URL (Neon)
- CALENDLY_API_TOKEN
- SENDBLUE_BASE_URL + SENDBLUE_API_KEY_ID + SENDBLUE_API_SECRET + SENDBLUE_LINE_NUMBER
- SENDBLUE_INTERNAL_GROUPS (a LIST of coaching chats, semicolon- or newline-separated. Each entry is `name:handle,handle` with at least two humans — each handle is an E.164 phone or an iMessage email (trimmed, email lowercased). Do NOT include `SENDBLUE_LINE_NUMBER`; it is stripped if you do. Exact roster match, so list every human in THAT chat and nobody else, including anyone who iMessages by Apple ID email. Example: `setters:+15551111111,solomonnassa@icloud.com;closers:+15553333333,+15554444444` where closers is Colin and Matthew. Optional pin once `groupId` is known: `closers:+15553333333,+15554444444|grp_closers`. JSON array `[{"name","phones","handles","groupIds"}]` is accepted too (`phones` and `handles` are one roster). TeamMember has no phone column — these numbers and iMessage emails are the source. Unset = no exact-roster exclusions, so phone-only prospect groups are unchanged. Origination still skips a group that contains a TeamMember email.)
- SENDBLUE_LIVE (unset/false = dry run; "true" = real texts)
- CONFIRMATIONS_AUTO_SEND ("true" = T-1 cron auto-sends every sendable row at 2 PM ET; unset = the cron runs and sends nothing)
- CONFIRMATIONS_DAYOF_AUTO ("false" = day-of cron stops auto-sending)
- CONFIRMATIONS_ORIGINATION_LIVE ("true" = origination webhook reply sends real texts; unset = dry-run rows even when SENDBLUE_LIVE is true) — NOT YET SET
- CONFIRMATIONS_REP_PHONE (day-of cron nudges only — E.164 iMessage FROM the SendBlue line; the rep must text the line ONCE first so it's inbound-registered. If unset, or if SendBlue fails, the nudge is dropped — there is no Slack fallback. The T-1 cron does not use this.) — NOT YET SET
- TESTIMONIAL_VIDEO_URL (day-of attachment) — NOT YET SET
- GOOGLE_SERVICE_ACCOUNT_EMAIL + GOOGLE_SERVICE_ACCOUNT_KEY
- STRIPE_WEBHOOK_SECRET + STRIPE_SECRET_KEY
- FIREFLIES_API_KEY (comma-separated; Colin's is a team-admin key that sees ALL members' transcripts — covers Will/Matthew with no change)
- SESSION_SECRET (random string for JWT signing)
- Slack incoming webhooks are unused (the app no longer posts to Slack). Safe to delete in Vercel: SLACK_WEBHOOK_URL, SLACK_CEO_WEBHOOK_URL, SLACK_SETTER_WEBHOOK_URL, SLACK_SHOWRATE_WEBHOOK_URL, SLACK_CLOSER_WEBHOOK_URL, SLACK_DATAVERIFICATION_WEBHOOK_URL, SLACK_NOSHOW_WEBHOOK_URL
- RECONNECT_LIVE (unset/false = reconnect sequence full dry-run; "true" = real texts + Resend emails) — NOT YET SET
- RESEND_API_KEY (reconnect emails; = grassfedlite Railway's SMTP_PASSWORD, send-restricted key; verified domain is grsfd.ai)
- ANTHROPIC_API_KEY (UNUSED since the AI recap was cut 2026-09-29 — set in prod, harmless, safe to delete). The Missive email filter may reuse it for optional triage of ambiguous replies linked to a demo.
- MISSIVE_BRIDGE_ENABLED + MISSIVE_API_TOKEN + MISSIVE_CUSTOM_CHANNEL_ID + MISSIVE_WEBHOOK_SECRET + MISSIVE_ORGANIZATION_ID + MISSIVE_SIDEBAR_TOKEN
- MISSIVE_LABEL_TODAYS_DEMOS_ID + MISSIVE_LABEL_TOMORROWS_CONFIRMS_ID + MISSIVE_LABEL_SAME_DAY_RESCHEDULES_ID
- MISSIVE_LABEL_MIA_INBOX_ID (optional parent `Demos` shared label nested above the 4 category subtags; production id `da31e1b5-5e36-417d-9e83-84c33fc1b29a`. Use only for today’s cancellation, decline and reschedule work (Eastern time). Keep confirmation calls and reference mail in separate views. Unset = no-op)
- MISSIVE_EMAIL_FILTER_ENABLED ("true" enables managed email routing, retries and label additions. Otherwise decisions only)
- MISSIVE_DEMO_EMAIL_CLEANUP (default off. Only enable with Colin's approval. With live email routing, allows cron to remove expired or superseded managed email labels. Never archive, close, delete or change Gmail)
- MISSIVE_CATCHUP_SINCE (required for authenticated SendBlue history, including direct and Calendly-line replies. Keep MISSIVE_CATCHUP_BACKFILL off for normal polling)
- MISSIVE_LABEL_MIA_DEMO_EMAIL_ID (shared label applied when the email filter routes a conversation to Mia)
- SOLOMON_CONFIRMS_EXPERIMENT (optional override for the temporary Solomon confirmation split. Unset = use `SOLOMON_EXPERIMENT.enabled` in `src/lib/demo-coordinator/solomon-experiment.ts`, currently true. `false` restores Mia's original Confirms list. No Vercel change is required to turn the experiment on.)
- MISSIVE_EMAIL_FILTER_AI_API_KEY (optional; falls back to ANTHROPIC_API_KEY or OPENAI_API_KEY)
- RECONNECT_FROM_FALLBACK (optional from-address when the closer has no TeamMember.email; defaults to colin@grsfd.co)

## Reconnect Sequence (Sep 2026)
Automated 3-touch nurture when a closer books a **second call** via a Calendly event type whose name contains **"reconnect"** (e.g. "Grassfed Reconnect" — one event type PER CLOSER, owned by that closer's Calendly profile, because the event-type OWNER resolves the closer and the email from-address, same shadowing rule as demos).

- **NO Booking/Demo row is created.** The webhook branches BEFORE the demo filter and BEFORE `findExistingBooking` (which would otherwise absorb the reconnect as a reschedule of the prospect's first call and freeze it). A Booking row would contaminate setter activity, the scoreboard, payroll, `/demos`, the Fireflies show-verifier, and the confirmations T-1/day-of worklists. Instead the webhook creates a `ReconnectSequence` row (status active|cancelled|superseded|completed) linked to the prospect's most recent live Booking by email (fallback: phone) — phone/timezone fall back to that booking's values. The gcal sync excludes reconnects entirely (`isDemoEventType` + summary guard); Calendly webhook is the single source.
- **Touches** (computed live by cron `/api/reconnect/process`, every 15 min; logic in `src/lib/reconnect/process.ts`):
  1. `reconnect_recap_email` — `bookedAt + 90min`: GENERIC "Great to chat." + the testimonials line (www.grsfd.ai/#testimonials). **Colin killed the AI-written Fireflies recap 2026-09-29** ("it's just going to make it weird") — the Claude/Fireflies modules were built, QA'd in dry-run, and removed in the same day (git history: `src/lib/reconnect/{recap,fireflies}.ts`, deleted commit ~09-29); don't re-add without asking. Once per prospect per 30 days (real sends).
  2. `reconnect_t1_text` — day before the call, 12pm–10pm prospect-local, into the prospect's EXISTING SendBlue group from the first booking (`lookupGroup`). No group → skipped permanently (logged `no_group`; closer texts manually). Copy: "I know we're reconnecting tomorrow. I might be 1-2min late, but I'll give you a ring."
  3. `reconnect_t1_email` — same window: "Hey {Name}, ahead of our call tomorrow, here are some final numbers if helpful: https://www.grsfd.ai/#results"
  - Booked <24h before the call → touches 2+3 skipped. NOT automated: the closer's own "Reconnect {Day/Time}. Thanks" text at booking.
- **Emails**: from the CLOSER's `@grsfd.ai` identity with reply-to their real `TeamMember.email` @grsfd.co inbox (seeded: colin@grsfd.co, matthew@grsfd.co) via Resend (`src/lib/email.ts`, raw fetch). **grsfd.ai is the only Resend-verified sending domain** (grsfd.co 403s — verified 2026-09-29; the Railway key is send-restricted so domains can't be listed via API). Send log = `ConfirmationSend` rows with `reconnectId` set and `bookingId` = the ORIGINAL booking; per-touch dedup key is `(reconnectId, touchpoint)`; email log body includes `Subject:`/`From:` header lines for DB QA. A sequence with NO prior booking can't write log rows (required FK — deliberate); only emails go out, unlogged. The `reconnect_created` audit row is the record.
- **Cancel/reschedule**: `invitee.canceled` matches `ReconnectSequence.calendlyEventId` exactly and returns early (so the generic email-fallback matchers can't cancel the prospect's original pending demo). Cancel → `cancelled`; reschedule-cancel → `superseded` immediately (the paired created event makes a fresh sequence; only the latest per prospect stays active). Duplicate webhook delivery → unique `calendlyEventId` replay guard. Failed sends retry each tick, cap 3 → skipped (logged `retry_cap_exceeded`, plus a server log line).
- **SAFETY**: no real send unless `RECONNECT_LIVE=true`. Dry-run still renders and logs the real email bodies to `ConfirmationSend` (dryRun=true) so copy can be QA'd from the DB before flipping live. Per-touch dedup: dry-run "sent" rows count as done ONLY while still in dry-run mode — flipping `RECONNECT_LIVE=true` makes touches that only dry-ran re-fire for real (still window-gated, so a T-1 whose day passed won't send stale) — prospects booked before go-live get their remaining touches. Texts additionally sit behind the global `SENDBLUE_LIVE` (via `sendConfirmation` `forceDryRun`, same pattern as origination).
- **Key files**: `src/lib/reconnect/{process,copy}.ts`, `src/lib/email.ts`, `src/app/api/reconnect/process/route.ts`, reconnect branches in `src/app/api/webhooks/calendly/route.ts` (created + canceled), exclusion in `src/app/api/sync/gcal/route.ts`. Middleware: `/api/reconnect/` is cron-exempt.
- **Send pings**: every REAL send (never dry-runs/skips) EMAILS all active closers' `TeamMember.email` from `Grassfed Reconnect <notifications@grsfd.ai>` — subject `Reconnect {touch} sent — {prospect}`.
- **Canary**: same fragility class as Known Bug #2 — the Calendly event type name must contain "reconnect" or events silently fall through to the demo filter/dedup. Watch `reconnect_created` audit rows.
- **Copy note**: text bodies, email body lines, and the "Great to chat." lead are Colin's locked wording; the touch #1 subject is Colin's locked "One more thing" (2026-09-29); the T-1 subject "Ahead of our call tomorrow" in `src/lib/reconnect/copy.ts` is a draft he has not objected to.

## Outbound Console (In Progress)

### What's Built (Phase 1 — DEPLOYED TO PRODUCTION)
- **Prisma schema**: Agent, OutboundCampaign, OutboundPush, ScheduledPush models added
- **Agent database**: 249,151 real estate agents imported from 48 state XLSX files via Google Drive
- **`/api/agents`**: GET with pagination + filters (state, city, production range, contacted status, search), POST, PATCH
- **`/api/agents/import`**: Bulk CSV import with upsert by email, handles homes.com column format
- **`/api/agents/gdrive`**: Google Drive auto-import using service account. Downloads XLSX files, parses with SheetJS, upserts by email. Supports batch import, single file, and wipe+reimport
- **`/agents` page**: Filterable table with checkboxes, CSV upload dialog, Google Drive import button, bulk action bar (push buttons placeholder)
- **Sidebar**: Agents + Outbound nav items added
- **Data cleaning on import**:
  - Names: agent_full_name split into first/last, Title Case normalized, non-first-names (initials, company names) replaced with "there" for "Hey there" outreach
  - Phones: normalized to +1XXXXXXXXXX format for GHL/SMS
  - Emails: first email taken if comma-separated, validated (must contain @)
  - Volumes: handles $1.2M / $500K suffixes, stored in cents
  - Cities/states/brokerages: Title Case normalized
- **Fields stored**: firstName, lastName, email, phone, city, state, brokerage, licenseNumber, yearsExperience, homeTypes, mlsNumber, totalTransactions, totalVolumeCents, avgTransactions, avgVolumeCents, contactCount, lastContactedAt, lastContactedChannel
- **Google Drive setup**: Service account `calendar-tracking@grassfed-calendar-tracking.iam.gserviceaccount.com` has access to Shared Drive folder `1oUm4jzKSLpNKjr7qsntwSd8oApn1Wswa` (Raw States). Google Drive API enabled on project 957665194986

### API Keys Collected (in .env locally, need to add to Vercel)
- `SMARTLEAD_API_KEY` — confirmed working, 180 campaigns visible
- `OMNI_VERIFIER_API_KEY` — for email validation before Smartlead push
- `GHL_API_KEY_1` + `GHL_API_KEY_2` — Private Integration bearer tokens for 2 rented sub-accounts

### What's Next (Phase 2)
1. **Data import decision**: DECIDED — Google Drive auto-pull. Endpoint built at `/api/agents/import-drive`. User shared "Raw States" folder (folder ID: `1oUm4jzKSLpNKjr7qsntwSd8oApn1Wswa`) with the service account email. All 50 states in one folder. Google auth helpers extracted to `src/lib/google-auth.ts`.
2. **Deploy Phase 1**: Push dev branch to production, run Prisma migration, add env vars to Vercel
3. **Smartlead push endpoint**: `/api/outbound/push` — format fields (Email, first_name, City case-sensitive), call Smartlead API
4. **Email validation gate**: `/api/agents/verify` — call Omni Verifier before Smartlead push, cache results
5. **GHL push endpoint**: Use Private Integration bearer tokens, create contacts + trigger workflow
6. **Outbound page**: Campaign cards with analytics, push history
7. **Batch push log**: when outbound batches go out, record them in the app. Do not post to Slack.
8. **Scheduled pushes**: Automated recurring pushes with filter criteria

### Smartlead Field Mapping (for push)
| Agent DB | Smartlead | Notes |
|---|---|---|
| email | Email | Case-sensitive, required |
| firstName | first_name | Email copy variable |
| city | City | Case-sensitive |
| lastName | last_name | Lead details |
| phone | phone | Lead details |
| state | state | Lead details |
| brokerage | company_name | Lead details |

### GHL Integration Notes
- Using Private Integration OAuth tokens (not legacy API keys)
- Scopes: contacts.readonly, contacts.write, workflows.readonly, locations.readonly
- workflows.write was not available — adding to workflow done via contacts API
- 2 rented A2P-approved sub-accounts for SMS sequences

### Data Source
- 220K real estate agents from homes.com (scraped)
- 50 Google Drive folders, one per state
- Fields: agent_full_name, emails, agent_phone_number, agency_name, city, state, closed_sales, total_value, price_range, average_price, lisence_number, Years_Experience
- Could grow to 2M with future data purchases
- Refreshed lists from same provider — import updates existing records by email match

## Known Bugs to Fix

- **Demo inbox coverage** — early invite replies can precede booking sync. Retry for one hour, rotating failed lookups behind untried messages. Provider notices without usable event and time evidence still depend on identifying the invitee. Two decline copies missed the identity check in the calendar replay. The separate cancellation routed. The later checks for status changes inside routine calendar mail have synthetic coverage only. Check that the team directory covers setter phones and Apple IDs. Verify direct and Calendly-line coverage against authorized SendBlue history before rollout. See [sample and limitations](docs/demo-inbox/README.md).
1. **Andrea Reeves-Witherspoon invisible** — marked no_show, GCal invite dragged to next Thursday, sync returns 0 updated. She's not visible in UI on any date. Needs DB investigation via `/api/debug?name=andrea`. Likely causes: (a) calendarEventId format mismatch preventing lookup, (b) booking in DismissedEvent table, (c) weekId pointing to nonexistent/wrong week. Four code fixes already applied in gcal/route.ts but her specific record needs manual investigation.
2. **Calendly webhook event type filter** — if event type names change in Calendly, the filter in `/api/webhooks/calendly/route.ts` needs updating. Canary: if `calendly_non_demo_skipped` audit entries pile up, the filter is wrong. Current keywords: `farm | just | demo | e-mailers | setup`.

## Branch Hygiene
- **Production branch is `main`** — all feature branches must be created from `origin/main`
- **Never chain branches** — branching from `claude/foo` instead of `main` causes drift
- **Merge back to main promptly** — don't leave work on feature branches for days
- **Delete old branches after merge** — stale `claude/*` branches cause confusion across sessions

## What Was Built (Apr 6-7 session)
- **Expenses page overhaul** (`/ceo/expenses`): Merged redundant Transactions page into Expenses. Added checkboxes + Select All per column, bulk action bar, re-categorize dropdown on ALL transactions, free-form notes input, natural language quick input per column
- **Deleted `/ceo/transactions`** page and sidebar link (redundant with Expenses)
- **Cost purpose system**: Added `costPurpose` field (cogs | cac | overhead) to `FinancialCategory` schema. Each expense category gets a purpose tag that drives unit economics
- **Expenses UI**: COGS/CAC/Overhead as primary badges on each transaction. Payroll is a separate checkbox toggle (not a classification). Clickable summary cards drill down to filtered view. Filters: All | Needs Review | COGS | CAC | Overhead | Payroll | Personal
- **"Configure Cost Types" panel**: Inline on Expenses page — toggle each category between COGS/CAC/Overhead with one click
- **3 payroll sub-categories**: Payroll - Sales (CAC), Payroll - Fulfillment (COGS), Payroll - Misc (Overhead)
- **PATCH `/api/ceo/categories`**: Update costPurpose per category
- **Seed defaults**: Email Infra/Automation/Data = COGS, Internal Marketing/Verification/CRM = CAC, Software/Communication/Accounting/Education/Fees = Overhead. GoDaddy moved from Email Infra to Internal Marketing (CAC). OmniVerifier = COGS (used for clients)
- **Metrics plan**: `METRICS-PLAN.md` in project root — 4-phase roadmap for unit economics

### Cost Purpose Classifications (confirmed with user)
| Category | Purpose | Notes |
|---|---|---|
| Email Infrastructure | COGS | Smartlead, PuzzleInboxes = client campaigns |
| Automation | COGS | Zapier/Make flows for client delivery |
| Data | COGS | BatchData/PropertyShark for client campaigns |
| Verification | COGS | OmniVerifier for client email verification |
| Internal Marketing | CAC | HighLevel, Calendly, Webflow, Wistia = lead gen |
| CRM | CAC | Airtable for internal sales tracking |
| Software | Overhead | ClickUp, Fireflies, Anthropic, Docusign etc |
| Communication | Overhead | Slack, Loom |
| Accounting | Overhead | QuickBooks |
| Education | Overhead | Hormozi, Affirm |
| Fees | Overhead | Bank/processing fees |
| All setter/closer payroll | CAC | Their job is acquisition |
| Onboarding team payroll | COGS | Client delivery |
| GoDaddy | CAC | Own domains, not client infra |

### Open Questions for Next Session
1. **COGS/CAC accuracy timing problem**: Expense charges don't all land in the same month as the service. COGS and CAC totals for a given month will be incomplete until all bills come in. The only truly real-time trustworthy metrics are revenue-based (cash collected, MRR, new revenue). Cost-based metrics (CAC, gross margin, contribution margin) are only accurate after monthly close. **Possible approaches**: (a) only show cost metrics for closed/past months, (b) show current month with a "provisional" flag, (c) use trailing averages (last 3 months of COGS / last 3 months of customers = smoothed CAC). Need to decide before building the metrics page.

2. **Payments that cross month boundaries**: Some payments go out in April for March work (e.g., Danielle, Belayneh, Ming, Venmo). Should we attribute expenses to the month they're paid or the month they're for? This affects P&L accuracy. Options: (a) use transaction date as-is (simple, matches bank statements), (b) let user override the "effective month" on specific transactions, (c) use accrual-basis with a `serviceMonth` field. Same question applies to revenue — if a client pays in April for March service, which month gets credit?

3. **Revenue method consistency across sales pages**: The CEO revenue dashboard pulls from Stripe/Payment table. The main sales dashboard pulls from Deal.month1Cash + Payment.amountCents. Need to verify these are consistent and that changes to the CEO financial system haven't broken the sales-facing KPIs (cash collected, cash/booking, cash/show, cash/close on the main dashboard).

### Post-deploy required
- Hit `POST /api/ceo/seed` to apply costPurpose defaults to existing categories
- User should review/adjust via "Configure Cost Types" on Expenses page
- Payroll transactions need payroll checkbox checked + category assigned on Expenses page

## What Was Built (Apr 3 session)
- **Closer verification cron**: was `/api/slack/closer/verify` at 8 PM ET. Removed with the rest of the Slack posters. Closers still confirm on `/demos`.
- **Setter verification env var fix**: `SLACK_DATAVERIFICATION_WEBHOOK_URL` (was mismatched as `SLACK_VERIFY_WEBHOOK_URL`)
- **Fireflies show detection overhaul**: 5-signal verification in both sync cron and webhook (summary_status, silent_meeting, sentence count, speaker count, content relevance keywords)
- **Smartlead import**: cherry-picked from orphaned branch — API client (`src/lib/smartlead.ts`), import route, UI page (`/smartlead`)
- **Admin lookup**: cherry-picked — `/api/admin/lookup` diagnostic endpoint
- **Calendly guard**: cherry-picked — invitee.canceled only cancels pending demos

## Remaining Pillars (in order)

- **Pending Colin's approval** — demo-level routing, stored conversation decisions, direct replies and email reconciliation. Apply the additive 20261230170000 migration before approved rollout. Run `npm run test:demo-inbox` against an isolated local sales_test database. Verify Missive organization and label IDs, parent mailbox behavior, body-only declines in calendar mail, the midnight ET rollover and next-demo-day call list. Review legacy roster chats and the [label inventory](docs/demo-inbox/README.md) separately. No automatic historical cleanup.
1. **Metrics Phase 1: Sales Efficiency** — NO schema changes needed. Build `GET /api/ceo/sales-efficiency` + `/ceo/metrics` page. Revenue per setter, cost per show/close, setter/closer ROI, outbound ROI, deal cycle time. Add trailing 30/60/90 day time dimensions. See `METRICS-PLAN.md` for full spec.
2. **Metrics Phase 3: Customer Model** — New `Customer` Prisma model. Backfill from existing Deal/Payment data. Enables LTV, LTV:CAC ratio, per-client P&L, cohort analysis, payback period. See `METRICS-PLAN.md`.
3. **Metrics Phase 4: MRR/Churn** — Add `reason` field to MrrEvent, support expansion/contraction events. Enables NRR, churn reasons, avg customer lifespan.
4. **Pillar 3: CEO Slack Deep Dive** — P&L summary, anomaly detection, cash flow week-over-week. User said "let's dive deeper when we do it"
5. **Pillar 4: UI Cleanup** — user will provide example UIs. Cleaner typography, mobile, cards
6. **Pillar 5: Admin/Auth** — no auth currently. Admin sees all, closers see their stuff, setters see bookings. Also filter returning revenue from sales team view
7. **Pillar 6: Weekly Video Coaching** — aggregate Fireflies transcripts, AI coaching highlights. User wants it "SICK" with Tuff Pigeon Doctor moments at the end
8. **Historical data import** — user will dump 2026 data "at the very end". Includes demos/sales data AND financial backfill via `/api/ceo/backfill` (Stripe payments by date range with subscription detection, refund tracking, and confidence scoring). March 2026 already backfilled and reconciled.

## Backlog (lower priority improvements)
- **Day-focused dashboard view** — main dashboard could have a "today" mode showing today's demos + cash instead of full week
- **Deals page simplification** — feels redundant with demos page financial feed. Consider making it admin-only or merging
- **Setter confirmation push** — Colin no longer wants a Slack nudge. Setters confirm on `/verify`.
- **Closer confirmation push** — Colin no longer wants a Slack nudge. Closers confirm on `/demos`.
- **Booking feed vertical layout** — currently vertical list in right column, could be improved with more detail
- **Booking feed closer assignment** — closer is shown but not always assigned at booking time
- **30 old demos with null setter** — historical demos from before March 9 have no setter attribution, affects all-time scoreboard

## Key Architecture Notes
- Import data in /src/app/api/import/route.ts has 133 static demos (historical)
- /api/setup POST wipes + re-imports (use sparingly)
- GCal sync uses service account JWT auth (no external libs)
- Fireflies API uses snake_case fields, date is millisecond timestamp
- Payment classification: revenueType (mrr/one_time/misc) + customerStatus (new/returning) are separate dimensions
- Both have override fields for manual correction
- Week starts on Monday (UTC)
