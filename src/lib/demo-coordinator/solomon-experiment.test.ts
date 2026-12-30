import assert from "node:assert/strict";
import test from "node:test";
import {
  bookedByFromDescription,
  bookedByFromQna,
  isSolomonOwnedDemo,
  missiveViewerIsSolomon,
  partitionSolomonItems,
  solomonExperimentEnabled,
  SOLOMON_EXPERIMENT,
} from "./solomon-experiment";

const ON = { SOLOMON_CONFIRMS_EXPERIMENT: "true" };
const OFF = { SOLOMON_CONFIRMS_EXPERIMENT: "false" };

test("in-repo flag is on so the experiment works on merge", () => {
  assert.equal(SOLOMON_EXPERIMENT.enabled, true);
  assert.equal(solomonExperimentEnabled({}), true);
});

test("env override can turn the experiment off or on", () => {
  assert.equal(solomonExperimentEnabled(OFF), false);
  assert.equal(solomonExperimentEnabled({ SOLOMON_CONFIRMS_EXPERIMENT: "0" }), false);
  assert.equal(solomonExperimentEnabled(ON), true);
});

test("canonical setter id and name are Solomon's demos", () => {
  assert.equal(isSolomonOwnedDemo({ setterId: "setter-solomon" }, ON), true);
  assert.equal(isSolomonOwnedDemo({ setterName: "Solomon Gerges" }, ON), true);
});

test("known aliases and the Solonon typo row count as Solomon", () => {
  assert.equal(isSolomonOwnedDemo({ bookedBy: "SG" }, ON), true);
  assert.equal(isSolomonOwnedDemo({ bookedBy: "Solomon Gergs" }, ON), true);
  assert.equal(isSolomonOwnedDemo({ bookedBy: "Solomon Gerget" }, ON), true);
  assert.equal(isSolomonOwnedDemo({ setterId: "cmtyj54110001l704l49bqppf" }, ON), true);
  assert.equal(isSolomonOwnedDemo({ setterName: "Solonon" }, ON), true);
});

test("no setter or another setter stays with Mia", () => {
  assert.equal(isSolomonOwnedDemo({}, ON), false);
  assert.equal(isSolomonOwnedDemo({ setterId: null, setterName: null, bookedBy: null }, ON), false);
  assert.equal(isSolomonOwnedDemo({ setterId: "setter-cal-mcauliffe", setterName: "Cal McAuliffe" }, ON), false);
  assert.equal(isSolomonOwnedDemo({ bookedBy: "Cal" }, ON), false);
});

test("experiment off never marks a demo as Solomon-owned", () => {
  assert.equal(isSolomonOwnedDemo({ setterId: "setter-solomon" }, OFF), false);
  const split = partitionSolomonItems(
    [{ solomonOwned: true }, { solomonOwned: false }],
    OFF
  );
  assert.equal(split.mia.length, 2);
  assert.equal(split.solomon.length, 0);
});

test("partition splits owned rows when the experiment is on", () => {
  const split = partitionSolomonItems(
    [
      { id: "a", solomonOwned: true },
      { id: "b", solomonOwned: false },
      { id: "c" },
    ],
    ON
  );
  assert.deepEqual(
    split.solomon.map((r) => r.id),
    ["a"]
  );
  assert.deepEqual(
    split.mia.map((r) => r.id),
    ["b", "c"]
  );
});

test("booked-by parsers read Calendly Q&A and GCal descriptions", () => {
  assert.equal(
    bookedByFromQna([
      { question: "Phone Number", answer: "555" },
      { question: "Booked by", answer: " SG " },
    ]),
    "SG"
  );
  assert.equal(bookedByFromQna([{ question: "Listing address", answer: "1 Main" }]), null);
  assert.equal(bookedByFromDescription("Event Name\nGrassfed Demo\nBooked by: Solomon Gerges\n"), "Solomon Gerges");
  assert.equal(bookedByFromDescription("no setter here"), null);
});

test("Missive viewer matching uses name hints and optional emails", () => {
  assert.equal(missiveViewerIsSolomon({ first_name: "Solomon", last_name: "Gerges" }), true);
  assert.equal(missiveViewerIsSolomon({ display_name: "Mia" }), false);
  assert.equal(missiveViewerIsSolomon(null), false);
});
