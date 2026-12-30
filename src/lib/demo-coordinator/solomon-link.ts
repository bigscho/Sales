// Private Solomon confirms link. The secret lives in the URL #auth= fragment
// (never sent to the server, so never in Vercel logs or Referer). It is
// derived from SESSION_SECRET with its own HMAC label and the in-repo
// linkVersion, so merge needs no new env var. Bump linkVersion to rotate.
//
// The exchanged JWT uses a different derived key, audience, and scope from
// both the dashboard session and the Missive sidebar JWT, so this link can
// never escalate into those surfaces.

import { createHmac } from "crypto";
import { SignJWT, jwtVerify } from "jose";
import { safeEqual } from "./security";
import { solomonExperimentEnabled, SOLOMON_EXPERIMENT } from "./solomon-experiment";

const DEFAULT_SESSION_SECRET = "grassfed-sales-default-secret-change-me";
const TOKEN_LABEL_PREFIX = "solomon-confirms-link-v";
const JWT_LABEL = "solomon-confirms-jwt-v1";
const AUD = "solomon-confirms";
const SCOPE = "solomon_confirms";
const TTL = "30d";

type EnvLike = { [key: string]: string | undefined };

function sessionSecret(env: EnvLike): string | null {
  const secret = env.SESSION_SECRET;
  if (!secret || secret === DEFAULT_SESSION_SECRET) return null;
  return secret;
}

/** Unguessable link token, or null when SESSION_SECRET is unset/default or the experiment is off. */
export function solomonLinkToken(env: EnvLike = process.env): string | null {
  if (!solomonExperimentEnabled(env)) return null;
  const secret = sessionSecret(env);
  if (!secret) return null;
  return createHmac("sha256", secret)
    .update(`${TOKEN_LABEL_PREFIX}${SOLOMON_EXPERIMENT.linkVersion}`)
    .digest("base64url");
}

export function solomonLinkSigningKey(env: EnvLike = process.env): Uint8Array | null {
  const secret = sessionSecret(env);
  if (!secret) return null;
  return new Uint8Array(createHmac("sha256", secret).update(JWT_LABEL).digest());
}

export type SolomonExchangeResult =
  | { ok: true; jwt: string }
  | { ok: false; status: 401 | 403 | 503; error: "bad_token" | "experiment_off" | "not_configured" };

export async function exchangeSolomonLinkToken(
  presented: string | null | undefined,
  env: EnvLike = process.env
): Promise<SolomonExchangeResult> {
  if (!solomonExperimentEnabled(env)) {
    return { ok: false, status: 403, error: "experiment_off" };
  }
  const expected = solomonLinkToken(env);
  const key = solomonLinkSigningKey(env);
  if (!expected || !key) return { ok: false, status: 503, error: "not_configured" };
  if (typeof presented !== "string" || !presented || !safeEqual(presented, expected)) {
    return { ok: false, status: 401, error: "bad_token" };
  }
  const jwt = await new SignJWT({ scope: SCOPE, v: SOLOMON_EXPERIMENT.linkVersion })
    .setProtectedHeader({ alg: "HS256" })
    .setAudience(AUD)
    .setIssuedAt()
    .setExpirationTime(TTL)
    .sign(key);
  return { ok: true, jwt };
}

export async function verifySolomonLinkJwt(
  token: string,
  env: EnvLike = process.env
): Promise<boolean> {
  if (!solomonExperimentEnabled(env)) return false;
  const key = solomonLinkSigningKey(env);
  if (!key) return false;
  try {
    const { payload } = await jwtVerify(token, key, { audience: AUD });
    return payload.scope === SCOPE && payload.v === SOLOMON_EXPERIMENT.linkVersion;
  } catch {
    return false;
  }
}

export async function verifySolomonLinkAuth(
  request: { headers: { get(name: string): string | null } },
  env: EnvLike = process.env
): Promise<boolean> {
  const header = request.headers.get("authorization")?.trim() ?? "";
  if (!header.startsWith("Bearer ")) return false;
  const token = header.slice("Bearer ".length).trim();
  return !!token && (await verifySolomonLinkJwt(token, env));
}

/** Notes writes must name the notes value the client last loaded. */
export function notesWriteAllowed(
  current: string | null | undefined,
  expected: unknown
): boolean {
  if (typeof expected !== "string" && expected !== null) return false;
  return (current ?? "") === (expected ?? "");
}
