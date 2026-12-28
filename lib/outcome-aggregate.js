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

  for (let offset = 0; offset < uniqueIds.length; offset += 100) {
    const batch = uniqueIds.slice(offset, offset + 100);

    const result = await readDealAggregate(
      portal,
      selection,
      {
        id: { $in: batch },
        stageSemanticId: semantic,
      },
      ["stageSemanticId", "currency"]
    );

    if (!result.complete) {
      return unavailable(result.reason);
    }

    if (
      result.count !== batch.length ||
      result.groups.some(g => g.stageSemanticId !== semantic)
    ) {
      return unavailable("outcome_count_mismatch");
    }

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
  }

  return {
    complete: true,
    reason: null,
    groups: [...groups.values()],
    count,
  };
}
