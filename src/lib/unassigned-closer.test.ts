import assert from "node:assert/strict";
import test from "node:test";
import {
  SHARED_CALENDAR_LABEL,
  UNASSIGNED_CLOSER_ID,
  UNASSIGNED_CLOSER_LABEL,
  buildCloserBoard,
  closerDisplayLabel,
  isUnassignedCloserId,
} from "./unassigned-closer";

const COLIN = { id: "closer-colin", name: "Colin" };
const MATTHEW = { id: "closer-matthew", name: "Matthew" };

test("a null closer is labeled Unassigned / Shared calendar and is not a person's id", () => {
  assert.equal(closerDisplayLabel(null), `${UNASSIGNED_CLOSER_LABEL} · ${SHARED_CALENDAR_LABEL}`);
  assert.equal(closerDisplayLabel("  "), `${UNASSIGNED_CLOSER_LABEL} · ${SHARED_CALENDAR_LABEL}`);
  assert.equal(closerDisplayLabel("Colin"), "Colin");
  assert.equal(isUnassignedCloserId(null), true);
  assert.equal(isUnassignedCloserId(UNASSIGNED_CLOSER_ID), true);
  assert.equal(isUnassignedCloserId("closer-colin"), false);
});

test("shared-calendar demos show as Unassigned and are not credited to Colin or Matthew", () => {
  const board = buildCloserBoard({
    closers: [COLIN, MATTHEW],
    demos: [
      { closerId: "closer-colin", status: "pending" },
      { closerId: "closer-colin", status: "showed" },
      { closerId: "closer-matthew", status: "no_show" },
      { closerId: null, status: "pending" },
      { closerId: null, status: "pending" },
      { closerId: null, status: "showed" },
      { closerId: null, status: "rescheduled" },
    ],
    closesByCloser: { "closer-colin": 1 },
    cashByCloser: { "closer-colin": 50000 },
  });

  const unassigned = board.find((row) => row.id === UNASSIGNED_CLOSER_ID);
  const colin = board.find((row) => row.id === "closer-colin");
  const matthew = board.find((row) => row.id === "closer-matthew");

  assert.ok(unassigned);
  assert.equal(board[0].id, UNASSIGNED_CLOSER_ID);
  assert.equal(unassigned.name, "Unassigned");
  assert.equal(unassigned.sharedCalendar, true);
  assert.equal(unassigned.pending, 2);
  assert.equal(unassigned.shows, 1);
  assert.equal(unassigned.demos, 3);
  assert.equal(unassigned.closes, 0);
  assert.equal(unassigned.cashCents, 0);

  assert.equal(colin?.pending, 1);
  assert.equal(colin?.shows, 1);
  assert.equal(colin?.demos, 2);
  assert.equal(colin?.closes, 1);
  assert.equal(colin?.cashCents, 50000);
  assert.equal(colin?.sharedCalendar, false);

  assert.equal(matthew?.noShows, 1);
  assert.equal(matthew?.demos, 1);
  assert.equal(matthew?.shows, 0);
});

test("no Unassigned row when every demo already has a closer", () => {
  const board = buildCloserBoard({
    closers: [COLIN, MATTHEW],
    demos: [{ closerId: "closer-matthew", status: "pending" }],
    closesByCloser: {},
    cashByCloser: {},
  });
  assert.deepEqual(board.map((row) => row.id), ["closer-matthew"]);
});

test("a closer with no demos stays off the board, and reschedules do not create an Unassigned row", () => {
  const board = buildCloserBoard({
    closers: [COLIN, MATTHEW],
    demos: [{ closerId: null, status: "rescheduled" }],
    closesByCloser: {},
    cashByCloser: {},
  });
  assert.deepEqual(board, []);
});
