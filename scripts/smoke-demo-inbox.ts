// Run with npm run test:demo-inbox against a local sales_test database.
// Use an empty private schema, synthetic contacts and mocked provider responses.
import assert from "node:assert/strict";
import { mock } from "node:test";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { PrismaClient } from "@prisma/client";
import { NextRequest } from "next/server";
import { etDateString, etDayBoundsUtc } from "@/lib/demo-coordinator/et-days";
import type { LiveDemoDisplay } from "@/lib/demo-coordinator/live-sync";
import { checkTextFlow } from "./demo-inbox-text-fixture";

async function checkInbox() {
  const now = new Date();
  const midnight = etDayBoundsUtc(etDateString(now)).endUtc;
  const demoDate = new Date(+midnight + 12 * 3600000);
  const contact = { prospectName: "Test Agent", prospectEmail: "invited@example.org", prospectPhone: "+12025550100" };
  const labels = new Map<string, Set<string>>();
  const unexpected: string[] = [];
  global.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === "api.calendly.com") {
      if (url.pathname === "/users/me") return Response.json({ resource: { current_organization: "mock" } });
      if (url.pathname === "/scheduled_events") return Response.json({ collection: [], pagination: {} });
      const old = url.pathname.endsWith("/old");
      return Response.json({ resource: {
        start_time: new Date(+demoDate - (old ? 3600000 : 0)).toISOString(),
        name: "Grassfed Demo", calendar_event: { external_id: "google-one" }, event_memberships: [],
      } });
    }
    if (url.pathname.endsWith("/messages/early")) return Response.json({ messages: {
      id: "early", from_field: { address: contact.prospectEmail }, to_fields: [{ address: "admin@grassfed.tech" }],
      subject: "Demo", body: "I need to move my appointment.",
    } });
    const match = url.pathname.match(/\/conversations\/([^/]+)$/);
    if (match) {
      const ids = match[1].split(",");
      const changes = init?.method === "PATCH" ? JSON.parse(String(init.body)).conversations : [];
      const conversations = ids.map(id => {
        const actual = labels.get(id) ?? new Set(["unrelated"]);
        const change = changes.find((c: { id: string }) => c.id === id);
        if (change) {
          assert.ok(Object.keys(change).every(k => ["id", "organization", "add_shared_labels", "remove_shared_labels"].includes(k)));
          for (const add of change.add_shared_labels ?? []) actual.add(add);
          for (const remove of change.remove_shared_labels ?? []) actual.delete(remove);
          labels.set(id, actual);
        }
        return { id, shared_labels: [...actual].map(id => ({ id })) };
      });
      return Response.json({ conversations });
    }
    if (url.pathname.endsWith("/messages")) return Response.json({ messages: [] });
    unexpected.push(url.pathname);
    throw new Error("Unexpected provider request");
  };

  const { prisma } = await import("@/lib/db");
  const { upsertConfirmItems, upsertRescheduleItem } = await import("@/lib/demo-coordinator/coordinator-items");
  const { scheduledDemos } = await import("@/lib/demo-coordinator/routing-prod");
  const { applyCoordinatorItemPatch } = await import("@/lib/demo-coordinator/item-patch");
  const { rememberEmail, reconcileDemoEmails } = await import("@/lib/demo-coordinator/email-lifecycle-prod");
  const { decideEmailFilter } = await import("@/lib/demo-coordinator/email-filter");
  const { prodEmailFilterLookups } = await import("@/lib/demo-coordinator/email-filter-prod");
  const { POST } = await import("@/app/api/webhooks/calendly/route");
  const week = await prisma.week.create({ data: { weekStart: now, weekEnd: new Date(+now + 7 * 86400000) } });
  const provider = {
    ...contact, sourceKey: "calendly:current", bookingId: null, calendlyEventUuid: "current",
    demoDate: demoDate.toISOString(), demoDateEt: etDateString(demoDate), addressKind: "none",
    verifiedDemoAt: now.toISOString(),
  } as LiveDemoDisplay;
  const early = {
    conversationId: "waiting", messageId: "early", fromName: contact.prospectName,
    fromEmail: contact.prospectEmail, toEmails: ["admin@grassfed.tech"], ccEmails: [],
    subject: "Demo", body: "I need to move my appointment.", preview: "", receivedAt: now, headers: {},
  };
  const lookups = prodEmailFilterLookups();
  const missing = await decideEmailFilter(early, lookups, { now, env: {} });
  assert.equal(missing.reason, "no_unique_demo");
  await rememberEmail(early, missing, now);
  assert.equal(await prisma.missiveDemoRetry.count(), 1);

  await upsertConfirmItems([provider]);
  await prisma.demoCoordinatorItem.updateMany({ data: {
    notes: "Call after noon", callAttempts: 1, callLog: [{ n: 1, at: now.toISOString(), outcome: "vm" }],
  } });
  const email = {
    conversationId: "change", messageId: "decline", fromName: "Google Calendar",
    fromEmail: "calendar-notification@google.com", toEmails: ["admin@grassfed.tech"],
    ccEmails: [], subject: "Updated invitation: Test Agent", headers: {}, preview: "",
    body: "Test Agent declined this invitation.", receivedAt: now,
  };
  const decline = await decideEmailFilter(email, lookups, { now, env: {} });
  assert.equal(decline.kind, "cancel");
  assert.equal((await rememberEmail(email, decline, now))?.demoKey, provider.sourceKey);
  const booking = await prisma.booking.create({ data: {
    ...contact, weekId: week.id, demoDate, calendarEventId: "calendly_current", googleEventId: "google-one",
    demo: { create: { weekId: week.id } },
  } });
  const sourceKey = "booking:" + booking.id;
  const synced = { ...provider, sourceKey, bookingId: booking.id };
  await upsertConfirmItems([synced]);
  const [card] = await prisma.demoCoordinatorItem.findMany();
  assert.equal(card.notes, "Call after noon");
  assert.equal(card.callAttempts, 1);
  assert.equal(card.sourceKey, sourceKey);
  assert.deepEqual((await scheduledDemos(now)).map(d => d.key), [sourceKey]);
  assert.equal((await prisma.missiveDemoEmail.findFirst())?.demoKey, sourceKey);
  const ordinary = { ...email, conversationId: "reference", messageId: "ordinary",
    subject: "Re: Demo", fromName: contact.prospectName, fromEmail: contact.prospectEmail, body: "See you tomorrow!" };
  const reply = await decideEmailFilter(ordinary, lookups, { now, env: {} });
  assert.equal(reply.kind, "reply");
  await rememberEmail(ordinary, reply, now);
  await reconcileDemoEmails(now);
  assert.deepEqual(labels.get("change"), new Set(["unrelated", "mail", "parent"]));
  assert.deepEqual(labels.get("reference"), new Set(["unrelated", "mail"]));
  assert.deepEqual(labels.get("waiting"), new Set(["unrelated", "mail", "parent"]));
  assert.equal(await prisma.missiveDemoRetry.count(), 0);

  async function cancel(id: string) {
    const response = await POST(new NextRequest("http://localhost/api/webhooks/calendly", {
      method: "POST", body: JSON.stringify({ event: "invitee.canceled", payload: {
        name: contact.prospectName, email: contact.prospectEmail, cancellation: { created_at: now.toISOString() },
        event: "https://api.calendly.com/scheduled_events/" + id,
      } }),
    }));
    assert.equal(response.status, 200);
  }
  await cancel("old");
  assert.equal((await prisma.demo.findFirst())?.status, "pending");
  assert.equal(await prisma.demoCoordinatorItem.count({ where: { kind: "reschedule" } }), 0);
  await checkTextFlow(now);
  const { refreshCoordinator } = await import("@/lib/demo-coordinator/refresh");
  const roster = await refreshCoordinator(now);
  assert.equal(roster.nextDemoDay, provider.demoDateEt);
  assert.deepEqual(labels.get("fixture-roster"), new Set(["unrelated", "tomorrow"]));
  assert.deepEqual(labels.get("fixture-direct"), new Set(["unrelated", "tomorrow", "parent", "same"]));
  await cancel("current");
  assert.equal((await prisma.demo.findFirst())?.status, "cancelled");
  await upsertRescheduleItem({ ...contact, sourceKey: provider.sourceKey, demoDate,
    rescheduleReason: "manual", source: "manual", addedBy: "sidebar", now });
  await upsertConfirmItems([synced]);
  const requests = await prisma.demoCoordinatorItem.findMany({ where: { kind: "reschedule" } });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].sourceKey, sourceKey);
  assert.deepEqual(new Set(requests[0].sources), new Set(["calendly", "manual", "text"]));
  assert.ok((await applyCoordinatorItemPatch(requests[0].id, { rebooked: true })).ok);
  await reconcileDemoEmails(now);
  assert.deepEqual(labels.get("change"), new Set(["unrelated"]));

  // A new message after resolution is separate work, even on the same thread.
  const later = new Date(Date.now() + 1000);
  const followup = { ...contact, sourceKey, demoDate, rescheduleReason: "keyword", source: "text",
    addedBy: "sendblue_inbound", now: later };
  assert.ok((await upsertRescheduleItem({ ...followup, inboundAt: now })).rebookedAt);
  assert.equal((await upsertRescheduleItem({ ...followup, inboundAt: later })).rebookedAt, null);
  await rememberEmail({ ...email, messageId: "new-request", receivedAt: later }, decline, later);
  await reconcileDemoEmails(later);
  assert.ok(labels.get("change")?.has("parent"));
  process.env.MISSIVE_DEMO_EMAIL_CLEANUP = "false";
  await reconcileDemoEmails(midnight);
  assert.ok(labels.get("change")?.has("parent"));
  process.env.MISSIVE_DEMO_EMAIL_CLEANUP = "true";
  mock.timers.setTime(+midnight);
  await refreshCoordinator(midnight);
  assert.deepEqual(labels.get("fixture-direct"), new Set(["unrelated"]));
  assert.deepEqual(labels.get("fixture-roster"), new Set(["unrelated"]));
  for (const id of ["change", "reference"]) assert.deepEqual(labels.get(id), new Set(["unrelated"]));
  assert.equal((await scheduledDemos(midnight))[0].openRequest, false);
  assert.deepEqual(unexpected, []);
}

async function main() {
  const url = new URL(process.env.DATABASE_URL ?? "");
  assert.ok(["postgres:", "postgresql:"].includes(url.protocol) && url.hostname === "127.0.0.1" &&
    url.pathname === "/sales_test" && !url.search && !url.hash, "Requires local 127.0.0.1/sales_test without query parameters");
  // Keep catch-up messages and receipt times on one day even during midnight runs.
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-30T18:00:00Z") });
  const schema = "demo_test_" + randomUUID().replaceAll("-", "");
  url.searchParams.set("schema", schema);
  delete process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  delete process.env.GOOGLE_SERVICE_ACCOUNT_KEY;
  Object.assign(process.env, {
    DATABASE_URL: url.href, CALENDLY_API_TOKEN: "mock", MISSIVE_BRIDGE_ENABLED: "true",
    MISSIVE_EMAIL_FILTER_ENABLED: "true", MISSIVE_DEMO_EMAIL_CLEANUP: "true", MISSIVE_ORGANIZATION_ID: "org",
    MISSIVE_API_TOKEN: "mock", MISSIVE_CUSTOM_CHANNEL_ID: "channel", MISSIVE_WEBHOOK_SECRET: "secret",
    MISSIVE_CATCHUP_SINCE: new Date(Date.now() - 3600000).toISOString(), MISSIVE_LABEL_MIA_INBOX_ID: "parent",
    MISSIVE_LABEL_MIA_DEMO_EMAIL_ID: "mail", MISSIVE_LABEL_SAME_DAY_RESCHEDULES_ID: "same",
    MISSIVE_LABEL_TODAYS_DEMOS_ID: "today", MISSIVE_LABEL_TOMORROWS_CONFIRMS_ID: "tomorrow",
    SENDBLUE_API_KEY_ID: "mock", SENDBLUE_API_SECRET: "mock", SENDBLUE_LINE_NUMBER: "+12025550199", SENDBLUE_LIVE: "true",
  });
  const client = new PrismaClient({ datasourceUrl: url.href });
  const originalFetch = global.fetch;
  try {
    execFileSync("node_modules/.bin/prisma", ["db", "push", "--skip-generate"], { stdio: "inherit" });
    await checkInbox();
    console.log("Demo inbox integration checks passed");
  } finally {
    mock.timers.reset();
    global.fetch = originalFetch;
    await (await import("@/lib/db")).prisma.$disconnect();
    await client.$executeRawUnsafe('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
    await client.$disconnect();
  }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
