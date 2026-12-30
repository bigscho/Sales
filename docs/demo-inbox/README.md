# Mia's Demos inbox

## Mia’s two daily jobs

1. **Demos** is the unified queue for cancellation requests, calendar declines, proposed times and reschedule requests received today. A reply choosing a new slot counts. An update or confirmation also goes to Demos when the current message reports the invitee declining or the event being canceled. Ordinary confirmations, link requests, informational updates and setter introductions stay out. Relevant mail remains available under **Demo Emails**. **Same-Day Reschedules** shows open coordinator requests.
2. **Tomorrow’s Confirms** is for calling booked prospects ahead of the next demo day. Keep the existing calendar logic that skips days without demos and Solomon’s separate confirmation list. **Today’s Demos** remains a roster. Neither roster creates inbox work.

Use the original arrival day in America/New_York, regardless of the scheduled date. The first ten-minute refresh after Eastern midnight expires yesterday’s work even if unresolved. Email removals require the approved cleanup flag. Replaying an old text, email or Calendly cancellation cannot create new work today when the provider timestamp is available. Without a timestamp, receipt time is used. This code leaves the setters’ no-show workflow alone.

SendBlue can report a setter’s personal phone as inbound. The bridge checks the author, including configured Apple IDs. Check team directory coverage before rollout. A prospect may request a change in the first message or later in the same group. Missive supports [label mailboxes](https://missiveapp.com/docs/core-features/search-and-filter) and [pinned filters](https://missiveapp.com/docs/core-features/search-and-filter/faq). Hiding the whole channel would also hide real requests.

A separate read-only check found only recognized team senders in the visible history of 11 of 19 mapped SendBlue groups in Demos. Review legacy group membership before rollout. Text label sync uses the current open request list for the parent and day membership for the roster labels. Check the parent mailbox in Missive with an approved test conversation.

## What routes

The unit of work is the scheduled demo. A matching person can still send a job inquiry, a promo reply or a support request.

- Use an unsuperseded Booking with a Demo, or a sales event verified by the live calendar sync within the past hour. Generic Intro events and unverified sidebar entries cannot establish eligibility. Search 14 days back through 45 days ahead. Prefer an active slot, then an open request. A pending slot stays active through two hours after start. A structured Calendly sales cancellation with an event ID, invitee and slot can survive removal from the active feed.
- Check the four closer inboxes, client records for both sender and invitee, and evidence linking the sender to one demo. Use the new message without quotes, prior thread evidence, time, outcome and unresolved requests. A short answer can inherit a scheduling question. A promo thread needs a fresh demo-specific request. Only uncertain human email linked to a demo can reach the optional model.
- Record the latest managed email decision per conversation, including the demo key, slot, message ID, time and reason. Recheck early unmatched scheduling mail for one hour. The ten-minute refresh keeps the newest useful slot notice and protects unresolved cancellations and reschedules through the end of their arrival day. Later rejection, supersession, rebooking and completed demos can retire managed labels. Changes to shared labels never close, archive or delete a conversation or access Gmail.
- SendBlue groups use the webhook and catch-up. For one-to-one messages, including the automated Calendly line, trust authenticated SendBlue history for both numbers. Pair each prospect with the receiving line using the [SendBlue message fields](https://docs.sendblue.com/getting-started/webhooks/). Require explicit direction and two distinct +1 numbers. Signed Missive replies use that same pair, with the existing send gate, deduplication and opt-out checks. Direct conversations stay out of the group directory used for campaign sends.
- Direct routing requires the bridge and a valid `MISSIVE_CATCHUP_SINCE`. Normal polling looks back up to 48 hours or 300 messages, with a two-minute settling interval. Expect about 2–12 minutes under normal load. High volume, missing numbers, a different provider account or context outside this window can cost coverage. The same four subtags remain. Solomon's confirms split, promo sending and the CRO checker are unchanged.

## Review findings and fixes

- An old Calendly cancellation could hit the next booking for the same contact. The webhook now requires the event ID or a unique mirror at the same time. A late booking sync moves notes, call attempts, active requests and message links together.
- An RSVP can be buried in an update. Check the current response and guest, ignoring quoted mail, controls and other attendees. A new human subject can contain the whole request. A short answer can inherit the immediately preceding team question from the same Eastern day.
- Missive can accept a label change before a timeout. Recheck the actual labels when an acknowledgement is uncertain. Keep ambiguous merges pending for review. Rebooking resolves work, and a later, timestamped request can reopen it.
- A SendBlue opener can come from a setter’s personal number. Preserve the roster and promote conversations when the prospect asks for a change. Direct replies require a signed webhook, evidence of a forwarded message and one unambiguous destination.

## Repeatable verification

Run `npm test` for the project suite. After generating the Prisma client, run the integration check with a local PostgreSQL database named `sales_test` and a user allowed to create schemas.

```sh
DATABASE_URL=postgresql://USER@127.0.0.1:5432/sales_test npm run test:demo-inbox
```

The runner accepts only the loopback address above, with no URL query or fragment. It creates a random private schema, runs synthetic messages against the real routing, webhook and refresh code, and drops that schema on exit. It mocks provider requests and exercises the calendar fallback with Google credentials disabled. Expected diagnostics include a refused merged reply, missing calendar credentials and a proposed email removal with cleanup off.

Check that reference mail and the setter group never get the parent action label, an early request recovers after booking sync, a direct reply goes to the original line once, and a delayed cancellation leaves a newer booking untouched. The same run checks rebooking, fresh requests, next-day confirmations, expiration at Eastern midnight and preservation of unrelated labels.

## Retrospective evaluation on December 30, 2026

[Case ledger](cases.csv) contains 156 selected real events. Run `node scripts/score-demo-inbox.mjs` to recompute the tables from recorded decisions. The repository contains no raw inbox extracts. Unit tests in `routing.test.ts` use synthetic scenarios to exercise the implementation.

### Unified inbox on calendar notices

Applying the daily action criterion at arrival to 63 stored calendar decisions gives the following results. Positives are cancellations, declines and proposed times. Routine notices, reconfirmations, tentative responses and informational updates are negatives for this view. This analysis uses the recorded calendar decisions and does not estimate live performance on human messages.

| Split | Before TP/FP/TN/FN | After TP/FP/TN/FN | Precision | Recall |
| --- | --- | --- | --- | --- |
| All 63 | 31/25/6/1 | 30/0/31/2 | 55.4% → 100% | 96.9% → 93.8% |
| Review 51 | 19/25/6/1 | 18/0/31/2 | 43.2% → 100% | 95.0% → 90.0% |
| Held 12 | 12/0/0/0 | 12/0/0/0 | 100% → 100% | 100% → 100% |

Both missed declines concerned the same cancellation. Its structured notice still routed. All held calendar cases were positive, so this split cannot validate the reduction in false positives. The original raw content was discarded. The ledger lacks enough wording and sender details to rescore human replies or text requests under the new definition. Synthetic tests cover midnight rollover and the additional checks for declines and cancellations inside otherwise routine messages. The historical figures predate those body checks and the subsequent routing review. The integration fixtures are separate from these figures.

### Earlier evaluation of general relevance

The following table measures the earlier, broader question of which messages belong in a demo conversation. It does not measure the narrower daily action queue.

Manually mark route (+) for coordination, attendance problems, prep, timing changes, and actionable calendar responses. Mark skip (-) for unrelated work, support, promos without demo intent, routine notices and reactions. Separate uncertain (?) examples before computing precision and recall. Predictions are binary. The state and open-request flag describe the linked demo where available. Earlier team message indicates available thread context. Each email represents a separate conversation. Group pseudonyms identify repeated texts. An empty field means unavailable or inapplicable.

| Channel and split | Scored | Unclear | Before TP/FP/TN/FN | After TP/FP/TN/FN | Precision before → after | Recall before → after |
| --- | ---: | ---: | --- | --- | --- | --- |
| Email, all | 100 | 3 | 60/14/23/3 | 60/0/37/3 | 81.1% → 100% | 95.2% → 95.2% |
| Email, review | 78 | 2 | 47/14/14/3 | 47/0/28/3 | 77.0% → 100% | 94.0% → 94.0% |
| Email, held | 22 | 1 | 13/0/9/0 | 13/0/9/0 | 100% → 100% | 100% → 100% |
| Group texts, all | 48 | 5 | 31/11/6/0 | 31/0/17/0 | 73.8% → 100% | 100% → 100% |
| Group texts, review | 38 | 4 | 25/7/6/0 | 25/0/13/0 | 78.1% → 100% | 100% → 100% |
| Group texts, held | 10 | 1 | 6/4/0/0 | 6/0/4/0 | 60% → 100% | 100% → 100% |

**Email.** Sampled 62 labeled and 41 unlabeled conversations. Historical logs lacked conversation IDs, so unlabeled is a sampling category and does not prove rejection. Some mail predates the filter. Replay compared the deterministic email functions at `64d486a` and in the initial draft on the same messages. No external AI calls. Scoring is at arrival. A useful update can later be superseded, and a retry earns no credit for the original miss.

**Texts.** Used 47 forwarded group message previews and six filtered internal events checked against internal status and forwarding records. Baseline is observed forwarding. This measures message relevance before the separate author and parent-label decision. The group scores do not measure final Demos visibility. Replay used the new identity and relevance functions with available participant phones, earlier team messages and booking state. Internal events were excluded by the internal-group gate in both versions. Previews can truncate. No authorized provider history was available for direct traffic or other rejected texts. Direct and automated-line tests used simulated provider responses. Their real precision and recall remain unknown.

**As-of reconstruction.** Restrict bookings, demos, coordinator entries and client evidence to records available by receipt. Apply supersession and rebooking only once effective, reverse later slot changes with audit before-images, and use then-known status or pending when no prior status can be established. Use only earlier thread messages for context. Mutable identities and incomplete audits limit reconstruction. The proposed replay has no historical fresh-verification stamps. No subsequent labels or eventual outcomes are prediction inputs.

**Limits.** Held conversations were separate from review conversations. Additional older email was sampled after initial implementation. Text splitting was retrospective, with examples seen during development and tuning cases assigned to review. This is a selected, unblinded sample. Repeated notices for one demo and few known negatives among filtered texts limit generalization. Validate against a new, blind time window with both routed and rejected SendBlue traffic before relying on population estimates.

### Where decisions changed

- Cases 001–009 and 017–021 remove hiring, contractor, service, reconnect, promotional and reconfirmation false positives. Case 026 keeps a one-word response to a reschedule. Case 027 keeps a time change in a promo thread.
- Eight linked messages with a different non-provider sender address were retained by both versions, including RSVP aliases and human link and cancellation replies. This subset excludes unknown identities.
- Case 051 recovers a tentative response. Case 057 loses a decline that lacked a unique booking. Case 065 is another missed decline for the same cancellation. The structured cancellation itself routed. Case 023 preceded its booking by about eight minutes and both versions missed it at arrival.
- Texts 140–150 remove a pleasantry, reactions and support traffic. Five unclear acknowledgments and three unclear emails remain visible in the ledger and excluded from the metrics.

## Read-only cleanup plan

1. With read-only DB access and the existing Missive label configuration run `npx tsx scripts/preview-demo-emails.ts --before-migration`. Omit the flag once the schema and fresh verification stamps exist. This script only reads, never calls AI and has no apply mode. Keep the ID-level output restricted.
2. At 18:54 UTC on December 30, the read-only inventory found **71 open Demo Emails conversations**. Two calendar cancellations or declines belonged in Demos. Six updates belonged only under Demo Emails. Of the 39 proposed removals from both labels, 23 were from earlier days, six were routine notices, four were superseded updates and six were unrelated, promo or reconnect mail. Leave 24 for review, consisting of 19 inactive notices and five unresolved identities. This is a snapshot of existing labels. It is separate from the historical evaluation.
3. **Get Colin's approval before any cleanup, merge or deployment.** No historical inventory is imported by this migration. Before any approved rollout apply `20261230170000_missive_demo_routing` and verify `MISSIVE_ORGANIZATION_ID`, all five label IDs, sync, catch-up coverage, outbound line identity and opt-outs. Confirm the Missive parent mailbox displays conversations carrying the parent label without automatically including all its subtags. Review any unresolved merge or removal warnings. The [branch-specific deployment rule](https://vercel.com/docs/project-configuration/git-configuration) suppresses automatic Vercel previews for this PR branch.
4. Leave `MISSIVE_DEMO_EMAIL_CLEANUP` off while comparing logged proposed removals with human review. It requires `MISSIVE_EMAIL_FILTER_ENABLED=true` and explicit enablement for managed email removals. For historical work, use a separately approved list of exact conversations. Re-read current labels, latest messages and booking state immediately before any change. Skip changed or uncertain rows. For reference mail remove only Demos. For expired mail remove Demo Emails and Demos. Preserve Demos wherever a same-day request still needs it. Preserve both roster labels and unrelated labels.
5. Compare counts, inspect exceptions and retain a restricted log of the exact labels removed. Disable the cleanup flag to halt automatic removals. Roll back by adding back only those labels. Never archive, close, delete or modify Gmail.
