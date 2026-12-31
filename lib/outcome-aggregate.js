import { readDealAggregate } from "./deal-aggregate.js";

const unavailable = reason => ({
  complete: false,
  reason,
  groups: [],
  count: null,
});

export async function readOutcomeAggregate(
  portal, selection, ids, semantic
) {
  if (
    !selection ||
    selection.invalid ||
    !["S", "F"].includes(semantic) ||
    !Array.isArray(ids) ||
    !ids.every(id => Number.isSafeInteger(id) && id > 0)
  ) {
    return unavailable("invalid_outcome_selection");
  }

  const uniqueIds = [...new Set(ids)];

  if (selection.empty && uniqueIds.length) {
    return unavailable("invalid_outcome_selection");
  }

  if (!uniqueIds.length) {
    return {
      complete: true,
      reason: null,
      groups: [],
      count: 0,
    };
  }

  if (uniqueIds.length > 5000) {
    return unavailable("outcome_id_limit");
  }

  const groups = new Map();
  let count = 0;

  async function aggregateBatch(batch) {
    const result = await readDealAggregate(
      portal,
      selection,
      {
        id: { $in: batch },
        stageSemanticId: semantic,
      },
      ["stageSemanticId", "currency"]
    );

    const matches = result.complete &&
      result.count === batch.length &&
      result.groups.every(g => g.stageSemanticId === semantic);

    if (matches) {
      for (const group of result.groups) {
        const key = group.currency;
        const previous = groups.get(key);

        if (previous) {
          previous.count += group.count;
          previous.sum += group.sum;
        } else {
          groups.set(key, { ...group });
        }
      }
      count += result.count;
      return { complete: true, reason: null };
    }

    const reason = result.complete ? "outcome_count_mismatch" : result.reason;

    if (batch.length > 1 && (reason === "outcome_count_mismatch" || reason === "aggregate_limit")) {
      const mid = Math.floor(batch.length / 2);
      const left = await aggregateBatch(batch.slice(0, mid));
      if (!left.complete) return left;
      return aggregateBatch(batch.slice(mid));
    }

    return unavailable(reason);
  }

  for (let offset = 0; offset < uniqueIds.length; offset += 100) {
    const outcome = await aggregateBatch(uniqueIds.slice(offset, offset + 100));
    if (!outcome.complete) {
      return unavailable(outcome.reason);
    }
  }

  return {
    complete: true,
    reason: null,
    groups: [...groups.values()],
    count,
  };
}
