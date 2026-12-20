// Sidebar auth: fragment-token exchange → short-lived derived-key JWT.
//
// The Missive iFrame URL carries MISSIVE_SIDEBAR_TOKEN in the #auth= fragment
// (never sent to the server in a URL, so never in Vercel logs or Referer). The
// client exchanges it once at /api/missive-sidebar/session for a 12h JWT and
// sends that as `Authorization: Bearer`.
//
// The JWT is signed with a key DERIVED from SESSION_SECRET
// (HMAC-SHA256(SESSION_SECRET, "missive-sidebar-v1")), never the raw secret:
// a sidebar JWT must not verify as a grassfed_session cookie and a session
// cookie must not pass as a sidebar bearer — the sidebar scope can never
// escalate into the dashboard, or vice versa.
//
// Everything fails closed: unset/default SESSION_SECRET or an unset/short
// MISSIVE_SIDEBAR_TOKEN refuses to sign, verify, or exchange.

import { createHash, createHmac, timingSafeEqual } from "crypto";
import { SignJWT, jwtVerify } from "jose";
import { verifySession, SESSION_COOKIE } from "@/lib/auth";

const DEFAULT_SESSION_SECRET = "grassfed-sales-default-secret-change-me";
const DERIVE_LABEL = "missive-sidebar-v1";
const SIDEBAR_AUD = "missive-sidebar";
const SIDEBAR_SCOPE = "missive_sidebar";
const SIDEBAR_TTL = "12h";
const MIN_TOKEN_LENGTH = 32;

/** Session roles allowed to use the sidebar APIs with a normal dashboard cookie. */
const ALLOWED_SESSION_ROLES = new Set(["admin", "show_rate_rep", "confirmations_rep"]);

type EnvLike = { [key: string]: string | undefined };

/** Constant-time string compare. Hashes first so length mismatches neither throw nor leak. */
export function safeEqual(a: string, b: string): boolean {
  const ah = createHash("sha256").update(a, "utf8").digest();
  const bh = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(ah, bh);
}

/** Derived signing key, or null when SESSION_SECRET is unset/default (fail closed). */
export function sidebarSigningKey(env: EnvLike = process.env): Uint8Array | null {
  const secret = env.SESSION_SECRET;
  if (!secret || secret === DEFAULT_SESSION_SECRET) return null;
  return new Uint8Array(createHmac("sha256", secret).update(DERIVE_LABEL).digest());
}

/** True only when MISSIVE_SIDEBAR_TOKEN is configured strongly enough to use. */
export function sidebarTokenConfigured(env: EnvLike = process.env): boolean {
  const token = env.MISSIVE_SIDEBAR_TOKEN;
  return typeof token === "string" && token.length >= MIN_TOKEN_LENGTH;
}

export type ExchangeResult =
  | { ok: true; jwt: string }
  | { ok: false; status: 401 | 503; error: "bad_token" | "not_configured" };

/** Exchange the fragment token for a 12h sidebar JWT. Fails closed on weak config. */
export async function exchangeSidebarToken(
  presented: string | null | undefined,
  env: EnvLike = process.env
): Promise<ExchangeResult> {
  const key = sidebarSigningKey(env);
  if (!key || !sidebarTokenConfigured(env)) {
    return { ok: false, status: 503, error: "not_configured" };
  }
  if (typeof presented !== "string" || !presented || !safeEqual(presented, env.MISSIVE_SIDEBAR_TOKEN!)) {
    return { ok: false, status: 401, error: "bad_token" };
  }
  const jwt = await new SignJWT({ scope: SIDEBAR_SCOPE })
    .setProtectedHeader({ alg: "HS256" })
    .setAudience(SIDEBAR_AUD)
    .setIssuedAt()
    .setExpirationTime(SIDEBAR_TTL)
    .sign(key);
  return { ok: true, jwt };
}

/** Verify a sidebar bearer JWT: derived key + aud + scope. Anything else fails. */
export async function verifySidebarJwt(token: string, env: EnvLike = process.env): Promise<boolean> {
  const key = sidebarSigningKey(env);
  if (!key) return false;
  try {
    const { payload } = await jwtVerify(token, key, { audience: SIDEBAR_AUD });
    return payload.scope === SIDEBAR_SCOPE;
  } catch {
    return false;
  }
}

export interface SidebarAuthResult {
  ok: boolean;
  via: "bearer" | "session" | null;
}

type RequestLike = {
  headers: { get(name: string): string | null };
  cookies: { get(name: string): { value: string } | undefined };
};

/**
 * Sidebar API auth. Accepts ONLY:
 *  (a) `Authorization: Bearer <sidebar jwt>` (derived key, aud+scope checked), or
 *  (b) a valid grassfed_session cookie whose role is admin, show_rate_rep, or
 *      confirmations_rep (so the dashboard-logged-in coordinator can open the
 *      page outside Missive).
 * A raw session JWT in the Bearer slot fails (a) — it is signed with the raw
 * SESSION_SECRET, not the derived key. New API routes verify auth themselves:
 * middleware skips any path containing ".", so it cannot be trusted here.
 */
export async function verifySidebarAuth(
  request: RequestLike,
  env: EnvLike = process.env
): Promise<SidebarAuthResult> {
  const header = request.headers.get("authorization")?.trim() ?? "";
  if (header.startsWith("Bearer ")) {
    const token = header.slice("Bearer ".length).trim();
    if (token && (await verifySidebarJwt(token, env))) return { ok: true, via: "bearer" };
  }
  const cookie = request.cookies.get(SESSION_COOKIE)?.value;
  if (cookie) {
    const session = await verifySession(cookie);
    if (session) {
      const role = session.accessRole || session.role;
      if (session.isAdmin || ALLOWED_SESSION_ROLES.has(role)) {
        return { ok: true, via: "session" };
      }
    }
  }
  return { ok: false, via: null };
}

/** Bearer CRON_SECRET check for the refresh cron + health endpoint. Fails closed. */
export function verifyCronBearer(
  request: { headers: { get(name: string): string | null } },
  env: EnvLike = process.env
): boolean {
  const secret = env.CRON_SECRET;
  if (!secret) return false;
  const header = request.headers.get("authorization")?.trim() ?? "";
  const prefix = "Bearer ";
  return header.startsWith(prefix) && safeEqual(header.slice(prefix.length), secret);
}
