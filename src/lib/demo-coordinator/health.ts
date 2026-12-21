// Boolean-only health diagnostics for the Missive bridge + sidebar. Returns
// statuses and booleans ONLY — never secret values, tokens, or prospect PII.

type EnvLike = { [key: string]: string | undefined };

export interface HealthDeps {
  env: EnvLike;
  /** "ok" | "error" per probe; implementations must swallow their own errors. */
  checkDb(): Promise<"ok" | "error">;
  checkTable(table: string): Promise<boolean>;
  checkMissiveApi(): Promise<"ok" | "error" | "disabled">;
  checkCalendly(): Promise<"ok" | "error" | "disabled">;
  checkGoogleCalendar(email: string): Promise<"ok" | "error" | "disabled">;
  lastCronRefreshAt(): Promise<string | null>;
}

export const HEALTH_TABLES = [
  "missiveConversation",
  "missiveOutboundSend",
  "missiveForwardedMessage",
  "demoCoordinatorItem",
] as const;

export const HEALTH_CALENDARS = [
  "colin@grsfd.co",
  "matthew@grsfd.co",
  "admin@grassfed.tech",
  "colin@grassfed.tech",
] as const;

const DEFAULT_SESSION_SECRET = "grassfed-sales-default-secret-change-me";

export function envReport(env: EnvLike): Record<string, boolean> {
  return {
    MISSIVE_BRIDGE_ENABLED: env.MISSIVE_BRIDGE_ENABLED === "true",
    MISSIVE_API_TOKEN: !!env.MISSIVE_API_TOKEN,
    MISSIVE_CUSTOM_CHANNEL_ID: !!env.MISSIVE_CUSTOM_CHANNEL_ID,
    MISSIVE_WEBHOOK_SECRET: !!env.MISSIVE_WEBHOOK_SECRET,
    MISSIVE_ORGANIZATION_ID: !!env.MISSIVE_ORGANIZATION_ID,
    MISSIVE_LABEL_TODAYS_DEMOS_ID: !!env.MISSIVE_LABEL_TODAYS_DEMOS_ID,
    MISSIVE_LABEL_TOMORROWS_CONFIRMS_ID: !!env.MISSIVE_LABEL_TOMORROWS_CONFIRMS_ID,
    MISSIVE_LABEL_SAME_DAY_RESCHEDULES_ID: !!env.MISSIVE_LABEL_SAME_DAY_RESCHEDULES_ID,
    MISSIVE_EMAIL_FILTER_ENABLED: env.MISSIVE_EMAIL_FILTER_ENABLED === "true",
    MISSIVE_EMAIL_FILTER_AUTO_CLOSE:
      env.MISSIVE_EMAIL_FILTER_ENABLED === "true" && env.MISSIVE_EMAIL_FILTER_AUTO_CLOSE !== "false",
    MISSIVE_LABEL_MIA_DEMO_EMAIL_ID: !!env.MISSIVE_LABEL_MIA_DEMO_EMAIL_ID,
    MISSIVE_EMAIL_FILTER_AI_API_KEY: !!(
      env.MISSIVE_EMAIL_FILTER_AI_API_KEY ||
      env.ANTHROPIC_API_KEY ||
      env.OPENAI_API_KEY
    ),
    MISSIVE_SIDEBAR_TOKEN_STRONG:
      typeof env.MISSIVE_SIDEBAR_TOKEN === "string" && env.MISSIVE_SIDEBAR_TOKEN.length >= 32,
    SESSION_SECRET_STRONG:
      !!env.SESSION_SECRET && env.SESSION_SECRET !== DEFAULT_SESSION_SECRET,
    SENDBLUE_LIVE: env.SENDBLUE_LIVE === "true",
  };
}

export async function buildHealthReport(deps: HealthDeps): Promise<Record<string, unknown>> {
  const tables: Record<string, boolean> = {};
  for (const table of HEALTH_TABLES) {
    tables[table] = await deps.checkTable(table);
  }
  const google: Record<string, string> = {};
  for (const email of HEALTH_CALENDARS) {
    google[email] = await deps.checkGoogleCalendar(email);
  }
  return {
    db: await deps.checkDb(),
    tables,
    env: envReport(deps.env),
    missiveApi: await deps.checkMissiveApi(),
    calendly: await deps.checkCalendly(),
    google,
    lastCronRefreshAt: await deps.lastCronRefreshAt(),
  };
}
