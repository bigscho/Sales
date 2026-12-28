import assert from "node:assert/strict";
import test from "node:test";
import {
  isKnownSetterAlias,
  pickSetterForBookedBy,
  resolveSetterAlias,
  setterNameForAutoCreate,
  type SetterCandidate,
} from "./setter-aliases";

function setter(partial: Partial<SetterCandidate> & Pick<SetterCandidate, "id" | "name">): SetterCandidate {
  return {
    isActive: true,
    excludeFromLeaderboard: false,
    role: "setter",
    ...partial,
  };
}

const CAL = setter({ id: "setter-cal-mcauliffe", name: "Cal McAuliffe" });
const CALENDLY = setter({
  id: "cmso6vfp10009ib04sc774wwz",
  name: "Calendly",
  excludeFromLeaderboard: true,
});
const CHRIS = setter({ id: "setter-chris-card", name: "Chris Card" });
const CHRISTIAN = setter({ id: "setter-christian", name: "Christian" });
const CHRISZEL = setter({ id: "setter-chriszel", name: "Chriszel", isActive: false, excludeFromLeaderboard: true });
const CHRIS_CARR = setter({
  id: "junk-chris-carr",
  name: "Chris Carr",
  excludeFromLeaderboard: true,
});
const RYAN = setter({ id: "setter-ryan-holt", name: "Ryan Holt" });
const RYAN_OLD = setter({
  id: "junk-ryan",
  name: "Ryan Old",
  isActive: false,
  excludeFromLeaderboard: true,
});
const JETT = setter({ id: "setter-jett", name: "Jett" });
const JETT_ELLIS_HIDDEN = setter({
  id: "cmxxvsdpw0001l007xbqmenuz",
  name: "Jett Ellis",
  excludeFromLeaderboard: true,
});

test("aliases resolve Cal and Chris Card, any case, whole string only", () => {
  for (const typed of ["Cal", "CAL", "cal", "Cal M", "cal   m", "Cal McAuliffe"]) {
    assert.equal(resolveSetterAlias(typed), "Cal McAuliffe");
    assert.equal(isKnownSetterAlias(typed), true);
  }
  for (const typed of ["Chris", "CHRIS", "Chris C", "Chris Card", "Chris Carr", "CC", "cc"]) {
    assert.equal(resolveSetterAlias(typed), "Chris Card");
  }
  assert.equal(resolveSetterAlias("SG"), "Solomon Gerges");
  assert.equal(resolveSetterAlias("sgt pepper"), "sgt pepper");
  assert.equal(resolveSetterAlias(null), null);
  assert.equal(isKnownSetterAlias("Jane Doe"), false);
  for (const typed of ["Jett Ellis", "JETT ELLIS", "jett ellis", "  Jett   Ellis  "]) {
    assert.equal(resolveSetterAlias(typed), "Jett");
    assert.equal(isKnownSetterAlias(typed), true);
  }
  assert.equal(resolveSetterAlias("Jett"), "Jett");
  assert.equal(isKnownSetterAlias("Jett"), false);
});

test("Cal beats the junk Calendly row no matter which row is listed first", () => {
  for (const typed of ["Cal", "cal", "Cal M", "Cal McAuliffe"]) {
    assert.equal(pickSetterForBookedBy(typed, [CALENDLY, CAL])?.id, CAL.id);
    assert.equal(pickSetterForBookedBy(typed, [CAL, CALENDLY])?.id, CAL.id);
  }
});

test("a known alias does not fall through to a different substring", () => {
  assert.equal(pickSetterForBookedBy("Cal", [CALENDLY])?.id, undefined);
  assert.equal(pickSetterForBookedBy("Chris", [CHRISTIAN, CHRISZEL, CHRIS_CARR])?.id, undefined);
  assert.equal(pickSetterForBookedBy("CC", [CHRISTIAN, CHRIS_CARR])?.id, undefined);
  assert.equal(pickSetterForBookedBy("Chris", [CHRIS, CHRISTIAN, CHRISZEL, CHRIS_CARR, CALENDLY])?.id, CHRIS.id);
  assert.equal(pickSetterForBookedBy("Christian", [CHRIS, CHRISTIAN])?.id, CHRISTIAN.id);
  assert.equal(pickSetterForBookedBy("Chriszel", [CHRIS, CHRISTIAN, CHRISZEL])?.id, CHRISZEL.id);
});

test("exact alias match wins even when that setter is inactive", () => {
  const inactiveCal = setter({ ...CAL, isActive: false, excludeFromLeaderboard: true });
  const visibleCalendly = setter({ ...CALENDLY, isActive: true, excludeFromLeaderboard: false });
  assert.equal(pickSetterForBookedBy("Cal", [visibleCalendly, inactiveCal])?.id, inactiveCal.id);
});

test("without an alias, active leaderboard setters beat junk substring rows", () => {
  assert.equal(pickSetterForBookedBy("Ryan", [RYAN_OLD, RYAN])?.id, RYAN.id);
  assert.equal(pickSetterForBookedBy("Ryan", [RYAN, RYAN_OLD])?.id, RYAN.id);
  const onlyJunk = setter({ id: "junk-zed", name: "Zedekiah", excludeFromLeaderboard: true });
  assert.equal(pickSetterForBookedBy("Zed", [onlyJunk])?.id, onlyJunk.id);
});

test("a whole-word name beats a mid-word substring inside the same tier", () => {
  const pat = setter({ id: "setter-pat", name: "Pat Reese" });
  const patina = setter({ id: "setter-patina", name: "Patina Cole" });
  assert.equal(pickSetterForBookedBy("Pat", [patina, pat])?.id, pat.id);
});

test("closer rows are not setter matches", () => {
  const closer = setter({ id: "closer-cal", name: "Cal McAuliffe", role: "closer" });
  assert.equal(pickSetterForBookedBy("Cal McAuliffe", [closer]), null);
  assert.equal(pickSetterForBookedBy("Cal", [closer, CAL])?.id, CAL.id);
});

test("known aliases are never auto-created; other names keep their typed text", () => {
  assert.equal(setterNameForAutoCreate("Cal"), null);
  assert.equal(setterNameForAutoCreate("Chris Carr"), null);
  assert.equal(setterNameForAutoCreate("CC"), null);
  assert.equal(setterNameForAutoCreate("Jett Ellis"), null);
  assert.equal(setterNameForAutoCreate("  Jane Doe  "), "Jane Doe");
  assert.equal(setterNameForAutoCreate("   "), null);
  assert.equal(setterNameForAutoCreate(null), null);
});

test("Jett Ellis resolves to setter-jett even when a hidden duplicate row exists", () => {
  for (const typed of ["Jett Ellis", "JETT ELLIS", "jett ellis", "  Jett   Ellis  "]) {
    assert.equal(pickSetterForBookedBy(typed, [JETT_ELLIS_HIDDEN, JETT])?.id, JETT.id);
    assert.equal(pickSetterForBookedBy(typed, [JETT, JETT_ELLIS_HIDDEN])?.id, JETT.id);
  }
  assert.equal(pickSetterForBookedBy("Jett", [JETT_ELLIS_HIDDEN, JETT])?.id, JETT.id);
  assert.equal(pickSetterForBookedBy("Jett Ellis", [JETT_ELLIS_HIDDEN])?.id, undefined);
});
