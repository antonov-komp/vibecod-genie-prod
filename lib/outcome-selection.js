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

const unavailable = (reason, detail = null) => ({
  complete: false,
  reason,
  detail,
  current: empty(),
  previous: empty()
});

class Incomplete extends Error {
  constructor(code, detail = null) {
    super(code);
    this.detail = detail;
  }
}

export async function resolveOutcomeIds(portal, selection, range) {
  if (!selection || selection.invalid) {
    return unavailable("invalid_filter");
  }

  if (selection.empty) {
    return { complete: true, reason: null, detail: null,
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

  async function read(path, options, step = "read") {
    if (++reads > 80 || Date.now() > deadline) {
      throw new Incomplete("outcome_request_budget", {
        step, source: path, cause: "budget", reads
      });
    }

    const result = await portal.pagedResult(path, options);

    if (Date.now() > deadline) {
      throw new Incomplete("outcome_request_budget", {
        step, source: path, cause: "deadline"
      });
    }

    if (result?.quality?.complete !== true ||
        !Array.isArray(result.rows)) {
      throw new Incomplete("outcome_source_incomplete", {
        step, source: path,
        cause: String(result?.quality?.reason ?? "missing_quality")
      });
    }

    return result.rows;
  }

  function addHistory(rows, semantic, { category, owner, after, before } = {}) {
    historyRows += rows.length;

    if (historyRows > 10000) {
      throw new Incomplete("outcome_history_limit", {
        step: "history", cause: "row_limit", rows: historyRows
      });
    }

    for (const row of rows) {
      const ms = timestamp(row.createdAt);

      if (!validId(row.ownerId)) {
        throw new Incomplete("outcome_history_mismatch", { field: "ownerId" });
      }
      if (!validCategory(row.categoryId)) {
        throw new Incomplete("outcome_history_mismatch", { field: "categoryId" });
      }
      if (row.stageSemanticId !== semantic) {
        throw new Incomplete("outcome_history_mismatch", { field: "stageSemanticId" });
      }
      if (!Number.isFinite(ms)) {
        throw new Incomplete("outcome_history_mismatch", { field: "createdAt" });
      }
      if (category !== undefined && row.categoryId !== category) {
        throw new Incomplete("outcome_history_mismatch", { field: "category" });
      }
      if (owner !== undefined && row.ownerId !== owner) {
        throw new Incomplete("outcome_history_mismatch", { field: "owner" });
      }
      if (after !== undefined && ms < after) {
        throw new Incomplete("outcome_history_mismatch", { field: "createdAtBeforeWindow" });
      }
      if (before !== undefined && ms > before) {
        throw new Incomplete("outcome_history_mismatch", { field: "createdAtAfterWindow" });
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
      throw new Incomplete("outcome_deal_mismatch", {
        id: validId(row.id),
        category: validCategory(row.categoryId),
        semantic: row.stageSemanticId ?? null,
        closedAtField: Object.hasOwn(row, "closedAt"),
        updatedAtField: Object.hasOwn(row, "updatedAt")
      });
    }

    const normalizeDate = (value, field) => {
      if (value === null || value === "") return null;
      const ms = timestamp(value);
      if (!Number.isFinite(ms)) {
        throw new Incomplete("outcome_invalid_date", { field });
      }
      return new Date(ms).toISOString();
    };

    return {
      id: row.id,
      categoryId: row.categoryId,
      assignedById: row.assignedById,
      stageSemanticId: row.stageSemanticId,
      closedAt: normalizeDate(row.closedAt, "closedAt"),
      updatedAt: normalizeDate(row.updatedAt, "updatedAt")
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
    }, "search");

    for (const raw of rows) {
      const deal = normalizeDeal(raw);

      if (!contains(extra.id, deal.id)) {
        throw new Incomplete("outcome_search_mismatch", { check: "id" });
      }
      if (!contains(extra.stageSemanticId, deal.stageSemanticId)) {
        throw new Incomplete("outcome_search_mismatch", { check: "stageSemanticId" });
      }

      for (const field of ["closedAt", "updatedAt"]) {
        const condition = extra[field];

        if (condition && !deal[field]) {
          throw new Incomplete("outcome_search_mismatch", { check: field, missing: true });
        }
        if (condition && deal[field] < condition.$gte) {
          throw new Incomplete("outcome_search_mismatch", { check: field, outside: "before" });
        }
        if (condition && deal[field] > condition.$lte) {
          throw new Incomplete("outcome_search_mismatch", { check: field, outside: "after" });
        }
      }

      const previous = deals.get(deal.id);

      if (previous && JSON.stringify(previous) !== JSON.stringify(deal)) {
        throw new Incomplete("outcome_deal_changed", { id: deal.id });
      }

      deals.set(deal.id, deal);

      if (deals.size > 5000) {
        throw new Incomplete("outcome_candidate_limit", { cause: "deals_over_5000", deals: deals.size });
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
        }, "history_window");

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
      throw new Incomplete("outcome_candidate_limit", { cause: "history_over_5000", ids: historyIds.size });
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
          }, "history_owner");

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
        }, "history_earlier");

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
      detail: null,
      current: classify(range.from, range.to),
      previous: classify(range.prevFrom, range.prevTo)
    };
  } catch (error) {
    if (isPortalAccessDenied(error) ||
        ["cache_expired", "context_changed"].includes(error?.kind)) {
      throw error;
    }

    if (error instanceof Incomplete) {
      return unavailable(error.message, error.detail ?? null);
    }

    return unavailable("outcome_source_unavailable", null);
  }
}