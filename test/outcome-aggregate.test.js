import test from "node:test";
import assert from "node:assert/strict";
import { PortalError } from "../lib/portal.js";
import {
  readOutcomeAggregate
} from "../lib/outcome-aggregate.js";

function fixture() {
  const calls = [];

  const portal = {
    async post(path, body) {
      calls.push({ path, body });

      const count = body.filter.id.$in.length;

      return {
        payload: {
          count,
          groups: [{
            stageSemanticId: body.filter.stageSemanticId,
            currency: "BYN",
            count,
            aggregates: { amount: { sum: count * 100 } }
          }],
          meta: {
            truncated: false,
            totalRecords: count,
            recordsProcessed: count
          }
        }
      };
    }
  };

  return { calls, portal };
}

test("CR-02: aggregate confirmed IDs and preserve scope", async () => {
  const { calls, portal } = fixture();

  const result = await readOutcomeAggregate(
    portal,
    { filter: { categoryId: 7, assignedById: 2 } },
    [2, 3, 3],
    "S"
  );

  assert.equal(result.complete, true);
  assert.equal(result.count, 2);
  assert.equal(result.groups[0].sum, 200);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/deals/aggregate");

  assert.deepEqual(calls[0].body.filter, {
    categoryId: 7,
    assignedById: 2,
    id: { $in: [2, 3] },
    stageSemanticId: "S"
  });
});

test("CR-02: aggregate batches without double counting", async () => {
  const { calls, portal } = fixture();
  const ids = Array.from({ length: 205 }, (_, i) => i + 1);

  const result = await readOutcomeAggregate(
    portal, { filter: {} }, ids, "S"
  );

  assert.equal(result.complete, true);
  assert.equal(result.count, 205);
  assert.equal(result.groups[0].sum, 20500);

  assert.deepEqual(
    calls.map(c => c.body.filter.id.$in.length),
    [100, 100, 5]
  );
});

test("CR-02: empty IDs never expand the query", async () => {
  const { calls, portal } = fixture();

  const result = await readOutcomeAggregate(
    portal, { filter: {} }, [], "S"
  );

  assert.equal(result.complete, true);
  assert.equal(result.count, 0);
  assert.equal(calls.length, 0);
});

test("CR-02: invalid IDs never reach CRM", async () => {
  const { calls, portal } = fixture();

  const result = await readOutcomeAggregate(
    portal, { filter: {} }, [1, -2], "S"
  );

  assert.equal(result.complete, false);
  assert.equal(result.count, null);
  assert.equal(calls.length, 0);
});

test("CR-02: missing deal makes outcome incomplete", async () => {
  const portal = {
    async post() {
      return {
        payload: {
          count: 0,
          groups: [],
          meta: {
            truncated: false,
            totalRecords: 0,
            recordsProcessed: 0
          }
        }
      };
    }
  };

  const result = await readOutcomeAggregate(
    portal, { filter: {} }, [1], "S"
  );

  assert.equal(result.complete, false);
  assert.equal(result.count, null);
  assert.equal(result.reason, "outcome_count_mismatch");
});

test("CR-02: authorization errors propagate", async () => {
  const portal = {
    async post() {
      throw new PortalError("access_denied", "test", 403);
    }
  };

  await assert.rejects(
    readOutcomeAggregate(
      portal, { filter: {} }, [1], "S"
    ),
    { status: 403 }
  );
});


test("CR-02: aggregate splits batch when portal caps id filter", async () => {
  const calls = [];
  const portal = {
    async post(path, body) {
      const ids = body.filter.id.$in;
      calls.push(ids.length);
      if (ids.length > 4) {
        return {
          payload: {
            count: 0, groups: [],
            meta: { truncated: false, totalRecords: 0, recordsProcessed: 0 }
          }
        };
      }
      const count = ids.length;
      return {
        payload: {
          count,
          groups: [{ stageSemanticId: body.filter.stageSemanticId, currency: "BYN", count, aggregates: { amount: { sum: count * 100 } } }],
          meta: { truncated: false, totalRecords: count, recordsProcessed: count }
        }
      };
    }
  };
  const ids = Array.from({ length: 6 }, (_, i) => i + 1);
  const result = await readOutcomeAggregate(portal, { filter: {} }, ids, "S");
  assert.equal(result.complete, true);
  assert.equal(result.count, 6);
  assert.equal(result.groups[0].sum, 600);
  assert.ok(calls.length > 1);
});
