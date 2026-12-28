import test from "node:test";
import assert from "node:assert/strict";
import { loadDealAggregates } from "../lib/outcome-summary.js";
import {
  salesInPeriod,
  summarizeSales
} from "../lib/analytics.js";

const range = {
  from: new Date("2026-12-01T00:00:00Z"),
  to: new Date("2026-12-31T23:59:59Z"),
  prevFrom: new Date("2026-11-01T00:00:00Z"),
  prevTo: new Date("2026-11-30T23:59:59Z")
};

const filters = {
  categoryId: 7,
  allowedCategories: new Set([7]),
  managerId: 2,
  range
};

const deal = (id, amount, closedAt) => ({
  id, amount, closedAt,
  updatedAt: closedAt,
  categoryId: 7,
  assignedById: 2,
  stageSemanticId: "S",
  currency: "BYN"
});

const event = (id, ownerId, createdAt) => ({
  id, ownerId, createdAt,
  categoryId: 7,
  stageSemanticId: "S"
});

function matches(row, filter) {
  return Object.entries(filter).every(([key, condition]) => {
    const value = row[key];

    if (condition?.$in) return condition.$in.includes(value);

    if (condition?.$gte) {
      return value &&
        value >= condition.$gte &&
        value <= condition.$lte;
    }

    return value === condition;
  });
}

function fixture(deals, history) {
  const calls = {
    history: 0,
    search: 0,
    aggregate: 0,
    estimatedPages: 0
  };

  const portal = {
    async pagedResult(path, options) {
      let rows;

      if (path === "/stage-history") {
        calls.history++;

        const {
          entityType, createdAfter, createdBefore, ...rest
        } = options.params;

        rows = history.filter(h =>
          matches(h, rest) &&
          (!createdAfter || h.createdAt >= createdAfter) &&
          (!createdBefore || h.createdAt <= createdBefore)
        );
      } else {
        calls.search++;

        assert.ok(!options.body.select.includes("amount"));
        assert.ok(!options.body.select.includes("title"));

        rows = deals.filter(d =>
          matches(d, options.body.filter)
        );
      }

      const max = Math.min(
        options.maxRows,
        options.pageSize * options.maxPages
      );

      calls.estimatedPages += Math.max(
        1,
        Math.ceil(Math.min(rows.length, max) / options.pageSize)
      );

      return {
        rows: rows.slice(0, max),
        quality: {
          complete: rows.length <= max
        }
      };
    },

    async post(path, body) {
      assert.equal(path, "/deals/aggregate");
      calls.aggregate++;

      const rows = deals.filter(d =>
        matches(d, body.filter)
      );

      const groups = new Map();

      for (const row of rows) {
        const fields = Object.fromEntries(
          body.groupBy.map(key => [key, row[key]])
        );

        const key = JSON.stringify(fields);

        if (!groups.has(key)) {
          groups.set(key, {
            ...fields,
            count: 0,
            aggregates: { amount: { sum: 0 } }
          });
        }

        const group = groups.get(key);
        group.count++;
        group.aggregates.amount.sum += row.amount;
      }

      return {
        payload: {
          count: rows.length,
          groups: [...groups.values()],
          meta: {
            truncated: false,
            totalRecords: rows.length,
            recordsProcessed: rows.length
          }
        }
      };
    }
  };

  return { portal, calls };
}

test("CR-05: original discrepancy is resolved", async () => {
  const deals = [
    deal(1, 100000, "2026-12-01T12:00:00.000Z"),
    deal(2, 50000, "2026-12-02T12:00:00.000Z"),
    deal(3, 20000, "2026-12-03T12:00:00.000Z")
  ];

  const history = [
    event(1, 1, "2026-11-30T12:00:00.000Z"),
    event(2, 2, "2026-12-02T12:00:00.000Z")
  ];

  const entries = new Map(
    history.map(h => [h.ownerId, h.createdAt])
  );

  const original = summarizeSales(
    salesInPeriod(deals, range, entries)
  );

  const { portal, calls } = fixture(deals, history);

  const actual = await loadDealAggregates(
    portal, {}, filters
  );

  assert.equal(actual.quality.complete, true);
  assert.equal(actual.won.count, original.count);
  assert.equal(actual.won.sum, original.revenue);

  assert.equal(actual.won.count, 2);
  assert.equal(actual.won.sum, 70000);
  assert.equal(actual.prevWon.sum, 100000);

  console.log("CR05_PARITY", JSON.stringify({
    original: original.revenue,
    aggregate: actual.won.sum,
    count: actual.won.count,
    calls
  }));
});

test("CR-05: 500 deals with confirmed history", async () => {
  const deals = Array.from(
    {length: 500},
    (_, i) => deal(
      i + 1, 100,
      "2026-12-05T12:00:00.000Z"
    )
  );

  const history = deals.map(d =>
    event(
      d.id, d.id,
      "2026-12-05T12:00:00.000Z"
    )
  );

  const { portal, calls } = fixture(deals, history);

  const actual = await loadDealAggregates(
    portal, {}, filters
  );

  assert.equal(actual.quality.complete, true);
  assert.equal(actual.won.count, 500);
  assert.equal(actual.won.sum, 50000);

  console.log("CR05_LOAD_500", JSON.stringify(calls));
});

test("CR-06: 100 fallback deals use grouped history", async () => {
  const deals = Array.from(
    {length: 100},
    (_, i) => deal(
      i + 1, 100,
      "2026-12-05T12:00:00.000Z"
    )
  );

  const { portal, calls } = fixture(deals, []);

  const actual = await loadDealAggregates(
    portal, {}, filters
  );

  assert.equal(actual.quality.complete, true);
  assert.equal(actual.won.count, 100);
  assert.equal(actual.won.sum, 10000);

  assert.equal(calls.history, 3);

  console.log("CR06_FALLBACK_100", JSON.stringify({
    calls,
    revenue: actual.won.sum
  }));
});

test("CR-06: earlier history prevents incorrect fallback", async () => {
  const deals = Array.from(
    {length: 100},
    (_, i) => deal(
      i + 1, 100,
      "2026-12-05T12:00:00.000Z"
    )
  );

  const history = [
    event(1, 1, "2026-10-10T12:00:00.000Z")
  ];

  const { portal, calls } = fixture(deals, history);

  const actual = await loadDealAggregates(
    portal, {}, filters
  );

  assert.equal(actual.quality.complete, true);
  assert.equal(actual.won.count, 99);
  assert.equal(actual.won.sum, 9900);
  assert.equal(calls.history, 3);
});

test("CR-06: incomplete earlier history remains unavailable", async () => {
  const deals = Array.from(
    {length: 100},
    (_, i) => deal(
      i + 1, 100,
      "2026-12-05T12:00:00.000Z"
    )
  );

  const { portal } = fixture(deals, []);
  const original = portal.pagedResult;

  portal.pagedResult = async (path, options) => {
    if (path === "/stage-history" &&
        options.params.createdBefore) {
      return {
        rows: [],
        quality: {complete:false}
      };
    }

    return original(path, options);
  };

  const actual = await loadDealAggregates(
    portal, {}, filters
  );

  assert.equal(actual.quality.complete, false);
  assert.equal(actual.won.count, null);
  assert.equal(actual.won.sum, null);
});
