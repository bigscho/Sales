# Mia's Demos inbox

## Where Mia should work

Use **Demos** for reschedules, cancellations, calendar declines and other relevant prospect replies. **Today’s Demos** and **Tomorrow’s Confirms** are rosters. A setter can start a group in a day view without adding it to Demos. **Same-Day Reschedules** and **Demo Emails** remain available for focused work. Missive supports [label mailboxes](https://missiveapp.com/docs/core-features/search-and-filter) and [pinned filters](https://missiveapp.com/docs/core-features/search-and-filter/faq). Excluding the entire SendBlue channel would hide requests in those same threads.

SendBlue sees a setter using a personal phone as inbound. Check the individual sender against the team directory, internal domains and configured internal group handles, including Apple IDs. Staff messages and outbound replies that pass relevance are context only. They cannot start a reschedule or renew inbox activity. An actual request can be the first message. A later useful prospect reply promotes an existing conversation immediately. Refresh keeps open requests visible and never promotes a thread just because its day changed. Check the team directory for unlisted setter handles before rollout. An unfamiliar sender can still be a prospect.

A separate read-only check found only recognized team senders in the available SendBlue history of 11 of 19 mapped group chats in Demos. This snapshot measures possible clutter, not expected removals. Preserve existing parent membership for unclassified chats while on the roster. Review old labels with Colin before changing them, keeping mixed threads and outstanding requests. Verify the Demos label mailbox with an approved test conversation before relying on the sidebar presentation.

## What routes

The unit of work is the scheduled demo. A matching person can still send a job inquiry, a promo reply or a support request.

- Use an unsuperseded Booking with a Demo, or a sales event verified by the live calendar sync within the past hour. Generic Intro events and unverified sidebar entries cannot establish eligibility. Search 14 days back through 45 days ahead. Prefer an active slot, then an open request. A pending slot stays active through two hours after start. A structured Calendly sales cancellation with an event ID, invitee and slot can survive removal from the active feed.
- Check the four closer inboxes, client records for both sender and invitee, and evidence linking the sender to one demo. Use the new message without quotes, prior thread evidence, time, outcome and unresolved requests. A short answer can inherit a scheduling question. A promo thread needs a fresh demo-specific request. Only uncertain human email linked to a demo can reach the optional model.
- Record the latest managed email decision per conversation, including the demo key, slot, message ID, time and reason. Recheck early unmatched scheduling mail for one hour. The ten-minute refresh keeps the newest useful slot notice and protects unresolved cancellations and reschedules. Later rejection, supersession, rebooking and completed demos can retire managed labels. Changes to shared labels never close, archive or delete a conversation or access Gmail.
- SendBlue groups use the webhook and catch-up. For one-to-one messages, including the automated Calendly line, trust authenticated SendBlue history for both numbers. Pair each prospect with the receiving line using the [SendBlue message fields](https://docs.sendblue.com/getting-started/webhooks/). Require explicit direction and two distinct +1 numbers. Signed Missive replies use that same pair, with the existing send gate, deduplication and opt-out checks. Direct conversations stay out of the group directory used for campaign sends.
- Direct routing requires the bridge and a valid `MISSIVE_CATCHUP_SINCE`. Normal polling looks back up to 48 hours or 300 messages, with a two-minute settling interval. Expect about 2–12 minutes under normal load. High volume, missing numbers, a different provider account or context outside this window can cost coverage. Useful text outside the day queues can surface on Demos for 24 hours. The same four subtags remain. Solomon's confirms split, promo sending and the CRO checker are unchanged.

## Retrospective evaluation on December 30, 2026

[Case ledger](cases.csv) contains 156 selected real events. Run `node scripts/score-demo-inbox.mjs` to recompute the tables from recorded decisions. The repository contains no raw inbox extracts. Unit tests in `routing.test.ts` use synthetic scenarios to exercise the implementation.

Manually mark route (+) for coordination, attendance problems, prep, timing changes, and actionable calendar responses. Mark skip (-) for unrelated work, support, promos without demo intent, routine notices and reactions. Separate uncertain (?) examples before computing precision and recall. Predictions are binary. The state and open-request flag describe the linked demo where available. Earlier team message indicates available thread context. Each email represents a separate conversation. Group pseudonyms identify repeated texts. An empty field means unavailable or inapplicable.

| Channel and split | Scored | Unclear | Before TP/FP/TN/FN | After TP/FP/TN/FN | Precision before → after | Recall before → after |
| --- | ---: | ---: | --- | --- | --- | --- |
| Email, all | 100 | 3 | 60/14/23/3 | 60/0/37/3 | 81.1% → 100% | 95.2% → 95.2% |
| Email, review | 78 | 2 | 47/14/14/3 | 47/0/28/3 | 77.0% → 100% | 94.0% → 94.0% |
| Email, held | 22 | 1 | 13/0/9/0 | 13/0/9/0 | 100% → 100% | 100% → 100% |
| Group texts, all | 48 | 5 | 31/11/6/0 | 31/0/17/0 | 73.8% → 100% | 100% → 100% |
| Group texts, review | 38 | 4 | 25/7/6/0 | 25/0/13/0 | 78.1% → 100% | 100% → 100% |
| Group texts, held | 10 | 1 | 6/4/0/0 | 6/0/4/0 | 60% → 100% | 100% → 100% |

**Email.** Sampled 62 labeled and 41 unlabeled conversations. Historical logs lacked conversation IDs, so unlabeled is a sampling category and does not prove rejection. Some mail predates the filter. Replay compared the deterministic email functions at `64d486a` and in this change on the same messages. No external AI calls. Scoring is at arrival. A useful update can later be superseded, and a retry earns no credit for the original miss.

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
2. At 17:02 UTC on December 30, 62 open Demo Emails conversations yielded **26 keep, 14 proposed label removals and 22 review**. The 14 comprise four superseded updates, five reconfirmations, three unrelated messages, a promo and a reconnect. Review includes 17 inactive notices and five unresolved links. Review those manually and check alternate addresses, mixed threads, current times and outstanding requests before approving any removals.
3. **Get Colin's approval before any cleanup, merge or deployment.** No historical inventory is imported by this migration. Before any approved rollout apply `20261230170000_missive_demo_routing` and verify sync, catch-up coverage, outbound line identity and opt-outs. The [branch-specific deployment rule](https://vercel.com/docs/project-configuration/git-configuration) suppresses automatic Vercel previews for this PR branch.
4. Leave `MISSIVE_DEMO_EMAIL_CLEANUP` off while comparing logged proposed removals with human review. It requires `MISSIVE_EMAIL_FILTER_ENABLED=true` and explicit enablement for managed email removals. For historical work, use a separately approved list of exact conversations. Re-read current labels, latest messages and booking state immediately before any change. Skip changed or uncertain rows. Remove only Demo Emails and, if no sibling subtag needs it, Demos. Preserve all other labels.
5. Compare counts, inspect exceptions and retain a restricted log of the exact labels removed. Disable the cleanup flag to halt automatic removals. Roll back by adding back only those labels. Never archive, close, delete or modify Gmail.
