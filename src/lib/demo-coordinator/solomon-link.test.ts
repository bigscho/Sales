import { TEST_SESSION_SECRET as RAW_SECRET } from "./test-env";
import assert from "node:assert/strict";
import test from "node:test";
import { SignJWT } from "jose";
import {
  exchangeSolomonLinkToken,
  notesWriteAllowed,
  solomonLinkSigningKey,
  solomonLinkToken,
  verifySolomonLinkJwt,
} from "./solomon-link";
import { exchangeSidebarToken, verifySidebarJwt } from "./security";
import { SOLOMON_EXPERIMENT } from "./solomon-experiment";

const ENV = {
  SESSION_SECRET: RAW_SECRET,
  SOLOMON_CONFIRMS_EXPERIMENT: "true",
};

test("link token is derived, stable, and long enough to be unguessable", () => {
  const a = solomonLinkToken(ENV);
  const b = solomonLinkToken(ENV);
  assert.ok(a && a.length >= 32);
  assert.equal(a, b);
});

test("unset or default SESSION_SECRET fails closed", () => {
  assert.equal(solomonLinkToken({ SOLOMON_CONFIRMS_EXPERIMENT: "true" }), null);
  assert.equal(
    solomonLinkToken({
      SESSION_SECRET: "grassfed-sales-default-secret-change-me",
      SOLOMON_CONFIRMS_EXPERIMENT: "true",
    }),
    null
  );
});

test("experiment off yields no token and refuses exchange", async () => {
  const off = { ...ENV, SOLOMON_CONFIRMS_EXPERIMENT: "false" };
  assert.equal(solomonLinkToken(off), null);
  const result = await exchangeSolomonLinkToken("anything", off);
  assert.deepEqual(result, { ok: false, status: 403, error: "experiment_off" });
});

test("valid fragment token exchanges for a JWT that verifies", async () => {
  const token = solomonLinkToken(ENV)!;
  const result = await exchangeSolomonLinkToken(token, ENV);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(await verifySolomonLinkJwt(result.jwt, ENV), true);
});

test("wrong fragment token is rejected", async () => {
  const result = await exchangeSolomonLinkToken("nope-".padEnd(40, "x"), ENV);
  assert.deepEqual(result, { ok: false, status: 401, error: "bad_token" });
});

test("Solomon JWT cannot verify as a Missive sidebar JWT", async () => {
  const token = solomonLinkToken(ENV)!;
  const result = await exchangeSolomonLinkToken(token, ENV);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(await verifySidebarJwt(result.jwt, { ...ENV, MISSIVE_SIDEBAR_TOKEN: "sidebar-token-0123456789abcdef-0123456789" }), false);
});

test("sidebar JWT cannot verify as a Solomon link JWT", async () => {
  const sidebar = await exchangeSidebarToken("sidebar-token-0123456789abcdef-0123456789", {
    SESSION_SECRET: RAW_SECRET,
    MISSIVE_SIDEBAR_TOKEN: "sidebar-token-0123456789abcdef-0123456789",
  });
  assert.equal(sidebar.ok, true);
  if (!sidebar.ok) return;
  assert.equal(await verifySolomonLinkJwt(sidebar.jwt, ENV), false);
});

test("JWT with a stale link version is rejected after rotation", async () => {
  const key = solomonLinkSigningKey(ENV)!;
  const stale = await new SignJWT({ scope: "solomon_confirms", v: SOLOMON_EXPERIMENT.linkVersion - 1 })
    .setProtectedHeader({ alg: "HS256" })
    .setAudience("solomon-confirms")
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(key);
  assert.equal(await verifySolomonLinkJwt(stale, ENV), false);
});

test("notes writes require the previously loaded notes value", () => {
  assert.equal(notesWriteAllowed("hello", "hello"), true);
  assert.equal(notesWriteAllowed(null, ""), true);
  assert.equal(notesWriteAllowed("newer", "older"), false);
  assert.equal(notesWriteAllowed("hello", undefined), false);
});
