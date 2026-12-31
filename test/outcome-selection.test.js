import test from "node:test";
import assert from "node:assert/strict";
import { resolveOutcomeIds } from "../lib/outcome-selection.js";
import { PortalError } from "../lib/portal.js";

const range = {
  from: new Date("2026-12-01T00:00:00Z"),
  to: new Date("2026-12-31T23:59:59Z"),
  prevFrom: new Date("2026-11-01T00:00:00Z"),
  prevTo: new Date("2026-11-30T23:59:59Z")
};

const selection = { filter: { categoryId: 7, assignedById: 2 } };

const deal = (id, closedAt, semantic = "S", more = {}) => ({
  id, closedAt, categoryId: 7, assignedById: 2,
  stageSemanticId: semantic,
  updatedAt: closedAt,
  ...more
});

const event = (ownerId, createdAt, semantic = "S") => ({
  ownerId, createdAt,
  categoryId: 7, stageSemanticId: semantic
});

function fixture(deals, history) {
  const calls = [];

  const matches = (row, filter) =>
    Object.entries(filter).every(([key, condition]) => {
      const actual = row[key];

      if (condition?.$in) return condition.$in.includes(actual);

      if (condition?.$gte) {
        return actual &&
          actual >= condition.$gte &&
          actual <= condition.$lte;
      }

      return actual === condition;
    });

  const portal = {
    async pagedResult(path, options) {
      calls.push({ path, options });
      let rows;

      if (path === "/stage-history") {
        const { entityType, createdAfter, createdBefore, ...filter } = options.params;

        rows = history.filter(h =>
          matches(h, filter) &&
          (!createdAfter || h.createdAt >= createdAfter) &&
          (!createdBefore || h.createdAt <= createdBefore)
        );
      } else {
        rows = deals.filter(d => matches(d, options.body.filter));
      }

      return { rows, quality: { complete: true } };
    }
  };

  return { calls, portal };
}

test("CR-03: original sales date and fallback", async () => {
  const { portal } = fixture([
    deal(1, "2026-12-01T12:00:00.000Z"),
    deal(2, "2026-12-02T12:00:00.000Z"),
    deal(3, "2026-12-03T12:00:00.000Z")
  ], [
    event(1, "2026-11-30T12:00:00.000Z"),
    event(2, "2026-12-02T12:00:00.000Z")
  ]);

  const result = await resolveOutcomeIds(portal, selection, range);

  assert.equal(result.complete, true);
  assert.deepEqual(result.current.S.sort(), [2, 3]);
  assert.deepEqual(result.previous.S, [1]);
});

test("CR-03: repeated success after period is excluded", async () => {
  const { portal } = fixture([
    deal(1, "2026-12-03T12:00:00.000Z")
  ], [
    event(1, "2026-12-03T12:00:00.000Z"),
    event(1, "2027-01-03T12:00:00.000Z")
  ]);

  const result = await resolveOutcomeIds(portal, selection, range);

  assert.equal(result.complete, true);
  assert.deepEqual(result.current.S, []);
});

test("CR-03: older history prevents incorrect closedAt fallback", async () => {
  const { portal } = fixture([
    deal(1, "2026-12-03T12:00:00.000Z")
  ], [
    event(1, "2026-10-03T12:00:00.000Z")
  ]);

  const result = await resolveOutcomeIds(portal, selection, range);

  assert.equal(result.complete, true);
  assert.deepEqual(result.current.S, []);
});

test("CR-03: current scope and current semantics", async () => {
  const { portal } = fixture([
    deal(1, "2026-12-03T12:00:00.000Z"),
    deal(2, "2026-12-03T12:00:00.000Z", "S", { assignedById: 9 }),
    deal(3, "2026-12-03T12:00:00.000Z", "P")
  ], [
    event(1, "2026-12-03T12:00:00.000Z"),
    event(2, "2026-12-03T12:00:00.000Z"),
    event(3, "2026-12-03T12:00:00.000Z")
  ]);

  const result = await resolveOutcomeIds(portal, selection, range);

  assert.equal(result.complete, true);
  assert.deepEqual(result.current.S, [1]);
});

test("CR-03: failure can fall back to updatedAt", async () => {
  const { portal } = fixture([
    deal(1, null, "F", {
      updatedAt: "2026-12-04T12:00:00.000Z"
    })
  ], []);

  const result = await resolveOutcomeIds(portal, selection, range);

  assert.equal(result.complete, true);
  assert.deepEqual(result.current.F, [1]);
});

test("CR-03: incomplete history never becomes exact result", async () => {
  const portal = {
    async pagedResult() {
      return { rows: [], quality: { complete: false } };
    }
  };

  const result = await resolveOutcomeIds(portal, selection, range);

  assert.equal(result.complete, false);
  assert.equal(result.reason, "outcome_source_incomplete");
});

test("CR-03: access denial must propagate", async () => {
  const portal = {
    async pagedResult() {
      throw new PortalError("access_denied", "test", 403);
    }
  };

  await assert.rejects(
    resolveOutcomeIds(portal, selection, range),
    { status: 403 }
  );
});


test("CR-03: diagnostic detail identifies incomplete source", async () => {
  const portal = {
    async pagedResult() {
      return { rows: [], quality: { complete: false, reason: "row_limit" } };
    }
  };
  const result = await resolveOutcomeIds(portal, selection, range);
  assert.equal(result.complete, false);
  assert.equal(result.reason, "outcome_source_incomplete");
  assert.deepEqual(result.detail, { step: "history_window", source: "/stage-history", cause: "row_limit" });
});

test("CR-03: diagnostic detail identifies search mismatch field", async () => {
  const outside = {
    id: 9, closedAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z",
    categoryId: 7, assignedById: 2, stageSemanticId: "S"
  };
  const portal = {
    async pagedResult(path) {
      if (path === "/stage-history") return { rows: [], quality: { complete: true } };
      return { rows: [outside], quality: { complete: true } };
    }
  };
  const result = await resolveOutcomeIds(portal, selection, range);
  assert.equal(result.complete, false);
  assert.equal(result.reason, "outcome_search_mismatch");
  assert.deepEqual(result.detail, { check: "closedAt", outside: "before", kind: "closed_window" });
});


test("CR-03: date boundary rounding is tolerated and filtered locally", async () => {
  const rows = [
    { id: 5, categoryId: 7, assignedById: 2, stageSemanticId: "S", closedAt: "2026-12-10T00:00:00.000Z", updatedAt: "2026-12-10T00:00:00.000Z" },
    { id: 6, categoryId: 7, assignedById: 2, stageSemanticId: "S", closedAt: "2027-01-02T00:00:00.000Z", updatedAt: "2027-01-02T00:00:00.000Z" }
  ];
  const portal = {
    async pagedResult(path, options) {
      if (path === "/stage-history") return { rows: [], quality: { complete: true } };
      const cond = options.body.filter.stageSemanticId;
      const semOk = (r) => cond === undefined || (typeof cond === "object" ? cond.$in.includes(r.stageSemanticId) : r.stageSemanticId === cond);
      return { rows: rows.filter(semOk), quality: { complete: true } };
    }
  };
  const result = await resolveOutcomeIds(portal, selection, range);
  assert.equal(result.complete, true);
  assert.deepEqual(result.current.S, [5]);
});

test("CR-03: wide date window is read in shards when portal returns row_limit", async () => {
  const all = [
    { id: 5, categoryId: 7, assignedById: 2, stageSemanticId: "S", closedAt: "2026-12-10T00:00:00.000Z", updatedAt: "2026-12-10T00:00:00.000Z" },
    { id: 7, categoryId: 7, assignedById: 2, stageSemanticId: "S", closedAt: "2026-12-20T00:00:00.000Z", updatedAt: "2026-12-20T00:00:00.000Z" }
  ];
  const calls = [];
  const portal = {
    async pagedResult(path, options) {
      if (path === "/stage-history") return { rows: [], quality: { complete: true } };
      const cond = options.body.filter.stageSemanticId;
      const semOk = (r) => cond === undefined || (typeof cond === "object" ? cond.$in.includes(r.stageSemanticId) : r.stageSemanticId === cond);
      const closed = options.body.filter.closedAt;
      if (closed) {
        calls.push(closed);
        const spanDays = (Date.parse(closed.$lte) - Date.parse(closed.$gte)) / 86400000;
        if (spanDays > 25) return { rows: [], quality: { complete: false, reason: "row_limit" } };
        const inRange = (r) => r.closedAt >= closed.$gte && r.closedAt <= closed.$lte;
        return { rows: all.filter(r => semOk(r) && inRange(r)), quality: { complete: true } };
      }
      return { rows: [], quality: { complete: true } };
    }
  };
  const result = await resolveOutcomeIds(portal, selection, range);
  assert.equal(result.complete, true);
  assert.deepEqual(result.current.S.sort((a, b) => a - b), [5, 7]);
  assert.ok(calls.length >= 3);
});


test("CR-03: candidate search splits batches when portal caps id filter", async () => {
  const rows = Array.from({ length: 6 }, (_, i) => deal(100 + i, "2026-12-10T00:00:00.000Z"));
  const events = rows.map((d) => event(d.id, "2026-12-10T00:00:00.000Z"));
  const portal = {
    async pagedResult(path, options) {
      if (path === "/stage-history") {
        const ownerId = options.params?.ownerId;
        const semantic = options.params?.stageSemanticId;
        const rowsFor = events.filter((e) =>
          (ownerId === undefined || e.ownerId === ownerId) &&
          (semantic === undefined || e.stageSemanticId === semantic));
        return { rows: rowsFor, quality: { complete: true } };
      }
      const filter = options.body.filter;
      const ids = filter.id?.$in;
      if (ids && ids.length > 4) return { rows: [], quality: { complete: false, reason: "row_limit" } };
      const sem = filter.stageSemanticId;
      const semOk = (r) => sem === undefined || (typeof sem === "object" ? sem.$in.includes(r.stageSemanticId) : r.stageSemanticId === sem);
      return {
        rows: rows.filter((r) => (!ids || ids.includes(r.id)) && semOk(r)),
        quality: { complete: true }
      };
    }
  };
  const result = await resolveOutcomeIds(portal, selection, range);
  assert.equal(result.complete, true);
  assert.deepEqual(result.current.S.sort((a, b) => a - b), [100, 101, 102, 103, 104, 105]);
});


test("CR-03: candidate search asks headroom so a full page is not mistaken for row_limit", async () => {
  const rows = Array.from({ length: 4 }, (_, i) => deal(200 + i, "2026-12-10T00:00:00.000Z"));
  const events = rows.map((d) => event(d.id, "2026-12-10T00:00:00.000Z"));
  let candidateCalls = 0;
  const portal = {
    async pagedResult(path, options) {
      if (path === "/stage-history") {
        const semantic = options.params?.stageSemanticId;
        return {
          rows: events.filter((e) => semantic === undefined || e.stageSemanticId === semantic),
          quality: { complete: true }
        };
      }
      const filter = options.body.filter;
      const ids = filter.id?.$in;
      if (ids) {
        candidateCalls++;
        // Portal marks a full page with hasMore and omits total, so a cap equal to
        // the matching count is indistinguishable from truncation.
        if (options.maxRows <= ids.length) {
          return { rows: [], quality: { complete: false, reason: "row_limit" } };
        }
        return {
          rows: rows.filter((r) => ids.includes(r.id)),
          quality: { complete: true }
        };
      }
      const sem = filter.stageSemanticId;
      const semOk = (r) => sem === undefined ||
        (typeof sem === "object" ? sem.$in.includes(r.stageSemanticId) : r.stageSemanticId === sem);
      return { rows: rows.filter(semOk), quality: { complete: true } };
    }
  };
  const result = await resolveOutcomeIds(portal, selection, range);
  assert.equal(result.complete, true);
  assert.deepEqual(result.current.S.sort((a, b) => a - b), [200, 201, 202, 203]);
  assert.equal(candidateCalls, 1);
});
