import test from "node:test";
import assert from "node:assert/strict";
import {
  appendStatusHistoryEntry,
  parseStatusHistory,
} from "../src/lib/applied-status";
import type { StatusHistoryEntry } from "../src/types";

test("appendStatusHistoryEntry appends a transition derived from current status", () => {
  const history = appendStatusHistoryEntry([], "new", "applied", "2026-12-05T00:00:00Z");
  assert.equal(history.length, 1);
  assert.deepEqual(history[0], {
    from: "new",
    to: "applied",
    at: "2026-12-05T00:00:00Z",
  });
});

test("appendStatusHistoryEntry chains from the latest entry, not the stale status", () => {
  const existing: StatusHistoryEntry[] = [
    { from: "new", to: "applied", at: "2026-12-01T00:00:00Z" },
  ];
  // Even if the caller's notion of current status is stale ("new"), the
  // `from` must be derived from the latest history entry ("applied").
  const history = appendStatusHistoryEntry(
    existing,
    "new",
    "interviewing",
    "2026-12-05T00:00:00Z"
  );
  assert.equal(history.length, 2);
  assert.equal(history[1].from, "applied");
  assert.equal(history[1].to, "interviewing");
});

test("appendStatusHistoryEntry collapses duplicate transitions to the same status", () => {
  const existing: StatusHistoryEntry[] = [
    { from: "new", to: "applied", at: "2026-12-01T00:00:00Z" },
  ];
  const history = appendStatusHistoryEntry(
    existing,
    "applied",
    "applied",
    "2026-12-05T00:00:00Z"
  );
  assert.equal(history.length, 1, "duplicate target status must not add an entry");
  assert.equal(history, existing, "history should be returned unchanged");
});

test("appendStatusHistoryEntry trims note and omits blank notes", () => {
  const withNote = appendStatusHistoryEntry([], null, "applied", "t", "  via portal  ");
  assert.equal(withNote[0].note, "via portal");

  const blank = appendStatusHistoryEntry([], null, "applied", "t", "   ");
  assert.equal("note" in blank[0], false);

  const noNote = appendStatusHistoryEntry([], null, "applied", "t");
  assert.equal("note" in noNote[0], false);
});

test("appendStatusHistoryEntry records from:null when there is no prior state", () => {
  const history = appendStatusHistoryEntry([], null, "applied", "t");
  assert.equal(history[0].from, null);
});

test("parseStatusHistory filters malformed entries", () => {
  assert.deepEqual(parseStatusHistory(null), []);
  assert.deepEqual(parseStatusHistory("nope"), []);
  assert.deepEqual(
    parseStatusHistory([
      { from: null, to: "applied", at: "t" },
      { to: 123 },
      null,
      { from: "a", to: "b" }, // missing `at`
    ]),
    [{ from: null, to: "applied", at: "t" }]
  );
});
