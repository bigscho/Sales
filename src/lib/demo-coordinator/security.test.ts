// test-env must be first: it sets SESSION_SECRET before @/lib/auth captures it
// at module load (CJS require order follows import order).
import { TEST_SESSION_SECRET as RAW_SECRET } from "./test-env";
import assert from "node:assert/strict";
import test from "node:test";
import { SignJWT } from "jose";
import {
  exchangeSidebarToken,
  safeEqual,
  sidebarSigningKey,
  sidebarTokenConfigured,
  verifyCronBearer,
  verifySidebarAuth,
  verifySidebarJwt,
} from "./security";
import { verifySession, createSession } from "@/lib/auth";

const STRONG_TOKEN = "sidebar-token-0123456789abcdef-0123456789";
const ENV = {
  SESSION_SECRET: RAW_SECRET,
  MISSIVE_SIDEBAR_TOKEN: STRONG_TOKEN,
};

function req(opts: { bearer?: string; cookie?: string }) {
  return {
    headers: {
      get: (name: string) =>
        name.toLowerCase() === "authorization" && opts.bearer ? `Bearer ${opts.bearer}` : null,
    },
    cookies: {
      get: (name: string) =>
        name === "grassfed_session" && opts.cookie ? { value: opts.cookie } : undefined,
    },
  };
}

test("safeEqual: equal, unequal, and length-mismatched strings never throw", () => {
  assert.equal(safeEqual("abc", "abc"), true);
  assert.equal(safeEqual("abc", "abd"), false);
  assert.equal(safeEqual("abc", "abcdef"), false);
  assert.equal(safeEqual("", "x"), false);
});

test("valid token exchanges for a 12h JWT that verifies", async () => {
  const r = await exchangeSidebarToken(STRONG_TOKEN, ENV);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(await verifySidebarJwt(r.jwt, ENV), true);
  }
});

test("wrong or empty token → 401", async () => {
  const wrong = await exchangeSidebarToken("nope-".padEnd(40, "x"), ENV);
  assert.deepEqual(wrong, { ok: false, status: 401, error: "bad_token" });
  const empty = await exchangeSidebarToken("", ENV);
  assert.equal(empty.ok, false);
});

test("unset or short MISSIVE_SIDEBAR_TOKEN fails closed", async () => {
  const unset = await exchangeSidebarToken(STRONG_TOKEN, { SESSION_SECRET: RAW_SECRET });
  assert.deepEqual(unset, { ok: false, status: 503, error: "not_configured" });
  const short = await exchangeSidebarToken("short", {
    SESSION_SECRET: RAW_SECRET,
    MISSIVE_SIDEBAR_TOKEN: "short",
  });
  assert.deepEqual(short, { ok: false, status: 503, error: "not_configured" });
  assert.equal(sidebarTokenConfigured({ MISSIVE_SIDEBAR_TOKEN: "short" }), false);
});

test("unset or default SESSION_SECRET refuses to sign or verify", async () => {
  const noSecret = { MISSIVE_SIDEBAR_TOKEN: STRONG_TOKEN };
  assert.equal(sidebarSigningKey(noSecret), null);
  const r = await exchangeSidebarToken(STRONG_TOKEN, noSecret);
  assert.equal(r.ok, false);
  const defaulted = {
    SESSION_SECRET: "grassfed-sales-default-secret-change-me",
    MISSIVE_SIDEBAR_TOKEN: STRONG_TOKEN,
  };
  assert.equal(sidebarSigningKey(defaulted), null);
  const good = await exchangeSidebarToken(STRONG_TOKEN, ENV);
  assert.equal(good.ok, true);
  if (good.ok) {
    assert.equal(await verifySidebarJwt(good.jwt, defaulted), false);
  }
});

test("expired sidebar JWT → rejected", async () => {
  const key = sidebarSigningKey(ENV)!;
  const expired = await new SignJWT({ scope: "missive_sidebar" })
    .setProtectedHeader({ alg: "HS256" })
    .setAudience("missive-sidebar")
    .setIssuedAt(Math.floor(Date.now() / 1000) - 13 * 3600)
    .setExpirationTime(Math.floor(Date.now() / 1000) - 3600)
    .sign(key);
  assert.equal(await verifySidebarJwt(expired, ENV), false);
});

test("JWT signed with the RAW session secret is rejected by the sidebar verifier", async () => {
  const rawKey = new TextEncoder().encode(RAW_SECRET);
  const rawSigned = await new SignJWT({ scope: "missive_sidebar" })
    .setProtectedHeader({ alg: "HS256" })
    .setAudience("missive-sidebar")
    .setIssuedAt()
    .setExpirationTime("12h")
    .sign(rawKey);
  assert.equal(await verifySidebarJwt(rawSigned, ENV), false);
});

test("sidebar JWT is rejected by the normal session verifier (no escalation)", async () => {
  const r = await exchangeSidebarToken(STRONG_TOKEN, ENV);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(await verifySession(r.jwt), null);
  }
});

test("missing aud or scope → rejected", async () => {
  const key = sidebarSigningKey(ENV)!;
  const noScope = await new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setAudience("missive-sidebar")
    .setExpirationTime("12h")
    .sign(key);
  assert.equal(await verifySidebarJwt(noScope, ENV), false);
  const noAud = await new SignJWT({ scope: "missive_sidebar" })
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime("12h")
    .sign(key);
  assert.equal(await verifySidebarJwt(noAud, ENV), false);
});

test("verifySidebarAuth: bearer JWT passes, junk fails", async () => {
  const r = await exchangeSidebarToken(STRONG_TOKEN, ENV);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.deepEqual(await verifySidebarAuth(req({ bearer: r.jwt }), ENV), {
    ok: true,
    via: "bearer",
  });
  assert.equal((await verifySidebarAuth(req({ bearer: "garbage" }), ENV)).ok, false);
  assert.equal((await verifySidebarAuth(req({}), ENV)).ok, false);
});

test("verifySidebarAuth: session cookie allowed only for coordinator roles", async () => {
  const admin = await createSession({
    memberId: "m1",
    name: "Colin",
    role: "closer",
    accessRole: null,
    isAdmin: true,
  });
  assert.deepEqual(await verifySidebarAuth(req({ cookie: admin }), ENV), {
    ok: true,
    via: "session",
  });
  const rep = await createSession({
    memberId: "m2",
    name: "Rep",
    role: "setter",
    accessRole: "confirmations_rep",
    isAdmin: false,
  });
  assert.equal((await verifySidebarAuth(req({ cookie: rep }), ENV)).ok, true);
  const setter = await createSession({
    memberId: "m3",
    name: "Setter",
    role: "setter",
    accessRole: null,
    isAdmin: false,
  });
  assert.equal((await verifySidebarAuth(req({ cookie: setter }), ENV)).ok, false);
});

test("a raw session cookie value in the Bearer slot does not pass as a sidebar JWT", async () => {
  const admin = await createSession({
    memberId: "m1",
    name: "Colin",
    role: "closer",
    accessRole: null,
    isAdmin: true,
  });
  // Bearer-only request (no cookie): the session JWT must fail the derived-key check.
  const result = await verifySidebarAuth(req({ bearer: admin }), ENV);
  assert.equal(result.ok, false);
});

test("verifyCronBearer: fails closed without CRON_SECRET, matches with it", () => {
  const r = (auth: string | null) => ({
    headers: { get: (n: string) => (n.toLowerCase() === "authorization" ? auth : null) },
  });
  assert.equal(verifyCronBearer(r("Bearer s3cret"), {}), false);
  assert.equal(verifyCronBearer(r("Bearer s3cret"), { CRON_SECRET: "s3cret" }), true);
  assert.equal(verifyCronBearer(r("Bearer wrong"), { CRON_SECRET: "s3cret" }), false);
  assert.equal(verifyCronBearer(r(null), { CRON_SECRET: "s3cret" }), false);
});
