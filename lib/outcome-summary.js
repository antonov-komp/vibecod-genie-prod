import {
  aggregateTotals,
  buildAggregateFilter,
  readDealAggregate
} from "./deal-aggregate.js";

import { resolveOutcomeIds } from "./outcome-selection.js";
import { readOutcomeAggregate } from "./outcome-aggregate.js";

const unavailable = reason => ({
  complete: false,
  reason,
  groups: [],
  count: null
});

function combine(success, failure) {
  if (!success.complete || !failure.complete) {
    return unavailable(success.reason ?? failure.reason);
  }

  return {
    complete: true,
    reason: null,
    count: success.count + failure.count,
    groups: [...success.groups, ...failure.groups]
  };
}

export async function loadDealAggregates(portal, snap, filters) {
  const selection = buildAggregateFilter(snap, filters);
  const resolved = await resolveOutcomeIds(
    portal, selection, filters.range
  );

  async function period(ids) {
    if (!resolved.complete) {
      return unavailable(resolved.reason);
    }

    const success = await readOutcomeAggregate(
      portal, selection, ids.S, "S"
    );

    const failure = await readOutcomeAggregate(
      portal, selection, ids.F, "F"
    );

    return combine(success, failure);
  }

  const current = await period(resolved.current);
  const previous = await period(resolved.previous);

  const active = await readDealAggregate(
    portal, selection,
    { stageSemanticId: "P" },
    ["categoryId", "stageId", "currency"]
  );

  const semantic = (result, code) =>
    aggregateTotals(result, g => g.stageSemanticId === code);

  return {
    current, previous, active,
    won: semantic(current, "S"),
    fail: semantic(current, "F"),
    prevWon: semantic(previous, "S"),
    prevFail: semantic(previous, "F"),
    open: aggregateTotals(active),
    quality: {
      source: "deals/aggregate",
      method: "latest_stage_transition_with_verified_fallback",
      complete: [current, previous, active].every(r => r.complete),
      selection: {
        complete: resolved.complete,
        reason: resolved.reason,
        detail: resolved.detail ?? null
      },
      current: { complete: current.complete, reason: current.reason },
      previous: { complete: previous.complete, reason: previous.reason },
      active: { complete: active.complete, reason: active.reason }
    }
  };
}
