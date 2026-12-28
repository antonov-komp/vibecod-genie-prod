import { outcomesInPeriod } from "./analytics.js";
import { isPortalAccessDenied } from "./portal.js";

const SELECT = [
  "id", "categoryId", "assignedById",
  "stageSemanticId", "closedAt", "updatedAt"
];

const validId = n => Number.isSafeInteger(n) && n > 0;
const validCategory = n => Number.isSafeInteger(n) && n >= 0;
const timestamp = v => typeof v === "string" ? Date.parse(v) : NaN;

const contains = (filter, value) =>
  filter === undefined ||
  (typeof filter === "object" && filter !== null
    ? Array.isArray(filter.$in) && filter.$in.includes(value)
    : filter === value);

const empty = () => ({ S: [], F: [] });

const unavailable = reason => ({
  complete: false,
  reason,
  current: empty(),
  previous: empty()
});

class Incomplete extends Error {}

export async function resolveOutcomeIds(portal, selection, range) {
  if (!selection || selection.invalid) {
    return unavailable("invalid_filter");
  }

  if (selection.empty) {
    return { complete: true, reason: null,
      current: empty(), previous: empty() };
  }

  const dates = [
    range?.prevFrom, range?.prevTo,
    range?.from, range?.to
  ];

  if (!dates.every(d => d instanceof Date && Number.isFinite(+d)) ||
      +dates[0] > +dates[1] ||
      +dates[1] >= +dates[2] ||
      +dates[2] > +dates[3]) {
    return unavailable("invalid_range");
  }

  const base = selection.filter ?? {};
  const from = range.prevFrom.toISOString();
  const to = range.to.toISOString();
  const period = { $gte: from, $lte: to };
  const lower = +range.prevFrom;
  const upper = +range.to;

  const categories = base.categoryId === undefined
    ? [undefined]
    : typeof base.categoryId === "object"
      ? base.categoryId?.$in
      : [base.categoryId];

  if (!Array.isArray(categories) || !categories.length ||
      !categories.every(c => c === undefined || validCategory(c)) ||
      (categories.includes(undefined) && base.categoryId !== undefined) ||
      categories.length > 30) {
    return unavailable("invalid_category_scope");
  }

  const latest = { S: new Map(), F: new Map() };
  const deals = new Map();

  let reads = 0;
  let historyRows = 0;
  const deadline = Date.now() + 60000;

  async function read(path, options) {
    if (++reads > 80 || Date.now() > deadline) {
      throw new Incomplete("outcome_request_budget");
    }

    const result = await portal.pagedResult(path, options);

    if (Date.now() > deadline) {
      throw new Incomplete("outcome_request_budget");
    }

    if (result?.quality?.complete !== true ||
        !Array.isArray(result.rows)) {
      throw new Incomplete("outcome_source_incomplete");
    }

    return result.rows;
  }

  function addHistory(rows, semantic, { category, owner, after, before } = {}) {
    historyRows += rows.length;

    if (historyRows > 10000) {
      throw new Incomplete("outcome_history_limit");
    }

    for (const row of rows) {
      const ms = timestamp(row.createdAt);

      if (!validId(row.ownerId) ||
          !validCategory(row.categoryId) ||
          row.stageSemanticId !== semantic ||
          !Number.isFinite(ms) ||
          (category !== undefined && row.categoryId !== category) ||
          (owner !== undefined && row.ownerId !== owner) ||
          (after !== undefined && ms < after) ||
          (before !== undefined && ms > before)) {
        throw new Incomplete("outcome_history_mismatch");
      }

      if (!contains(base.categoryId, row.categoryId)) continue;

      const previous = latest[semantic].get(row.ownerId);

      if (!previous || ms > Date.parse(previous)) {
        latest[semantic].set(
          row.ownerId, new Date(ms).toISOString()
        );
      }
    }
  }

  function normalizeDeal(row) {
    if (!validId(row.id) ||
        !validCategory(row.categoryId) ||
        !validId(row.assignedById) ||
        !["S", "F"].includes(row.stageSemanticId) ||
        !contains(base.categoryId, row.categoryId) ||
        !contains(base.assignedById, row.assignedById) ||
        !Object.hasOwn(row, "closedAt") ||
        !Object.hasOwn(row, "updatedAt")) {
      throw new Incomplete("outcome_deal_mismatch");
    }

    const normalizeDate = value => {
      if (value === null || value === "") return null;
      const ms = timestamp(value);
      if (!Number.isFinite(ms)) {
        throw new Incomplete("outcome_invalid_date");
      }
      return new Date(ms).toISOString();
    };

    return {
      id: row.id,
      categoryId: row.categoryId,
      assignedById: row.assignedById,
      stageSemanticId: row.stageSemanticId,
      closedAt: normalizeDate(row.closedAt),
      updatedAt: normalizeDate(row.updatedAt)
    };
  }

  async function search(extra, maxRows = 5000) {
    const filter = { ...base, ...extra };

    const rows = await read("/deals/search", {
      body: {
        filter, select: SELECT,
        order: { id: "asc" },
        autoWindow: false
      },
      pageSize: Math.min(200, maxRows),
      maxRows,
      maxPages: 30
    });

    for (const raw of rows) {
      const deal = normalizeDeal(raw);

      if (!contains(extra.id, deal.id) ||
          !contains(extra.stageSemanticId, deal.stageSemanticId)) {
        throw new Incomplete("outcome_search_mismatch");
      }

      for (const field of ["closedAt", "updatedAt"]) {
        const condition = extra[field];

        if (condition && (!deal[field] ||
            deal[field] < condition.$gte ||
            deal[field] > condition.$lte)) {
          throw new Incomplete("outcome_search_mismatch");
        }
      }

      const previous = deals.get(deal.id);

      if (previous && JSON.stringify(previous) !== JSON.stringify(deal)) {
        throw new Incomplete("outcome_deal_changed");
      }

      deals.set(deal.id, deal);

      if (deals.size > 5000) {
        throw new Incomplete("outcome_candidate_limit");
      }
    }
  }

  try {
    // All transitions since the start of the previous period.
    // Later transitions also matter for old report periods.
    for (const category of new Set(categories)) {
      for (const semantic of ["S", "F"]) {
        const params = {
          entityType: "deal",
          stageSemanticId: semantic,
          createdAfter: from,
          ...(category === undefined ? {} : { categoryId: category })
        };

        const rows = await read("/stage-history", {
          method: "GET", params,
          pageSize: 200, maxRows: 5000, maxPages: 25
        });

        addHistory(rows, semantic, {
          category, after: lower
        });
      }
    }

    // Only IDs whose latest outcome can belong to either period.
    const historyIds = new Set();

    for (const semantic of ["S", "F"]) {
      for (const [id, at] of latest[semantic]) {
        if (Date.parse(at) <= upper) historyIds.add(id);
      }
    }

    if (historyIds.size > 5000) {
      throw new Incomplete("outcome_candidate_limit");
    }

    // Candidate retrieval uses the current CRM permissions and scope.
    const ids = [...historyIds];

    for (let i = 0; i < ids.length; i += 100) {
      const batch = ids.slice(i, i + 100);
      await search({
        id: { $in: batch },
        stageSemanticId: { $in: ["S", "F"] }
      }, batch.length);
    }

    // Discover candidates for historical records without stage history.
    await search({
      stageSemanticId: { $in: ["S", "F"] },
      closedAt: period
    });

    // Failure date can fall back to updatedAt.
    await search({
      stageSemanticId: "F",
      updatedAt: period
    });

    // Verify earlier history without an unbounded N+1 request pattern.
    const earlierUntil = new Date(lower - 1).toISOString();

    for (const semantic of ["S", "F"]) {
      const pending = [...deals.values()].filter(deal => {
        if (deal.stageSemanticId !== semantic ||
            latest[semantic].has(deal.id)) return false;

        const fallback = deal.closedAt ??
          (semantic === "F" ? deal.updatedAt : null);

        const at = Date.parse(fallback);

        return Number.isFinite(at) && at >= lower && at <= upper;
      });

      if (pending.length <= 8) {
        for (const deal of pending) {
          const rows = await read("/stage-history", {
            method: "GET",
            params: {
              entityType: "deal",
              ownerId: deal.id,
              stageSemanticId: semantic
            },
            pageSize: 200,
            maxRows: 1000,
            maxPages: 5
          });

          addHistory(rows, semantic, { owner: deal.id });
        }
        continue;
      }

      // Large candidate sets: one bounded historical scan per category.
      // An incomplete scan must never be treated as missing history.
      for (const category of new Set(categories)) {
        const rows = await read("/stage-history", {
          method: "GET",
          params: {
            entityType: "deal",
            stageSemanticId: semantic,
            createdBefore: earlierUntil,
            ...(category === undefined ? {} : { categoryId: category })
          },
          pageSize: 200,
          maxRows: 5000,
          maxPages: 25
        });

        addHistory(rows, semantic, {
          category,
          before: lower - 1
        });
      }
    }

    const classify = (from, to) => {
      const result = outcomesInPeriod(
        [...deals.values()], { from, to },
        latest.S, latest.F
      );

      return {
        S: result.success.map(d => d.id),
        F: result.fail.map(d => d.id)
      };
    };

    return {
      complete: true,
      reason: null,
      current: classify(range.from, range.to),
      previous: classify(range.prevFrom, range.prevTo)
    };
  } catch (error) {
    if (isPortalAccessDenied(error) ||
        ["cache_expired", "context_changed"].includes(error?.kind)) {
      throw error;
    }

    return unavailable(
      error instanceof Incomplete
        ? error.message
        : "outcome_source_unavailable"
    );
  }
}
