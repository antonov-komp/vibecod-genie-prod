// Чистая аналитика Пульта РОПа. Никаких обращений к порталу и никакого ввода-вывода:
// всё считается по уже собранному снимку, поэтому покрыто тестами.
//
// Единые правила для всех экранов (ТЗ, п. 55):
//   выручка  = сумма сделок, вошедших в success-стадию в периоде
//   продажа  = 1 успешная CRM-сделка
//   sale_date= дата входа в success-стадию (фолбэк — closedAt сделки)

export const DAY_MS = 86_400_000;

export const SIZE_BUCKETS = [
  { key: "lt100", label: "до 100 тыс.", from: 0, to: 100_000 },
  { key: "100-300", label: "100–300 тыс.", from: 100_000, to: 300_000 },
  { key: "300-500", label: "300–500 тыс.", from: 300_000, to: 500_000 },
  { key: "500-1000", label: "500 тыс.–1 млн", from: 500_000, to: 1_000_000 },
  { key: "gt1000", label: "1 млн+", from: 1_000_000, to: Infinity },
];

export const AGE_BUCKETS = [
  { key: "0-7", label: "0–7 дней", from: 0, to: 7 },
  { key: "8-14", label: "8–14", from: 8, to: 14 },
  { key: "15-30", label: "15–30", from: 15, to: 30 },
  { key: "31-90", label: "31–90", from: 31, to: 90 },
  { key: "91-180", label: "91–180", from: 91, to: 180 },
  { key: "181-365", label: "181–365", from: 181, to: 365 },
  { key: "365+", label: "365+", from: 366, to: Infinity },
];

const PRESETS = new Set([
  "today",
  "week",
  "last7",
  "last14",
  "last30",
  "month",
  "prev-month",
  "quarter",
  "year",
  "last3",
  "last6",
  "last12",
  "all",
  "custom",
]);

export function toDate(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (value === null || value === undefined || value === "") return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function startOfDay(d) {
  const x = new Date(d.getTime());
  x.setHours(0, 0, 0, 0);
  return x;
}

function endOfDay(d) {
  const x = new Date(d.getTime());
  x.setHours(23, 59, 59, 999);
  return x;
}

function shiftDays(d, days) {
  return new Date(d.getTime() + days * DAY_MS);
}

function isoDay(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// Период и парный предыдущий период той же длины — основа сравнения на экранах 02–04.
export function periodRange(preset = "month", now = new Date(), customFrom = null, customTo = null) {
  const safePreset = PRESETS.has(preset) ? preset : "month";
  const today = startOfDay(now);
  let from;
  let to;

  switch (safePreset) {
    case "today":
      from = today;
      to = endOfDay(now);
      break;
    case "week": {
      const dow = (today.getDay() + 6) % 7; // понедельник = 0
      from = shiftDays(today, -dow);
      to = endOfDay(now);
      break;
    }
    case "last7":
      from = shiftDays(today, -6);
      to = endOfDay(now);
      break;
    case "last14":
      from = shiftDays(today, -13);
      to = endOfDay(now);
      break;
    case "last30":
      from = shiftDays(today, -29);
      to = endOfDay(now);
      break;
    case "quarter": {
      const q = Math.floor(today.getMonth() / 3);
      from = new Date(today.getFullYear(), q * 3, 1);
      to = endOfDay(now);
      break;
    }
    case "year":
      from = new Date(today.getFullYear(), 0, 1);
      to = endOfDay(now);
      break;
    case "prev-month":
      from = new Date(today.getFullYear(), today.getMonth() - 1, 1);
      to = new Date(today.getFullYear(), today.getMonth(), 0, 23, 59, 59, 999);
      break;
    case "last3":
      from = new Date(today.getFullYear(), today.getMonth() - 2, 1);
      to = endOfDay(now);
      break;
    case "last6":
      from = new Date(today.getFullYear(), today.getMonth() - 5, 1);
      to = endOfDay(now);
      break;
    case "last12":
      from = new Date(today.getFullYear(), today.getMonth() - 11, 1);
      to = endOfDay(now);
      break;
    case "all": {
      // Всё доступное окно снимка: 18 месяцев назад, тот же день.
      from = new Date(today.getFullYear(), today.getMonth() - 18, today.getDate());
      to = endOfDay(now);
      break;
    }
    case "custom": {
      const f = toDate(customFrom);
      const t = toDate(customTo);
      from = f ? startOfDay(f) : startOfDay(now);
      to = t ? endOfDay(t) : endOfDay(now);
      if (to < from) [from, to] = [startOfDay(t ?? now), endOfDay(f ?? now)];
      break;
    }
    default:
      from = new Date(today.getFullYear(), today.getMonth(), 1);
      to = endOfDay(now);
  }

  const spanMs = Math.max(DAY_MS, to.getTime() - from.getTime() + 1);
  const prevTo = new Date(from.getTime() - 1);
  const prevFrom = new Date(prevTo.getTime() - spanMs + 1);

  return {
    preset: safePreset,
    from,
    to,
    prevFrom: startOfDay(prevFrom),
    prevTo: endOfDay(prevTo),
    label: `${fmtDay(from)} — ${fmtDay(to)}`,
  };
}

export function fmtDay(d) {
  const x = toDate(d);
  if (!x) return "";
  return x.toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric" });
}

export function inRange(date, from, to) {
  const d = toDate(date);
  if (!d) return false;
  return d >= from && d <= to;
}

// Рабочие дни (пн–пт) включительно. Праздники не учитываются — это явная модель первой версии.
export function workdaysBetween(from, to) {
  const start = startOfDay(from);
  const end = startOfDay(to);
  if (end < start) return 0;
  let count = 0;
  const cursor = new Date(start.getTime());
  while (cursor <= end) {
    const dow = cursor.getDay();
    if (dow !== 0 && dow !== 6) count += 1;
    cursor.setDate(cursor.getDate() + 1);
  }
  return count;
}

export function workdayKeysBetween(from, to) {
  const keys = [];
  const cursor = startOfDay(from);
  const end = startOfDay(to);
  while (cursor <= end) {
    const dow = cursor.getDay();
    if (dow !== 0 && dow !== 6) keys.push(isoDay(cursor));
    cursor.setDate(cursor.getDate() + 1);
  }
  return keys;
}

// ---- деньги ---------------------------------------------------------------

export function median(values) {
  const nums = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) return 0;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

export function saleDateOf(deal, successEntryByDeal = new Map()) {
  const entry = successEntryByDeal.get?.(deal.id);
  return toDate(entry) ?? toDate(deal.closedAt) ?? null;
}

export function salesInPeriod(deals, range, successEntryByDeal = new Map()) {
  const rows = [];
  for (const deal of deals) {
    if (deal.stageSemanticId !== "S") continue;
    const at = saleDateOf(deal, successEntryByDeal);
    if (!at || !inRange(at, range.from, range.to)) continue;
    rows.push({ ...deal, saleDate: at });
  }
  return rows.sort((a, b) => b.saleDate - a.saleDate);
}

export function summarizeSales(sales) {
  const amounts = sales.map((s) => Number(s.amount) || 0);
  const revenue = amounts.reduce((sum, v) => sum + v, 0);
  const count = sales.length;
  const sorted = [...amounts].sort((a, b) => b - a);
  const share = (n) =>
    revenue > 0 ? (sorted.slice(0, n).reduce((s, v) => s + v, 0) / revenue) * 100 : 0;

  return {
    revenue,
    count,
    avg: count ? revenue / count : 0,
    median: median(amounts),
    max: sorted[0] ?? 0,
    min: sorted.length ? sorted[sorted.length - 1] : 0,
    topShare: { top1: share(1), top3: share(3), top5: share(5) },
    concentrated: count >= 3 && (share(3) >= 70 || share(1) >= 45),
  };
}

export function comparePeriods(current, previous) {
  const abs = current - previous;
  const pct = previous === 0 ? (current === 0 ? 0 : null) : (abs / Math.abs(previous)) * 100;
  return { current, previous, abs, pct };
}

export function sizeDistribution(sales, buckets = SIZE_BUCKETS) {
  const total = sales.reduce((sum, s) => sum + (Number(s.amount) || 0), 0);
  return buckets.map((b) => {
    const rows = sales.filter((s) => {
      const amount = Number(s.amount) || 0;
      return amount >= b.from && amount < b.to;
    });
    const sum = rows.reduce((acc, s) => acc + (Number(s.amount) || 0), 0);
    return {
      key: b.key,
      label: b.label,
      count: rows.length,
      sum,
      share: total > 0 ? (sum / total) * 100 : 0,
    };
  });
}

export function ageDistribution(deals, ageOf, buckets = AGE_BUCKETS) {
  return buckets.map((b) => {
    const rows = deals.filter((d) => {
      const age = ageOf(d);
      return Number.isFinite(age) && age >= b.from && age <= b.to;
    });
    return {
      key: b.key,
      label: b.label,
      count: rows.length,
      sum: rows.reduce((sum, d) => sum + (Number(d.amount) || 0), 0),
    };
  });
}

export function groupSales(sales, keyOf, limit = 100) {
  const map = new Map();
  const total = sales.reduce((sum, s) => sum + (Number(s.amount) || 0), 0);
  for (const sale of sales) {
    const key = keyOf(sale);
    if (key === null || key === undefined || key === "") continue;
    const row = map.get(key) ?? { key, count: 0, revenue: 0, amounts: [] };
    const amount = Number(sale.amount) || 0;
    row.count += 1;
    row.revenue += amount;
    row.amounts.push(amount);
    map.set(key, row);
  }
  const rows = [...map.values()]
    .map((r) => ({
      key: r.key,
      count: r.count,
      revenue: r.revenue,
      avg: r.count ? r.revenue / r.count : 0,
      median: median(r.amounts),
      share: total > 0 ? (r.revenue / total) * 100 : 0,
    }))
    .sort((a, b) => b.revenue - a.revenue);
  return rows.slice(0, limit);
}

// Помесячная/понедельная/подённая динамика. Ключ — начало бакета.
export function dynamics(sales, range, granularity) {
  const spanDays = Math.max(1, Math.round((range.to - range.from) / DAY_MS));
  const grain =
    granularity === "auto" || !granularity
      ? spanDays <= 45
        ? "day"
        : spanDays <= 150
          ? "week"
          : "month"
      : granularity;

  const keyOf = (date) => {
    const d = new Date(date.getTime());
    if (grain === "day") return isoDay(d);
    if (grain === "week") {
      const dow = (d.getDay() + 6) % 7;
      return isoDay(shiftDays(startOfDay(d), -dow));
    }
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  };

  const buckets = new Map();
  const cursor = startOfDay(range.from);
  const last = startOfDay(range.to);
  while (cursor <= last) {
    buckets.set(keyOf(cursor), { key: keyOf(cursor), at: new Date(cursor), revenue: 0, count: 0 });
    if (grain === "month") {
      cursor.setMonth(cursor.getMonth() + 1, 1);
    } else {
      cursor.setDate(cursor.getDate() + 1);
    }
  }

  for (const sale of sales) {
    const key = keyOf(sale.saleDate);
    const bucket = buckets.get(key);
    if (!bucket) continue;
    bucket.revenue += Number(sale.amount) || 0;
    bucket.count += 1;
  }

  return [...buckets.values()].map((b) => ({
    key: b.key,
    at: b.at,
    label:
      grain === "month"
        ? b.at.toLocaleDateString("ru-RU", { month: "short" })
        : b.at.toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" }),
    revenue: b.revenue,
    count: b.count,
    avg: b.count ? b.revenue / b.count : 0,
  }));
}

// ---- воронка --------------------------------------------------------------

export function workingStages(stages, categoryId) {
  return stages
    .filter((s) => s.semantic === "P" && (categoryId === null || categoryId === undefined || s.categoryId === categoryId))
    .sort((a, b) => a.sort - b.sort);
}

export function stageAgeDays(deal, stageEnteredAt, now = new Date()) {
  const entered = toDate(stageEnteredAt?.get?.(deal.id)) ?? toDate(deal.updatedAt) ?? toDate(deal.createdAt);
  if (!entered) return null;
  return Math.max(0, Math.round((now - entered) / DAY_MS));
}

export function funnelSnapshot(deals, stages, categoryId, stageEnteredAt, now = new Date()) {
  const list = workingStages(stages, categoryId);
  const active = deals.filter(
    (d) => d.stageSemanticId === "P" && (categoryId === null || categoryId === undefined || d.categoryId === categoryId),
  );
  return list.map((stage) => {
    const rows = active.filter((d) => d.stageId === stage.code && d.categoryId === stage.categoryId);
    const ages = rows.map((d) => stageAgeDays(d, stageEnteredAt, now)).filter((v) => v !== null);
    return {
      code: stage.code,
      categoryId: stage.categoryId,
      name: stage.name,
      sort: stage.sort,
      count: rows.length,
      sum: rows.reduce((sum, d) => sum + (Number(d.amount) || 0), 0),
      avgAge: ages.length ? ages.reduce((s, v) => s + v, 0) / ages.length : null,
      medianAge: ages.length ? median(ages) : null,
      maxAge: ages.length ? Math.max(...ages) : null,
      dealIds: rows.map((d) => d.id),
    };
  });
}

// Движение по стадиям за период. history — переходы по всем сделкам (с запасом до периода,
// чтобы у перехода был предыдущий шаг), stages — словарь, dealsById — карта сделок.
export function stageMovement(history, range, stages, dealsById = new Map()) {
  const stageByCode = new Map(stages.map((s) => [s.code, s]));
  const byOwner = new Map();
  for (const row of history) {
    if (!byOwner.has(row.ownerId)) byOwner.set(row.ownerId, []);
    byOwner.get(row.ownerId).push(row);
  }
  for (const list of byOwner.values()) list.sort((a, b) => a.at - b.at);

  const stats = new Map();
  const statFor = (code) => {
    if (!stats.has(code)) {
      stats.set(code, {
        code,
        entries: 0,
        entryDeals: new Set(),
        entrySum: 0,
        forward: 0,
        forwardDeals: new Set(),
        forwardSum: 0,
        backward: 0,
        backwardDeals: new Set(),
        backwardSum: 0,
        toSuccess: 0,
        toSuccessDeals: new Set(),
        toSuccessSum: 0,
        toFail: 0,
        toFailDeals: new Set(),
        toFailSum: 0,
        durations: [],
      });
    }
    return stats.get(code);
  };

  for (const [ownerId, list] of byOwner) {
    const deal = dealsById.get(ownerId);
    const amount = Number(deal?.amount) || 0;
    for (let i = 0; i < list.length; i += 1) {
      const cur = list[i];
      const inWindow = inRange(cur.at, range.from, range.to);
      if (inWindow) {
        const st = statFor(cur.stageId);
        st.entries += 1;
        st.entryDeals.add(ownerId);
        st.entrySum += amount;
      }
      const next = list[i + 1];
      const nextStage = next ? stageByCode.get(next.stageId) : null;
      const curStage = stageByCode.get(cur.stageId);
      if (!next || !nextStage || !curStage) continue;

      // Выход считается по времени следующего перехода и относится к стадии cur.
      if (!inRange(next.at, range.from, range.to)) continue;
      const st = statFor(cur.stageId);
      const durationDays = Math.max(0, (next.at - cur.at) / DAY_MS);
      st.durations.push(durationDays);
      if (nextStage.semantic === "S") {
        st.toSuccess += 1;
        st.toSuccessDeals.add(ownerId);
        st.toSuccessSum += amount;
      } else if (nextStage.semantic === "F") {
        st.toFail += 1;
        st.toFailDeals.add(ownerId);
        st.toFailSum += amount;
      } else if (nextStage.sort > curStage.sort) {
        st.forward += 1;
        st.forwardDeals.add(ownerId);
        st.forwardSum += amount;
      } else if (nextStage.sort < curStage.sort) {
        st.backward += 1;
        st.backwardDeals.add(ownerId);
        st.backwardSum += amount;
      }
    }
  }

  return workingStages(stages, null)
    .map((stage) => {
      const st = stats.get(stage.code);
      if (!st) {
        return {
          code: stage.code,
          name: stage.name,
          categoryId: stage.categoryId,
          entries: 0,
          entryDeals: 0,
          entrySum: 0,
          forward: 0,
          backward: 0,
          backwardDeals: 0,
          toSuccess: 0,
          toFail: 0,
          avgDuration: null,
          medianDuration: null,
        };
      }
      return {
        code: stage.code,
        name: stage.name,
        categoryId: stage.categoryId,
        entries: st.entryDeals.size,
        entryTransitions: st.entries,
        entrySum: st.entrySum,
        forward: st.forward,
        forwardDeals: st.forwardDeals.size,
        forwardSum: st.forwardSum,
        backward: st.backward,
        backwardDeals: st.backwardDeals.size,
        backwardSum: st.backwardSum,
        toSuccess: st.toSuccess,
        toSuccessSum: st.toSuccessSum,
        toFail: st.toFail,
        toFailSum: st.toFailSum,
        avgDuration: st.durations.length ? st.durations.reduce((s, v) => s + v, 0) / st.durations.length : null,
        medianDuration: st.durations.length ? median(st.durations) : null,
      };
    });
}

export function outcomesInPeriod(deals, range, successEntryByDeal = new Map(), failEntryByDeal = new Map()) {
  const success = [];
  const fail = [];
  for (const deal of deals) {
    if (deal.stageSemanticId === "S") {
      const at = saleDateOf(deal, successEntryByDeal);
      if (at && inRange(at, range.from, range.to)) success.push({ ...deal, at });
    }
    if (deal.stageSemanticId === "F") {
      const at = toDate(failEntryByDeal.get?.(deal.id)) ?? toDate(deal.closedAt) ?? toDate(deal.updatedAt);
      if (at && inRange(at, range.from, range.to)) fail.push({ ...deal, at });
    }
  }
  return { success, fail };
}

// ---- внимание и приоритеты ------------------------------------------------

export function attentionSignals(deals, { activityByDeal = new Map(), stageEnteredAt = new Map(), now = new Date(), stuckDays = 30, silentDays = 14 } = {}) {
  const active = deals.filter((d) => d.stageSemanticId === "P");
  const out = [];

  const push = (key, title, hint, rows) => {
    out.push({
      key,
      title,
      hint,
      count: rows.length,
      sum: rows.reduce((sum, d) => sum + (Number(d.amount) || 0), 0),
      dealIds: rows.map((d) => d.id),
    });
  };

  const noNext = active.filter((d) => {
    const act = activityByDeal.get(d.id);
    return !act || !act.nextAt;
  });
  push("no-next", "Без следующего действия", "В сделке не запланировано ни одного будущего дела", noNext);

  const overdue = active.filter((d) => {
    const act = activityByDeal.get(d.id);
    const next = toDate(act?.nextAt);
    return next && next < now;
  });
  push("overdue", "Просроченное следующее действие", "Запланированное дело уже прошло, а сделка стоит", overdue);

  const silent = active.filter((d) => {
    const act = activityByDeal.get(d.id);
    const last = toDate(act?.lastDoneAt);
    const next = toDate(act?.nextAt);
    if (next && next >= now) return false;
    if (!last) return true;
    return (now - last) / DAY_MS > silentDays;
  });
  push("silent", `Нет активности ${silentDays}+ дней`, "Ни завершённых дел, ни запланированных — сделка брошена", silent);

  const stuck = active.filter((d) => {
    const age = stageAgeDays(d, stageEnteredAt, now);
    return age !== null && age > stuckDays;
  });
  push("stuck", `Стоит на стадии ${stuckDays}+ дней`, "Возраст текущей стадии выше нормы", stuck);

  const noOwner = active.filter((d) => !d.assignedById);
  push("no-owner", "Без ответственного", "У активной сделки не назначен менеджер", noOwner);

  return out;
}

// Приоритет потенциальных сделок: ближе к успеху, крупнее сумма, свежее движение.
export function potentialDeals(deals, { stages, stageEnteredAt, activityByDeal = new Map(), categoryId, now = new Date(), limit = 50 } = {}) {
  const work = workingStages(stages, categoryId);
  const maxSort = work.length ? Math.max(...work.map((s) => s.sort)) : 1;
  const sortByCode = new Map(work.map((s) => [s.code, s.sort]));
  const active = deals.filter(
    (d) => d.stageSemanticId === "P" && (categoryId === null || categoryId === undefined || d.categoryId === categoryId),
  );
  const scored = active.map((d) => {
    const progress = (sortByCode.get(d.stageId) ?? 0) / (maxSort || 1);
    const age = stageAgeDays(d, stageEnteredAt, now) ?? 999;
    const act = activityByDeal.get(d.id);
    return {
      ...d,
      stageSort: sortByCode.get(d.stageId) ?? 0,
      stageAge: age,
      lastDoneAt: act?.lastDoneAt ?? null,
      nextAt: act?.nextAt ?? null,
      score: progress * 1000 + Math.min(1000, (Number(d.amount) || 0) / 10_000) - Math.min(200, age),
    };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

// ---- план / факт ----------------------------------------------------------

export function planFact({ plan, fact, range, now = new Date() }) {
  const totalWorkdays = workdaysBetween(range.from, range.to);
  const passedTo = new Date(Math.min(now.getTime(), range.to.getTime()));
  const elapsedWorkdays = Math.max(0, Math.min(totalWorkdays, workdaysBetween(range.from, passedTo)));

  if (!plan || !Number.isFinite(Number(plan.target)) || Number(plan.target) <= 0) {
    return {
      hasPlan: false,
      plan: null,
      fact,
      pct: null,
      remaining: null,
      over: false,
      elapsedWorkdays,
      totalWorkdays,
      expectedPct: totalWorkdays ? (elapsedWorkdays / totalWorkdays) * 100 : 0,
      deviationPct: null,
      status: "no-plan",
    };
  }

  const target = Number(plan.target);
  const pct = (fact / target) * 100;
  const remaining = target - fact;
  const expectedPct = totalWorkdays ? (elapsedWorkdays / totalWorkdays) * 100 : 0;
  const deviationPct = pct - expectedPct;
  let status = "on-track";
  if (pct >= 100) status = "done";
  else if (deviationPct >= 5) status = "ahead";
  else if (deviationPct <= -25) status = "critical";
  else if (deviationPct < -10) status = "behind";

  return {
    hasPlan: true,
    plan: target,
    fact,
    pct,
    remaining: remaining > 0 ? remaining : 0,
    over: remaining < 0 ? -remaining : 0,
    elapsedWorkdays,
    totalWorkdays,
    expectedPct,
    deviationPct,
    status,
  };
}

// Контрольная траектория: план линейно по рабочим дням, факт — накоплением по дате продажи.
export function pfaTrajectory(sales, range, plan, now = new Date()) {
  const keys = workdayKeysBetween(range.from, new Date(Math.min(now.getTime(), range.to.getTime())));
  const target = plan && Number(plan.target) > 0 ? Number(plan.target) : 0;
  const perDay = keys.length ? target / keys.length : 0;
  const byDay = new Map();
  for (const sale of sales) {
    const key = isoDay(new Date(sale.saleDate));
    byDay.set(key, (byDay.get(key) ?? 0) + (Number(sale.amount) || 0));
  }
  let factCum = 0;
  return keys.map((key, index) => {
    factCum += byDay.get(key) ?? 0;
    return { key, factCum, planCum: perDay * (index + 1) };
  });
}

// ---- прочее ---------------------------------------------------------------

export function daysSince(date, now = new Date()) {
  const d = toDate(date);
  if (!d) return null;
  return Math.max(0, Math.floor((now - d) / DAY_MS));
}

export function budgetFact(plans, { metric, scopeType, scopeId, range, now = new Date() }) {
  const applicable = plans.filter((p) => {
    if (p.metric !== metric) return false;
    if (p.scopeType !== scopeType) return false;
    if (scopeId !== undefined && scopeId !== null && String(p.scopeId) !== String(scopeId)) return false;
    if (p.status !== "ACTIVE") return false;
    const from = toDate(p.periodFrom);
    const to = toDate(p.periodTo);
    if (!from || !to) return false;
    return from <= range.to && to >= range.from;
  });
  if (!applicable.length) return null;
  // При пересечении нескольких планов один и тот же период не суммируем: берём самый свежий.
  applicable.sort((a, b) => (toDate(b.periodFrom) - toDate(a.periodFrom)) || (b.id - a.id));
  return applicable[0];
}

export function sortDealsForList(deals) {
  return [...deals].sort((a, b) => (Number(b.amount) || 0) - (Number(a.amount) || 0));
}

// ---- экран 05: когортная конверсия ----------------------------------------

// Контрольные точки K0–K5: первые пять рабочих стадий по одной, шестая —
// объединяет все оставшиеся. Конверсия когортная: период применяется к входу
// в точку, достижение следующей ищется в любом более позднем переходе.
export function conversionCohorts(history, stages, dealsById, range, { categoryId = null } = {}) {
  const work = workingStages(stages, categoryId);
  const empty = {
    stagesCount: 0,
    points: [],
    totals: { createdInPeriod: 0, successFromCohort: 0, failFromCohort: 0, activeFromCohort: 0 },
  };
  if (!work.length) return empty;

  const groups = [];
  for (let i = 0; i < Math.min(work.length, 6); i += 1) {
    groups.push(i < 5 ? [work[i]] : work.slice(5));
  }
  const groupByCode = new Map();
  groups.forEach((group, index) => group.forEach((stage) => groupByCode.set(stage.code, index)));

  const rowsByDeal = new Map();
  for (const row of history) {
    if (!dealsById.has(row.ownerId)) continue;
    if (groupByCode.get(row.stageId) === undefined) continue;
    if (!rowsByDeal.has(row.ownerId)) rowsByDeal.set(row.ownerId, []);
    rowsByDeal.get(row.ownerId).push(row);
  }

  const firstEntry = new Map();
  for (const [dealId, rows] of rowsByDeal) {
    rows.sort((a, b) => a.at - b.at);
    const entries = new Array(groups.length).fill(null);
    for (const row of rows) {
      const index = groupByCode.get(row.stageId);
      if (entries[index] === null) entries[index] = row.at;
    }
    firstEntry.set(dealId, entries);
  }

  const points = groups.map((group, index) => {
    const isLast = index === groups.length - 1;
    const cohort = [];
    for (const [dealId, entries] of firstEntry) {
      if (entries[index] && inRange(entries[index], range.from, range.to)) cohort.push(dealId);
    }
    let reached = 0;
    let stillInProgress = 0;
    let lost = 0;
    let lostSum = 0;
    let other = 0;
    const days = [];
    const reachedIds = [];
    for (const dealId of cohort) {
      const deal = dealsById.get(dealId);
      const entry = firstEntry.get(dealId)[index];
      const nextAt = isLast ? null : firstEntry.get(dealId)[index + 1];
      // Успех считается достижением следующей точки и при прыжке через стадии:
      // иначе сделка, ушедшая из K1 сразу в success, выглядела бы потерянной.
      const reachedByNext = !isLast && nextAt && nextAt > entry;
      const reachedByJump = deal?.stageSemanticId === "S";
      if (reachedByNext || reachedByJump) {
        reached += 1;
        reachedIds.push(dealId);
        if (reachedByNext) days.push((nextAt - entry) / DAY_MS);
        continue;
      }
      if (deal?.stageSemanticId === "F") {
        lost += 1;
        lostSum += Number(deal.amount) || 0;
      } else if (deal?.stageSemanticId === "P") {
        stillInProgress += 1;
      } else {
        // успех без входа в следующую точку — прыжок через стадии
        other += 1;
      }
    }
    return {
      key: `K${index}`,
      code: group[0].code,
      name: group.map((stage) => stage.name).join(" / "),
      sort: group[0].sort,
      entered: cohort.length,
      sum: cohort.reduce((sum, dealId) => sum + (Number(dealsById.get(dealId)?.amount) || 0), 0),
      reachedNext: reached,
      conversionPct: cohort.length ? (reached / cohort.length) * 100 : null,
      stillInProgress,
      lost,
      lostSum,
      other,
      medianDaysToNext: days.length ? median(days) : null,
      dealIds: cohort,
      reachedIds,
    };
  });

  const first = points[0];
  const firstDeals = first ? first.dealIds.map((id) => dealsById.get(id)).filter(Boolean) : [];
  return {
    stagesCount: work.length,
    points,
    totals: {
      createdInPeriod: first?.entered ?? 0,
      successFromCohort: firstDeals.filter((d) => d.stageSemanticId === "S").length,
      failFromCohort: firstDeals.filter((d) => d.stageSemanticId === "F").length,
      activeFromCohort: firstDeals.filter((d) => d.stageSemanticId === "P").length,
    },
  };
}

// ---- экран 09: регламент контроля ------------------------------------------

export function controlOverview(
  deals,
  {
    activityByDeal = new Map(),
    stageEnteredAt = new Map(),
    history = [],
    range,
    now = new Date(),
    activitiesAvailable = true,
    historyAvailable = true,
    stuckDays = 30,
    silentDays = 14,
  } = {},
) {
  const active = deals.filter((d) => d.stageSemanticId === "P");
  const signals = attentionSignals(active, { activityByDeal, stageEnteredAt, now, stuckDays, silentDays });
  const rules = signals.map((signal) => ({
    ...signal,
    available:
      signal.key === "no-owner" || signal.key === "stuck" ? true : activitiesAvailable,
    threshold: signal.key === "stuck" ? stuckDays : signal.key === "silent" ? silentDays : null,
  }));

  const movedIds = new Set(
    history.filter((row) => inRange(row.at, range.from, range.to)).map((row) => row.ownerId),
  );
  const noMovement = active.filter((deal) => !movedIds.has(deal.id));
  rules.push({
    key: "no-movement",
    title: "Без движения за период",
    hint: "У активной сделки не было ни одного перехода стадии в периоде",
    available: historyAvailable,
    count: noMovement.length,
    sum: noMovement.reduce((sum, deal) => sum + (Number(deal.amount) || 0), 0),
    dealIds: noMovement.map((deal) => deal.id),
    threshold: null,
  });

  const violated = new Set();
  for (const rule of rules) {
    if (!rule.available) continue;
    for (const id of rule.dealIds) violated.add(id);
  }
  const violatedSum = active
    .filter((deal) => violated.has(deal.id))
    .reduce((sum, deal) => sum + (Number(deal.amount) || 0), 0);

  const managerMap = new Map();
  for (const deal of active) {
    const key = deal.assignedById || 0;
    const row = managerMap.get(key) ?? {
      managerId: key,
      activeCount: 0,
      sum: 0,
      byRule: {},
      dealIds: new Set(),
    };
    row.activeCount += 1;
    row.sum += Number(deal.amount) || 0;
    for (const rule of rules) {
      if (!rule.available || !rule.dealIds.includes(deal.id)) continue;
      row.byRule[rule.key] = (row.byRule[rule.key] ?? 0) + 1;
      row.dealIds.add(deal.id);
    }
    managerMap.set(key, row);
  }

  return {
    rules,
    totals: {
      activeCount: active.length,
      activeSum: active.reduce((sum, deal) => sum + (Number(deal.amount) || 0), 0),
      violatedDeals: violated.size,
      violatedSum,
      compliancePct: active.length ? ((active.length - violated.size) / active.length) * 100 : null,
    },
    byManager: [...managerMap.values()]
      .map((row) => ({
        managerId: row.managerId,
        activeCount: row.activeCount,
        sum: row.sum,
        violatedDeals: row.dealIds.size,
        byRule: row.byRule,
      }))
      .sort((a, b) => b.violatedDeals - a.violatedDeals || b.sum - a.sum),
    thresholds: { stuckDays, silentDays, windowDays: 120 },
    historyAvailable,
    activitiesAvailable,
  };
}

// ---- экраны 06 и 07: разрез по менеджерам ---------------------------------

export function managerBreakdown(
  deals,
  {
    sales = [],
    prevSales = [],
    plans = [],
    range,
    now = new Date(),
    activityByDeal = new Map(),
    stageEnteredAt = new Map(),
    successEntryByDeal = new Map(),
    failEntryByDeal = new Map(),
  } = {},
) {
  const active = deals.filter((deal) => deal.stageSemanticId === "P");
  const outcomes = outcomesInPeriod(deals, range, successEntryByDeal, failEntryByDeal);
  const prevOutcomes = outcomesInPeriod(
    deals,
    { from: range.prevFrom, to: range.prevTo },
    successEntryByDeal,
    failEntryByDeal,
  );
  const activeById = new Map(active.map((deal) => [deal.assignedById, []]));
  for (const deal of active) {
    if (!activeById.has(deal.assignedById)) activeById.set(deal.assignedById, []);
    activeById.get(deal.assignedById).push(deal);
  }
  const salesById = new Map();
  for (const sale of sales) {
    if (!salesById.has(sale.assignedById)) salesById.set(sale.assignedById, []);
    salesById.get(sale.assignedById).push(sale);
  }
  const prevSalesById = new Map();
  for (const sale of prevSales) {
    if (!prevSalesById.has(sale.assignedById)) prevSalesById.set(sale.assignedById, []);
    prevSalesById.get(sale.assignedById).push(sale);
  }
  const dealById = new Map(deals.map((deal) => [deal.id, deal]));
  const outcomesByManager = new Map();
  for (const row of [...outcomes.success, ...outcomes.fail]) {
    const key = row.assignedById;
    const bucket = outcomesByManager.get(key) ?? { success: [], fail: [] };
    if (row.stageSemanticId === "S") bucket.success.push(row);
    else bucket.fail.push(row);
    outcomesByManager.set(key, bucket);
  }

  const ids = new Set([
    ...sales.map((sale) => sale.assignedById),
    ...prevSales.map((sale) => sale.assignedById),
    ...active.map((deal) => deal.assignedById),
    ...plans.filter((plan) => plan.scopeType === "MANAGER").map((plan) => Number(plan.scopeId)),
  ]);
  ids.delete(0);
  const totalRevenue = sales.reduce((sum, sale) => sum + (Number(sale.amount) || 0), 0);

  const managers = [...ids]
    .map((managerId) => {
      const managerSales = salesById.get(managerId) ?? [];
      const managerPrev = prevSalesById.get(managerId) ?? [];
      const summary = summarizeSales(managerSales);
      const prevSummary = summarizeSales(managerPrev);
      const managerDeals = activeById.get(managerId) ?? [];
      const managerOutcomes = outcomesByManager.get(managerId) ?? { success: [], fail: [] };
      const closed = managerOutcomes.success.length + managerOutcomes.fail.length;
      const signals = attentionSignals(managerDeals, { activityByDeal, stageEnteredAt, now });
      const signalCount = (key) => signals.find((row) => row.key === key)?.count ?? 0;
      const withNext = managerDeals.filter((deal) => {
        const next = toDate(activityByDeal.get(deal.id)?.nextAt);
        return next && next > now;
      }).length;
      const overdue = managerDeals.filter((deal) => {
        const next = toDate(activityByDeal.get(deal.id)?.nextAt);
        return next && next <= now;
      }).length;
      const withoutAnyActivity = managerDeals.filter((deal) => !activityByDeal.get(deal.id)).length;
      const ages = managerDeals
        .map((deal) => stageAgeDays(deal, stageEnteredAt, now))
        .filter((value) => value !== null);
      const planRevenue = budgetFact(plans, {
        metric: "REVENUE",
        scopeType: "MANAGER",
        scopeId: managerId,
        range,
      });
      const planCount = budgetFact(plans, {
        metric: "SUCCESS_DEALS_COUNT",
        scopeType: "MANAGER",
        scopeId: managerId,
        range,
      });
      return {
        managerId,
        revenue: summary.revenue,
        revenueDelta: comparePeriods(summary.revenue, prevSummary.revenue),
        count: summary.count,
        countDelta: comparePeriods(summary.count, prevSummary.count),
        avg: summary.avg,
        share: totalRevenue ? (summary.revenue / totalRevenue) * 100 : 0,
        plan: {
          revenue: planFact({ plan: planRevenue, fact: summary.revenue, range, now }),
          count: planFact({ plan: planCount, fact: summary.count, range, now }),
        },
        winRate: closed ? (managerOutcomes.success.length / closed) * 100 : null,
        outcomes: { success: managerOutcomes.success.length, fail: managerOutcomes.fail.length },
        active: {
          count: managerDeals.length,
          sum: managerDeals.reduce((sum, deal) => sum + (Number(deal.amount) || 0), 0),
          medianStageAge: ages.length ? median(ages) : null,
        },
        attention: {
          noNext: signalCount("no-next"),
          overdue: signalCount("overdue"),
          silent: signalCount("silent"),
          stuck: signalCount("stuck"),
          noOwner: signalCount("no-owner"),
        },
        discipline: {
          withNextPct: managerDeals.length ? (withNext / managerDeals.length) * 100 : null,
          overduePct: managerDeals.length ? (overdue / managerDeals.length) * 100 : null,
          withoutAnyActivity,
        },
      };
    })
    .sort((a, b) => b.revenue - a.revenue);

  const totals = {
    revenue: sales.reduce((sum, sale) => sum + (Number(sale.amount) || 0), 0),
    count: sales.length,
    avg: sales.length ? sales.reduce((sum, sale) => sum + (Number(sale.amount) || 0), 0) / sales.length : 0,
    activeCount: active.length,
    activeSum: active.reduce((sum, deal) => sum + (Number(deal.amount) || 0), 0),
  };
  totals.planRevenue = managers.reduce(
    (sum, row) => sum + (row.plan.revenue.hasPlan ? row.plan.revenue.plan : 0),
    0,
  );
  totals.planPct = totals.planRevenue ? (totals.revenue / totals.planRevenue) * 100 : null;
  const attentionIds = new Set(
    managers.flatMap((row) =>
      activeById
        .get(row.managerId)
        ?.filter((deal) => {
          const signal = attentionSignals([deal], { activityByDeal, stageEnteredAt, now });
          return signal.some((item) => item.dealIds.length > 0);
        })
        .map((deal) => deal.id) ?? [],
    ),
  );
  totals.attentionDeals = attentionIds.size;

  return {
    managers,
    totals,
    previous: {
      revenue: prevSales.reduce((sum, sale) => sum + (Number(sale.amount) || 0), 0),
      count: prevSales.length,
      avg: prevSales.length
        ? prevSales.reduce((sum, sale) => sum + (Number(sale.amount) || 0), 0) / prevSales.length
        : 0,
    },
  };
}

// ---- экран 08: активность --------------------------------------------------

export const ACTIVITY_TYPES = [
  { typeId: 1, label: "Встреча" },
  { typeId: 2, label: "Звонок" },
  { typeId: 3, label: "Задача" },
  { typeId: 4, label: "Письмо" },
  { typeId: 6, label: "Документ" },
];

const activityTypeLabel = (typeId) =>
  ACTIVITY_TYPES.find((row) => row.typeId === Number(typeId))?.label ?? "Прочее";

function activityBuckets(range) {
  const spanDays = Math.max(1, Math.round((range.to - range.from) / DAY_MS));
  const grain = spanDays <= 45 ? "day" : spanDays <= 150 ? "week" : "month";
  const keyOf = (date) => {
    const d = new Date(date.getTime());
    if (grain === "day") return isoDay(d);
    if (grain === "week") {
      const dow = (d.getDay() + 6) % 7;
      return isoDay(shiftDays(startOfDay(d), -dow));
    }
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  };
  const buckets = new Map();
  const cursor = startOfDay(range.from);
  const last = startOfDay(range.to);
  while (cursor <= last) {
    const key = keyOf(cursor);
    buckets.set(key, {
      key,
      at: new Date(cursor),
      label:
        grain === "month"
          ? cursor.toLocaleDateString("ru-RU", { month: "short" })
          : cursor.toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" }),
      completed: 0,
      planned: 0,
      overdue: 0,
    });
    if (grain === "month") cursor.setMonth(cursor.getMonth() + 1, 1);
    else cursor.setDate(cursor.getDate() + 1);
  }
  return { buckets, keyOf };
}

export function activityStats(
  activities,
  deals,
  range,
  { managerOfDeal = () => null, now = new Date(), windowDays = 120 } = {},
) {
  const dealById = new Map(deals.map((deal) => [deal.id, deal]));
  const rows = activities.filter((act) => dealById.has(act.ownerId));
  const { buckets, keyOf } = activityBuckets(range);
  const typeMap = new Map();
  const managerMap = new Map();
  const perDeal = new Map();
  let completed = 0;
  let planned = 0;
  let overdue = 0;

  for (const act of rows) {
    const deal = dealById.get(act.ownerId);
    const managerId = managerOfDeal(deal);
    const type = typeMap.get(Number(act.typeId)) ?? {
      key: `type-${act.typeId}`,
      typeId: Number(act.typeId),
      label: activityTypeLabel(act.typeId),
      completed: 0,
      planned: 0,
      overdue: 0,
    };
    const manager = managerMap.get(managerId) ?? {
      managerId,
      completed: 0,
      planned: 0,
      overdue: 0,
      deals: new Set(),
    };
    const bucketList = perDeal.get(act.ownerId) ?? [];
    bucketList.push(act);
    perDeal.set(act.ownerId, bucketList);

    if (act.completed) {
      const when = toDate(act.endTime) ?? toDate(act.createdAt);
      if (when && inRange(when, range.from, range.to)) {
        completed += 1;
        type.completed += 1;
        manager.completed += 1;
        manager.deals.add(act.ownerId);
        const bucket = buckets.get(keyOf(when));
        if (bucket) bucket.completed += 1;
      }
    } else {
      const deadline = toDate(act.deadline);
      if (!deadline) {
        // без дедлайна дело нельзя назвать ни плановым, ни просроченным
      } else if (deadline > now) {
        planned += 1;
        type.planned += 1;
        manager.planned += 1;
        manager.deals.add(act.ownerId);
        const bucket = buckets.get(keyOf(deadline));
        if (bucket) bucket.planned += 1;
      } else {
        overdue += 1;
        type.overdue += 1;
        manager.overdue += 1;
        manager.deals.add(act.ownerId);
        const bucket = buckets.get(keyOf(deadline));
        if (bucket) bucket.overdue += 1;
      }
    }
    typeMap.set(Number(act.typeId), type);
    managerMap.set(managerId, manager);
  }

  const totalActions = completed + planned + overdue;
  const types = [...typeMap.values()]
    .map((row) => ({
      ...row,
      total: row.completed + row.planned + row.overdue,
      share: totalActions ? ((row.completed + row.planned + row.overdue) / totalActions) * 100 : 0,
    }))
    .sort((a, b) => b.total - a.total);

  const active = deals.filter((deal) => deal.stageSemanticId === "P");
  const withNext = active.filter((deal) => {
    const list = perDeal.get(deal.id) ?? [];
    return list.some((act) => !act.completed && toDate(act.deadline) > now);
  }).length;
  const withoutAnyActivity = active.filter((deal) => !perDeal.has(deal.id)).length;
  const touchedDeals = new Set(
    rows
      .filter((act) => {
        if (!act.completed) return false;
        const when = toDate(act.endTime) ?? toDate(act.createdAt);
        return when && inRange(when, range.from, range.to);
      })
      .map((act) => act.ownerId),
  );

  return {
    kpi: {
      completed,
      planned,
      overdue,
      dealsTouched: touchedDeals.size,
      coveragePct: active.length ? (withNext / active.length) * 100 : null,
    },
    types,
    managers: [...managerMap.values()]
      .map((row) => ({
        managerId: row.managerId,
        completed: row.completed,
        planned: row.planned,
        overdue: row.overdue,
        deals: row.deals.size,
        coveragePct: active.length
          ? (active.filter(
              (deal) =>
                managerOfDeal(deal) === row.managerId &&
                (perDeal.get(deal.id) ?? []).some(
                  (act) => !act.completed && toDate(act.deadline) > now,
                ),
            ).length /
              Math.max(
                1,
                active.filter((deal) => managerOfDeal(deal) === row.managerId).length,
              )) *
            100
          : null,
      }))
      .sort((a, b) => b.completed - a.completed),
    dynamics: [...buckets.values()],
    coverage: {
      activeDeals: active.length,
      withNext,
      withoutAnyActivity,
      avgCompletedPerDeal: active.length ? completed / active.length : null,
    },
    windowDays,
  };
}

// ---- экран 10: потери ------------------------------------------------------

const CYCLE_BUCKETS = [
  { key: "0-7", label: "0–7 дней", from: 0, to: 7 },
  { key: "8-14", label: "8–14", from: 8, to: 14 },
  { key: "15-30", label: "15–30", from: 15, to: 30 },
  { key: "31-90", label: "31–90", from: 31, to: 90 },
  { key: "91+", label: "91+", from: 91, to: Infinity },
];

export function lossBreakdown(
  deals,
  history,
  range,
  {
    successEntryByDeal = new Map(),
    failEntryByDeal = new Map(),
    firstWorkEntry = new Map(),
    stages = [],
    prevRange,
    now = new Date(),
  } = {},
) {
  const outcomes = outcomesInPeriod(deals, range, successEntryByDeal, failEntryByDeal);
  const prev = prevRange
    ? outcomesInPeriod(deals, prevRange, successEntryByDeal, failEntryByDeal)
    : { success: [], fail: [] };
  const dealById = new Map(deals.map((deal) => [deal.id, deal]));
  const stageByKey = new Map(stages.map((stage) => [`${stage.categoryId}:${stage.code}`, stage]));
  // История стадий может прийти без categoryId (прокси отдаёт 0 или пусто).
  // Поэтому стадия ищется сначала по паре «воронка:код», затем по коду сделки,
  // и только потом по одному коду — иначе все потери становятся «неизвестными».
  const stageFor = (row, deal) =>
    stageByKey.get(`${row.categoryId}:${row.stageId}`) ??
    stageByKey.get(`${deal?.categoryId}:${row.stageId}`) ??
    stages.find((stage) => stage.code === row.stageId) ??
    null;
  const historyByDeal = new Map();
  for (const row of history) {
    if (!historyByDeal.has(row.ownerId)) historyByDeal.set(row.ownerId, []);
    historyByDeal.get(row.ownerId).push(row);
  }

  const lost = outcomes.fail.map((deal) => {
    const failAt = toDate(deal.at) ?? toDate(deal.closedAt);
    const rows = (historyByDeal.get(deal.id) ?? [])
      .filter((row) => {
        if (!failAt || row.at > failAt) return false;
        return stageFor(row, deal)?.semantic === "P";
      })
      .sort((a, b) => a.at - b.at);
    const last = rows[rows.length - 1] ?? null;
    const stage = last ? stageFor(last, deal) : null;
    const start = toDate(firstWorkEntry.get(deal.id)) ?? toDate(deal.createdAt);
    const cycleDays = start && failAt ? Math.max(0, Math.round((failAt - start) / DAY_MS)) : null;
    return {
      ...deal,
      failAt,
      lossStageCode: stage?.code ?? null,
      lossStageName: stage?.name ?? null,
      cycleDays,
    };
  });

  const sumOf = (rows) => rows.reduce((sum, deal) => sum + (Number(deal.amount) || 0), 0);
  const groupBy = (keyOf, labelOf = () => "") => {
    const map = new Map();
    for (const deal of lost) {
      const key = keyOf(deal);
      const row = map.get(key) ?? { key, label: labelOf(deal), count: 0, sum: 0, deals: [] };
      row.count += 1;
      row.sum += Number(deal.amount) || 0;
      row.deals.push(deal);
      map.set(key, row);
    }
    const total = sumOf(lost);
    return [...map.values()]
      .map((row) => ({ ...row, share: total ? (row.sum / total) * 100 : 0 }))
      .sort((a, b) => b.sum - a.sum);
  };

  const byManager = groupBy((deal) => deal.assignedById, (deal) => deal.assignedById);
  const managerOutcomes = new Map();
  for (const row of [...outcomes.success, ...outcomes.fail]) {
    const bucket = managerOutcomes.get(row.assignedById) ?? { success: 0, fail: 0 };
    if (row.stageSemanticId === "S") bucket.success += 1;
    else bucket.fail += 1;
    managerOutcomes.set(row.assignedById, bucket);
  }
  for (const row of byManager) {
    const bucket = managerOutcomes.get(row.key) ?? { success: 0, fail: 0 };
    const closed = bucket.success + bucket.fail;
    row.lossRate = closed ? (bucket.fail / closed) * 100 : null;
  }

  const sized = SIZE_BUCKETS.map((bucket) => {
    const rows = lost.filter((deal) => {
      const amount = Number(deal.amount) || 0;
      return amount >= bucket.from && amount < bucket.to;
    });
    return { key: bucket.key, label: bucket.label, count: rows.length, sum: sumOf(rows) };
  });
  const cycles = CYCLE_BUCKETS.map((bucket) => {
    const rows = lost.filter(
      (deal) => deal.cycleDays !== null && deal.cycleDays >= bucket.from && deal.cycleDays <= bucket.to,
    );
    return { key: bucket.key, label: bucket.label, count: rows.length, sum: sumOf(rows) };
  });
  const unknown = lost.filter((deal) => !deal.lossStageCode);
  const closed = outcomes.success.length + outcomes.fail.length;
  const cycleValues = lost.map((deal) => deal.cycleDays).filter((value) => value !== null);

  return {
    kpi: {
      lostCount: lost.length,
      lostSum: sumOf(lost),
      lostDelta: comparePeriods(sumOf(lost), sumOf(prev.fail)),
      lossRate: closed ? (outcomes.fail.length / closed) * 100 : null,
      avgLost: lost.length ? sumOf(lost) / lost.length : 0,
      medianLost: lost.length ? median(lost.map((deal) => Number(deal.amount) || 0)) : 0,
      medianCycleDays: cycleValues.length ? median(cycleValues) : null,
      reasonAvailable: false,
    },
    byStage: groupBy(
      (deal) => deal.lossStageCode ?? "unknown",
      (deal) => deal.lossStageName ?? "Стадия неизвестна",
    ).map((row) => ({
      code: row.key,
      name: row.label,
      count: row.count,
      sum: row.sum,
      share: row.share,
      medianDaysOnStage: median(
        row.deals
          .map((deal) => {
            const rows = historyByDeal.get(deal.id)?.filter(
              (item) => item.stageId === deal.lossStageCode,
            ) ?? [];
            const enter = rows.length ? toDate(rows[rows.length - 1].at) : null;
            return enter && deal.failAt ? (deal.failAt - enter) / DAY_MS : null;
          })
          .filter((value) => value !== null),
      ),
      dealIds: row.deals.map((deal) => deal.id),
    })),
    byManager: byManager.map((row) => ({
      managerId: row.key,
      count: row.count,
      sum: row.sum,
      share: row.share,
      lossRate: row.lossRate,
      dealIds: row.deals.map((deal) => deal.id),
    })),
    byFunnel: groupBy((deal) => deal.categoryId, (deal) => `Воронка ${deal.categoryId}`).map((row) => ({
      categoryId: row.key,
      count: row.count,
      sum: row.sum,
      share: row.share,
    })),
    bySize: sized,
    byCycle: cycles,
    topLost: [...lost].sort((a, b) => (Number(b.amount) || 0) - (Number(a.amount) || 0)).slice(0, 20),
    stageUnknown: { count: unknown.length, sum: sumOf(unknown) },
    prevLostSum: sumOf(prev.fail),
    reasonAvailable: false,
  };
}

// ---- экран 11: прогноз -----------------------------------------------------

// Вероятность стадии — историческая: доля успехов среди закрытых сделок,
// которые проходили через эту стадию. Если закрытых примеров нет — линейная
// шкала по порядку стадий. Так прогноз не выдумывает вероятность из воздуха,
// но и не ломается на новой воронке без истории.
export function forecastReport(deals, stages, history, { categoryId = null, now = new Date() } = {}) {
  const work = workingStages(stages, categoryId);
  const stageByCode = new Map(work.map((stage) => [stage.code, stage]));
  const indexByCode = new Map(work.map((stage, index) => [stage.code, index]));
  const dealById = new Map(deals.map((deal) => [deal.id, deal]));
  const empty = {
    probabilities: [],
    byStage: [],
    byManager: [],
    forecast: { weighted: 0, expectedCount: 0, pessimistic: 0, optimistic: 0, deals: 0, sum: 0 },
    topDeals: [],
  };
  if (!work.length) return empty;

  const sequences = new Map();
  for (const row of history) {
    if (!dealById.has(row.ownerId)) continue;
    const stage = stageByCode.get(row.stageId) ?? stages.find((item) => item.code === row.stageId);
    if (!stage) continue;
    if (!sequences.has(row.ownerId)) sequences.set(row.ownerId, new Set());
    sequences.get(row.ownerId).add(stage.code);
  }

  const sample = new Map();
  for (const [dealId, codes] of sequences) {
    const deal = dealById.get(dealId);
    if (!deal || !["S", "F"].includes(deal.stageSemanticId)) continue;
    for (const code of codes) {
      const row = sample.get(code) ?? { success: 0, fail: 0 };
      if (deal.stageSemanticId === "S") row.success += 1;
      else row.fail += 1;
      sample.set(code, row);
    }
  }

  const probabilities = work.map((stage, index) => {
    const row = sample.get(stage.code) ?? { success: 0, fail: 0 };
    const closed = row.success + row.fail;
    const linear = (index + 1) / (work.length + 1);
    const probability = closed ? row.success / closed : linear;
    return {
      code: stage.code,
      name: stage.name,
      sort: stage.sort,
      probability: probability * 100,
      source: closed ? "history" : "linear",
      sample: closed,
    };
  });
  const byCode = new Map(probabilities.map((row) => [row.code, row]));

  const active = deals.filter(
    (deal) =>
      deal.stageSemanticId === "P" &&
      (categoryId === null || deal.categoryId === categoryId) &&
      indexByCode.has(deal.stageId),
  );
  const staged = new Map();
  const managers = new Map();
  const scored = [];
  let weighted = 0;
  let expectedCount = 0;
  let totalSum = 0;
  for (const deal of active) {
    const probability = (byCode.get(deal.stageId)?.probability ?? 0) / 100;
    const amount = Number(deal.amount) || 0;
    const contribution = amount * probability;
    weighted += contribution;
    expectedCount += probability;
    totalSum += amount;
    scored.push({ ...deal, probability: probability * 100, weighted: contribution });

    const stageRow = staged.get(deal.stageId) ?? {
      code: deal.stageId,
      name: byCode.get(deal.stageId)?.name ?? deal.stageId,
      count: 0,
      sum: 0,
      weighted: 0,
      probability: probability * 100,
      source: byCode.get(deal.stageId)?.source ?? "linear",
    };
    stageRow.count += 1;
    stageRow.sum += amount;
    stageRow.weighted += contribution;
    staged.set(deal.stageId, stageRow);

    const managerRow = managers.get(deal.assignedById) ?? {
      managerId: deal.assignedById,
      count: 0,
      sum: 0,
      weighted: 0,
    };
    managerRow.count += 1;
    managerRow.sum += amount;
    managerRow.weighted += contribution;
    managers.set(deal.assignedById, managerRow);
  }

  return {
    probabilities,
    byStage: [...staged.values()]
      .map((row) => ({
        ...row,
        weighted: Math.round(row.weighted),
        share: totalSum ? (row.sum / totalSum) * 100 : 0,
      }))
      .sort((a, b) => b.weighted - a.weighted),
    byManager: [...managers.values()]
      .map((row) => ({ ...row, weighted: Math.round(row.weighted) }))
      .sort((a, b) => b.weighted - a.weighted),
    forecast: {
      weighted: Math.round(weighted),
      expectedCount: Math.round(expectedCount * 10) / 10,
      pessimistic: Math.round(weighted * 0.8),
      optimistic: Math.round(Math.min(totalSum, weighted * 1.2)),
      deals: active.length,
      sum: totalSum,
    },
    topDeals: scored
      .sort((a, b) => b.weighted - a.weighted)
      .slice(0, 20)
      .map((deal) => ({ ...deal, weighted: Math.round(deal.weighted) })),
  };
}

// ---- экран 12: клиенты -----------------------------------------------------

export function clientReport(
  deals,
  range,
  { successEntryByDeal = new Map(), companyById = new Map(), now = new Date() } = {},
) {
  const sales = deals
    .filter((deal) => deal.stageSemanticId === "S")
    .map((deal) => ({ ...deal, saleDate: saleDateOf(deal, successEntryByDeal) }))
    .filter((deal) => deal.saleDate);
  const period = sales.filter((deal) => inRange(deal.saleDate, range.from, range.to));
  const lifetime = new Map();
  for (const sale of sales) {
    if (!sale.companyId) continue;
    const row = lifetime.get(sale.companyId) ?? { count: 0, revenue: 0, first: null, last: null, sales: [] };
    row.count += 1;
    row.revenue += Number(sale.amount) || 0;
    if (!row.first || sale.saleDate < row.first) row.first = sale.saleDate;
    if (!row.last || sale.saleDate > row.last) row.last = sale.saleDate;
    row.sales.push(sale);
    lifetime.set(sale.companyId, row);
  }

  const periodByCompany = new Map();
  for (const sale of period) {
    if (!sale.companyId) continue;
    const row = periodByCompany.get(sale.companyId) ?? { revenue: 0, count: 0, dealIds: [] };
    row.revenue += Number(sale.amount) || 0;
    row.count += 1;
    row.dealIds.push(sale.id);
    periodByCompany.set(sale.companyId, row);
  }

  const revenue = [...periodByCompany.values()].reduce((sum, row) => sum + row.revenue, 0);
  const sorted = [...periodByCompany.entries()]
    .map(([companyId, row]) => {
      const all = lifetime.get(companyId) ?? { count: row.count, first: null, last: null };
      return {
        companyId,
        company: companyById.get(companyId) || `Компания ${companyId}`,
        revenue: row.revenue,
        count: row.count,
        avg: row.count ? row.revenue / row.count : 0,
        share: revenue ? (row.revenue / revenue) * 100 : 0,
        firstSale: all.first ? all.first.toISOString() : null,
        lastSale: all.last ? all.last.toISOString() : null,
        lifetimeCount: all.count,
        repeat: all.count >= 2,
        dealIds: row.dealIds,
      };
    })
    .sort((a, b) => b.revenue - a.revenue);

  const share = (n) =>
    revenue > 0
      ? (sorted.slice(0, n).reduce((sum, row) => sum + row.revenue, 0) / revenue) * 100
      : 0;
  const repeatRevenue = sorted.filter((row) => row.repeat).reduce((sum, row) => sum + row.revenue, 0);
  const withoutCompany = period.filter((deal) => !deal.companyId);
  const newClients = sorted.filter((row) => row.firstSale && new Date(row.firstSale) >= range.from).length;
  const returning = sorted.filter((row) => row.firstSale && new Date(row.firstSale) < range.from).length;

  return {
    kpi: {
      revenue,
      count: period.length,
      clients: sorted.length,
      avgPerClient: sorted.length ? revenue / sorted.length : 0,
      repeatClients: sorted.filter((row) => row.repeat).length,
      repeatRevenueShare: revenue ? (repeatRevenue / revenue) * 100 : 0,
      newClients,
      returningClients: returning,
      topShare: { top1: share(1), top3: share(3), top5: share(5) },
      concentrated: sorted.length >= 3 && (share(3) >= 70 || share(1) >= 45),
      withoutCompany: {
        count: withoutCompany.length,
        sum: withoutCompany.reduce((sum, deal) => sum + (Number(deal.amount) || 0), 0),
      },
    },
    byCompany: sorted,
    topClients: sorted.slice(0, 12),
    clients: sorted.length,
    windowSales: sales.length,
    reasonAvailable: false,
  };
}

// Последние сделки: свежие по дате создания, при равенстве — по id.
// Сделки без даты создания уходят в конец. Исходный массив не меняется.
export function recentDeals(deals, { limit = 20 } = {}) {
  const rows = Array.isArray(deals) ? deals : [];
  const time = (deal) => {
    if (!deal?.createdAt) return 0;
    const value = new Date(deal.createdAt).getTime();
    return Number.isFinite(value) ? value : 0;
  };
  return [...rows]
    .sort((a, b) => {
      const diff = time(b) - time(a);
      if (diff !== 0) return diff;
      return (Number(b?.id) || 0) - (Number(a?.id) || 0);
    })
    .slice(0, Math.max(0, Number(limit) || 0));
}

export { isoDay as isoDayOf, startOfDay, endOfDay, shiftDays };
