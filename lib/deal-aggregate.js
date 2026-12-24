// Агрегаты выполняются персональным read-only клиентом. Ни один неоднозначный
// фильтр не превращается в запрос по всем сделкам.
import { isPortalAccessDenied } from "./portal.js";

const integer = v => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const finite = v => typeof v === "number" && Number.isFinite(v);
const constraint = values => values.length === 1 ? values[0] : { $in: values };

export function buildAggregateFilter(snap, filters) {
  const filter = {};
  if (filters.allowedCategories !== null && filters.allowedCategories !== undefined) {
    const ids = [...filters.allowedCategories].map(Number);
    if (!ids.every(integer)) return { invalid: true };
    const selected = filters.categoryId == null ? ids : ids.filter(id => id === filters.categoryId);
    if (!selected.length) return { empty: true };
    filter.categoryId = constraint(selected);
  } else if (filters.categoryId != null) {
    if (!integer(filters.categoryId)) return { invalid: true };
    filter.categoryId = filters.categoryId;
  }
  if (filters.managerId != null && (!integer(filters.managerId) || filters.managerId === 0)) return { invalid: true };
  if (filters.departmentId) {
    // Неполный справочник пользователей не даёт достоверного множества отдела.
    if (snap.quality?.sources?.users?.complete !== true || snap.quality?.sources?.departments?.complete !== true) {
      return { invalid: true };
    }
    const department = snap.departments?.find(d => String(d.id) === String(filters.departmentId));
    const ids = [...new Set((department?.userIds ?? []).map(Number))];
    if (!ids.every(id => integer(id) && id > 0)) return { invalid: true };
    const selection = filters.managerId == null ? ids : ids.filter(id => id === filters.managerId);
    if (!selection.length) return { empty: true };
    filter.assignedById = constraint(selection);
  } else if (filters.managerId != null) {
    filter.assignedById = filters.managerId;
  }
  return { filter };
}

function unavailable(reason) {
  return { complete: false, reason, groups: [], count: null };
}

export async function readDealAggregate(portal, selection, filter, groupBy) {
  if (selection.invalid) return unavailable("invalid_filter");
  if (selection.empty) return { complete: true, reason: null, groups: [], count: 0 };
  try {
    const { payload, meta: envelopeMeta } = await portal.post("/deals/aggregate", {
      filter: { ...selection.filter, ...filter },
      aggregate: [{ field: "amount", function: "sum" }, { field: "*", function: "count" }],
      groupBy,
    });
    const meta = payload?.meta;
    if (payload?.truncated === true || envelopeMeta?.truncated === true || meta?.truncated === true ||
        (meta?.recordsShortfall ?? 0) !== 0 || (meta?.stageCountDelta ?? 0) !== 0 ||
        meta?.pageErrorSample) return unavailable("upstream_truncated");
    // Отсутствие подтверждения полноты не равно подтверждению.
    if (meta?.truncated !== false || !integer(payload?.count) || !Array.isArray(payload?.groups) ||
        !integer(meta.totalRecords) || !integer(meta.recordsProcessed) ||
        meta.totalRecords !== payload.count || meta.recordsProcessed !== payload.count) {
      return unavailable("invalid_metadata");
    }
    const seen = new Set();
    const groups = [];
    for (const group of payload.groups) {
      if (!group || !integer(group.count) || !finite(group.aggregates?.amount?.sum) ||
          !groupBy.every(key => group[key] !== undefined && group[key] !== null) ||
          typeof group.currency !== "string" || !/^[A-Z]{3}$/.test(group.currency)) return unavailable("invalid_group");
      if (groupBy.includes("stageSemanticId") && !["S", "F"].includes(group.stageSemanticId)) return unavailable("invalid_group");
      if (groupBy.includes("categoryId")) {
        const id = Number(group.categoryId);
        const category = selection.filter.categoryId;
        if (!integer(id) || (category !== undefined &&
            (typeof category === "object" ? !category.$in.includes(id) : category !== id))) return unavailable("invalid_group");
      }
      const key = JSON.stringify(groupBy.map(field => String(group[field])));
      if (seen.has(key)) return unavailable("duplicate_group");
      seen.add(key);
      groups.push({ ...Object.fromEntries(groupBy.map(field => [field, group[field]])), count: group.count, sum: group.aggregates.amount.sum });
    }
    if (groups.reduce((n, g) => n + g.count, 0) !== payload.count) return unavailable("group_count_mismatch");
    return { complete: true, reason: null, count: payload.count, groups };
  } catch (error) {
    if (isPortalAccessDenied(error)) throw error;
    return unavailable(error?.status === 422 ? "aggregate_limit" : "aggregate_error");
  }
}

export function aggregateTotals(result, predicate = () => true) {
  if (!result.complete) return { count: null, sum: null, currencies: {}, currency: null, avg: null };
  const currencies = {};
  let count = 0;
  for (const group of result.groups.filter(predicate)) {
    count += group.count;
    currencies[group.currency] = (currencies[group.currency] ?? 0) + group.sum;
  }
  const codes = Object.keys(currencies);
  const currency = codes.length === 1 ? codes[0] : null;
  const sum = codes.length === 0 ? 0 : currency ? currencies[currency] : null;
  return { count, sum, currencies, currency, avg: sum === null ? null : count ? sum / count : 0 };
}

export async function loadDealAggregates(portal, snap, filters) {
  const selection = buildAggregateFilter(snap, filters);
  const closed = (from, to) => ({
    stageSemanticId: { $in: ["S", "F"] },
    closedAt: { $gte: from.toISOString(), $lte: to.toISOString() },
  });
  // Последовательно: ограничиваем нагрузку на общий лимит портала, отказ
  // в доступе немедленно прерывает последующие обращения.
  const current = await readDealAggregate(portal, selection, closed(filters.range.from, filters.range.to), ["stageSemanticId", "currency"]);
  const previous = await readDealAggregate(portal, selection, closed(filters.range.prevFrom, filters.range.prevTo), ["stageSemanticId", "currency"]);
  const active = await readDealAggregate(portal, selection, { stageSemanticId: "P" }, ["categoryId", "stageId", "currency"]);
  const semantic = (result, code) => aggregateTotals(result, g => g.stageSemanticId === code);
  return {
    current, previous, active,
    won: semantic(current, "S"), fail: semantic(current, "F"),
    prevWon: semantic(previous, "S"), prevFail: semantic(previous, "F"),
    open: aggregateTotals(active),
    quality: {
      source: "deals/aggregate",
      method: "current_semantic_and_closedAt",
      complete: [current, previous, active].every(r => r.complete),
      current: { complete: current.complete, reason: current.reason },
      previous: { complete: previous.complete, reason: previous.reason },
      active: { complete: active.complete, reason: active.reason },
    },
  };
}
