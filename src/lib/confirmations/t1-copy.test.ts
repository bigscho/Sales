import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";
import { runT1Cron } from "./t1-cron";
import {
  classifyListingInput,
  isCleanSingleAddress,
  renderT1,
  renderT1Generic,
  t1MessageBody,
} from "./copy";
import { easternHour, isT1ScheduleSlot } from "./guards";

const GENERIC =
  "The property count is done. There's a solid amount of valid emails we can hit. We can show you this more visually tomorrow. Are there any other active listings/sales or zip codes you want us to do beforehand? We might as well — happy to do it.";

test("generic T-1 fallback names no property and keeps the confirmation ask", () => {
  assert.equal(renderT1Generic(), GENERIC);
  assert.match(GENERIC, /^The property count is done\./);
  assert.doesNotMatch(GENERIC, /\b\d{1,6}\s+[A-Za-z]/);
  assert.match(GENERIC, /We can show you this more visually tomorrow/);
  assert.match(GENERIC, /happy to do it\.$/);
});

test("a clean single Calendly address keeps the address-specific wording", () => {
  const cls = classifyListingInput("1442 Filbert St, San Francisco");
  assert.equal(cls.caseType, "single");
  assert.equal(cls.addressSource, "calendly");
  assert.equal(cls.ambiguous, false);
  assert.equal(isCleanSingleAddress(cls), true);
  const body = t1MessageBody(cls, 275);
  assert.equal(
    body,
    renderT1({ caseType: "single", addressVariable: "1442 Filbert St, San Francisco", count: 275 })
  );
  assert.match(body, /^1442 Filbert St, San Francisco email counts are done\. We have about 275 valid emails/);
});

test("missing, messy, ambiguous, multiple, and zip bookings use the generic fallback", () => {
  const samples = [
    classifyListingInput(null),
    classifyListingInput(""),
    classifyListingInput("   "),
    classifyListingInput(null, "Austin"),
    classifyListingInput("somewhere downtown"),
    classifyListingInput("88 Oak Dr and 12 Birch Ln"),
    classifyListingInput("12 Main St, 34 Oak Ave"),
    classifyListingInput("90210, 94107"),
    classifyListingInput("1442 Filbert St 88 Oak Dr"),
  ];
  for (const cls of samples) {
    assert.equal(isCleanSingleAddress(cls), false, JSON.stringify(cls));
    assert.equal(t1MessageBody(cls, 280), GENERIC, JSON.stringify(cls));
  }
});

test("T-1 slot is 2 PM Eastern in both EST and EDT", () => {
  assert.equal(easternHour(new Date("2026-12-11T19:00:00.000Z")), 14);
  assert.equal(isT1ScheduleSlot(new Date("2026-12-11T19:00:00.000Z")), true); // 2 PM EST
  assert.equal(isT1ScheduleSlot(new Date("2026-12-11T19:30:00.000Z")), true);
  assert.equal(isT1ScheduleSlot(new Date("2026-12-11T18:00:00.000Z")), false); // 1 PM EST
  assert.equal(isT1ScheduleSlot(new Date("2026-12-11T20:00:00.000Z")), false); // 3 PM EST

  assert.equal(easternHour(new Date("2026-07-15T18:00:00.000Z")), 14);
  assert.equal(isT1ScheduleSlot(new Date("2026-07-15T18:00:00.000Z")), true); // 2 PM EDT
  assert.equal(isT1ScheduleSlot(new Date("2026-07-15T19:00:00.000Z")), false); // 3 PM EDT

  // Spring-forward and fall-back days: 2 PM still happens once, after the 2 AM change.
  assert.equal(isT1ScheduleSlot(new Date("2026-03-08T18:00:00.000Z")), true);
  assert.equal(isT1ScheduleSlot(new Date("2026-11-01T19:00:00.000Z")), true);
  assert.equal(isT1ScheduleSlot(new Date("2026-11-01T18:00:00.000Z")), false);
});

test("an authenticated T-1 GET outside 2 PM ET does not open the worklist", async () => {
  const prevSecret = process.env.CRON_SECRET;
  const prevDb = process.env.DATABASE_URL;
  process.env.CRON_SECRET = "test-secret";
  delete process.env.DATABASE_URL;
  try {
    const summer = await runT1Cron(
      new NextRequest("http://localhost/api/confirmations/t1", {
        method: "GET",
        headers: { authorization: "Bearer test-secret" },
      }),
      new Date("2026-07-15T19:00:00.000Z") // 3 PM EDT, the old 19:00 UTC tick
    );
    assert.equal(summer.status, 200);
    const body = await summer.json();
    assert.equal(body.ran, false);
    assert.equal(body.reason, "outside_2pm_et");
    assert.equal(body.etHour, 15);

    const head = await runT1Cron(
      new NextRequest("http://localhost/api/confirmations/t1", {
        method: "HEAD",
        headers: { authorization: "Bearer test-secret" },
      }),
      new Date("2026-12-11T19:00:00.000Z")
    );
    assert.equal(head.status, 405);
    assert.equal((await head.json()).error, "method_not_allowed");
  } finally {
    if (prevSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevSecret;
    if (prevDb === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDb;
  }
});
