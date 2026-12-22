import assert from "node:assert/strict";
import test from "node:test";
import { buildHealthReport, envReport, type HealthDeps } from "./health";

function deps(over: Partial<HealthDeps> = {}): HealthDeps {
  return {
    env: {
      MISSIVE_BRIDGE_ENABLED: "true",
      MISSIVE_API_TOKEN: "secret-token-value",
      MISSIVE_CUSTOM_CHANNEL_ID: "chan",
      MISSIVE_WEBHOOK_SECRET: "whsec",
      MISSIVE_ORGANIZATION_ID: "org",
      MISSIVE_LABEL_TODAYS_DEMOS_ID: "l1",
      MISSIVE_LABEL_TOMORROWS_CONFIRMS_ID: "l2",
      MISSIVE_LABEL_SAME_DAY_RESCHEDULES_ID: "l3",
      MISSIVE_LABEL_MIA_INBOX_ID: "l-demos",
      MISSIVE_LABEL_MIA_DEMO_EMAIL_ID: "l-email",
      MISSIVE_SIDEBAR_TOKEN: "x".repeat(40),
      SESSION_SECRET: "a-strong-real-secret",
      SENDBLUE_LIVE: "false",
    },
    checkDb: async () => "ok",
    checkTable: async () => true,
    checkMissiveApi: async () => "ok",
    checkCalendly: async () => "ok",
    checkGoogleCalendar: async () => "ok",
    lastCronRefreshAt: async () => "2026-12-20T16:30:00.000Z",
    ...over,
  };
}

test("report contains booleans/status strings only — never secret values", async () => {
  const d = deps();
  const report = await buildHealthReport(d);
  const json = JSON.stringify(report);
  // No env VALUE may appear anywhere in the report.
  for (const value of Object.values(d.env)) {
    if (value && value.length > 4 && value !== "true" && value !== "false") {
      assert.equal(json.includes(value), false, `leaked env value ${value.slice(0, 4)}…`);
    }
  }
  assert.equal(report.db, "ok");
  assert.deepEqual(report.tables, {
    missiveConversation: true,
    missiveOutboundSend: true,
    missiveForwardedMessage: true,
    demoCoordinatorItem: true,
  });
  assert.equal((report.env as Record<string, boolean>).MISSIVE_API_TOKEN, true);
  assert.equal((report.env as Record<string, boolean>).MISSIVE_LABEL_MIA_INBOX_ID, true);
  assert.equal((report.env as Record<string, boolean>).SENDBLUE_LIVE, false);
  assert.equal(report.lastCronRefreshAt, "2026-12-20T16:30:00.000Z");
});

test("weak/missing config reads false", () => {
  const report = envReport({
    SESSION_SECRET: "grassfed-sales-default-secret-change-me",
    MISSIVE_SIDEBAR_TOKEN: "short",
  });
  assert.equal(report.SESSION_SECRET_STRONG, false);
  assert.equal(report.MISSIVE_SIDEBAR_TOKEN_STRONG, false);
  assert.equal(report.MISSIVE_BRIDGE_ENABLED, false);
  assert.equal(report.MISSIVE_API_TOKEN, false);
  assert.equal(report.MISSIVE_LABEL_MIA_INBOX_ID, false);
});

test("missing tables and failing probes surface as false/error", async () => {
  const report = await buildHealthReport(
    deps({
      checkTable: async () => false,
      checkDb: async () => "error",
      checkMissiveApi: async () => "error",
      checkGoogleCalendar: async (email) => (email === "colin@grsfd.co" ? "ok" : "error"),
    })
  );
  assert.equal(report.db, "error");
  assert.equal((report.tables as Record<string, boolean>).demoCoordinatorItem, false);
  assert.equal((report.google as Record<string, string>)["colin@grsfd.co"], "ok");
  assert.equal((report.google as Record<string, string>)["admin@grassfed.tech"], "error");
});
