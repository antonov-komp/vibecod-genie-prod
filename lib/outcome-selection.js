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

const READ_BUDGET = 200;
const DEADLINE_MS = 150_000;
// Портал округляет границы дат до суток: запрашиваем окно с запасом,
// а отбираем строки по точным границам периода.
const DATE_MARGIN_MS = 2 * 86_400_000;
const SEARCH_MAX_ROWS = 5000;
const SEARCH_MAX_PAGES = 30;
const MAX_CANDIDATES = 20_000;
const MAX_HISTORY_ROWS = 40_000;
const MAX_HISTORY_IDS = 10_000;
const MAX_SPLIT_DEPTH = 6;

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
  const deadline = Date.now() + DEADLINE_MS;

  async function readPaged(path, options, step) {
    if (++reads > READ_BUDGET || Date.now() > deadline) {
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

    return result;
  }

  async function read(path, options, step = "read") {
    const result = await readPaged(path, options, step);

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

    if (historyRows > MAX_HISTORY_ROWS) {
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

  function collectRows(rows, extra, { kind = "search", tolerantFields = [] } = {}) {
    for (const raw of rows) {
      const deal = normalizeDeal(raw);

      if (extra.id !== undefined && !contains(extra.id, deal.id)) {
        throw new Incomplete("outcome_search_mismatch", { check: "id", kind });
      }
      if (extra.stageSemanticId !== undefined &&
          !contains(extra.stageSemanticId, deal.stageSemanticId)) {
        throw new Incomplete("outcome_search_mismatch", { check: "stageSemanticId", kind });
      }

      let skip = false;
      for (const field of ["closedAt", "updatedAt"]) {
        const condition = extra[field];
        if (!condition) continue;
        if (!deal[field]) {
          throw new Incomplete("outcome_search_mismatch", { check: field, missing: true, kind });
        }
        if (deal[field] < condition.$gte) {
          const ms = Date.parse(deal[field]);
          if (tolerantFields.includes(field) &&
              ms >= Date.parse(condition.$gte) - DATE_MARGIN_MS) {
            skip = true;
            break;
          }
          throw new Incomplete("outcome_search_mismatch", { check: field, outside: "before", kind });
        }
        if (deal[field] > condition.$lte) {
          const ms = Date.parse(deal[field]);
          if (tolerantFields.includes(field) &&
              ms <= Date.parse(condition.$lte) + DATE_MARGIN_MS) {
            skip = true;
            break;
          }
          throw new Incomplete("outcome_search_mismatch", { check: field, outside: "after", kind });
        }
      }

      if (skip) continue;

      const previous = deals.get(deal.id);

      if (previous && JSON.stringify(previous) !== JSON.stringify(deal)) {
        throw new Incomplete("outcome_deal_changed", { id: deal.id });
      }

      if (!previous) {
        deals.set(deal.id, deal);
      }

      if (deals.size > MAX_CANDIDATES) {
        throw new Incomplete("outcome_candidate_limit", { cause: "deals_over_limit", deals: deals.size });
      }
    }
  }

  async function search(extra, maxRows = 5000, kind = "candidates") {
    const rows = await read("/deals/search", {
      body: {
        filter: { ...base, ...extra },
        select: SELECT,
        order: { id: "asc" },
        autoWindow: false
      },
      pageSize: Math.min(500, maxRows),
      maxRows,
      maxPages: SEARCH_MAX_PAGES
    }, "search:" + kind);

    collectRows(rows, extra, { kind });
  }

  async function searchWindow(kind, extraStatic, field, strictFromMs, strictToMs) {
    const iso = (ms) => new Date(ms).toISOString();

    async function shard(fromMs, toMs, depth) {
      const queryExtra = {
        ...extraStatic,
        [field]: {
          $gte: iso(fromMs),
          $lte: iso(toMs)
        }
      };
      const result = await readPaged("/deals/search", {
        body: {
          filter: { ...base, ...queryExtra },
          select: SELECT,
          order: { id: "asc" },
          autoWindow: false
        },
        pageSize: 500,
        maxRows: SEARCH_MAX_ROWS,
        maxPages: SEARCH_MAX_PAGES
      }, "search:" + kind);

      if (result?.quality?.complete === true && Array.isArray(result.rows)) {
        return result.rows;
      }

      const cause = String(result?.quality?.reason ?? "missing_quality");
      const splittable = (cause === "row_limit" || cause === "page_limit") &&
        Array.isArray(result?.rows);

      if (splittable && depth < MAX_SPLIT_DEPTH && toMs - fromMs > 3_600_000) {
        const mid = Math.floor((fromMs + toMs) / 2);
        const left = await shard(fromMs, mid, depth + 1);
        const right = await shard(mid + 1, toMs, depth + 1);
        return left.concat(right);
      }

      throw new Incomplete("outcome_source_incomplete", {
        step: "search:" + kind, source: "/deals/search", cause
      });
    }

    const rows = await shard(strictFromMs, strictToMs, 0);
    const strictExtra = {
      ...extraStatic,
      [field]: { $gte: iso(strictFromMs), $lte: iso(strictToMs) }
    };
    collectRows(rows, strictExtra, { kind, tolerantFields: [field] });
  }

  async function searchCandidatesBatch(batch) {
    try {
      await search({
        id: { $in: batch },
        stageSemanticId: { $in: ["S", "F"] }
      }, batch.length + 1, "candidates");
    } catch (error) {
      const detail = error instanceof Incomplete ? error.detail : null;
      const splittable = error instanceof Incomplete &&
        error.message === "outcome_source_incomplete" &&
        detail?.step === "search:candidates" &&
        (detail?.cause === "row_limit" || detail?.cause === "page_limit");
      if (splittable && batch.length > 1) {
        const mid = Math.floor(batch.length / 2);
        await searchCandidatesBatch(batch.slice(0, mid));
        await searchCandidatesBatch(batch.slice(mid));
        return;
      }
      throw error;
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
          pageSize: 1000, maxRows: 5000, maxPages: 25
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

    if (historyIds.size > MAX_HISTORY_IDS) {
      throw new Incomplete("outcome_candidate_limit", { cause: "history_over_limit", ids: historyIds.size });
    }

    // Candidate retrieval uses the current CRM permissions and scope.
    const ids = [...historyIds];

    for (let i = 0; i < ids.length; i += 100) {
      await searchCandidatesBatch(ids.slice(i, i + 100));
    }

    // Discover candidates for historical records without stage history.
    await searchWindow("closed_window",
      { stageSemanticId: { $in: ["S", "F"] } },
      "closedAt", lower, upper);

    // Failure date can fall back to updatedAt.
    await searchWindow("fail_updated",
      { stageSemanticId: "F" },
      "updatedAt", lower, upper);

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
            pageSize: 1000,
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
          pageSize: 1000,
          maxRows: 5000,
          maxPages: 25
        }, "history_earlier");

        addHistory(rows, semantic, {
          category,
          before: lower - 1
        });
      }
    }

    const classify = (fromDate, toDate) => {
      const result = outcomesInPeriod(
        [...deals.values()], { from: fromDate, to: toDate },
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