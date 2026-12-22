import test from "node:test";
import assert from "node:assert/strict";

import {
  conversionCohorts,
  controlOverview,
  managerBreakdown,
  activityStats,
  lossBreakdown,
  forecastReport,
  clientReport,
  periodRange,
} from "../lib/analytics.js";

const DAY = 86_400_000;
const at = (iso) => new Date(iso);

const stages = [
  { code: "NEW", name: "Новая", sort: 10, semantic: "P", categoryId: 0 },
  { code: "WORK", name: "В работе", sort: 20, semantic: "P", categoryId: 0 },
  { code: "WAIT", name: "Ждём", sort: 30, semantic: "P", categoryId: 0 },
  { code: "WON", name: "Успех", sort: 100, semantic: "S", categoryId: 0 },
  { code: "LOSE", name: "Отказ", sort: 110, semantic: "F", categoryId: 0 },
];

const deal = (id, semantic, amount = 100_000, assignedById = 1) => ({
  id,
  title: `Сделка ${id}`,
  categoryId: 0,
  stageId: semantic === "S" ? "WON" : semantic === "F" ? "LOSE" : "NEW",
  stageSemanticId: semantic,
  amount,
  currency: "RUB",
  assignedById,
  companyId: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  closedAt: null,
  updatedAt: "2026-01-01T00:00:00.000Z",
});

const hist = (ownerId, stageId, iso) => ({ ownerId, stageId, categoryId: 0, semantic: "", at: at(iso) });

test("conversionCohorts: когорта входит в K0 и доходит до следующей точки", () => {
  const deals = new Map([
    [1, deal(1, "S")],
    [2, deal(2, "F")],
    [3, deal(3, "P")],
  ]);
  const history = [
    hist(1, "NEW", "2026-01-02T00:00:00.000Z"),
    hist(1, "WORK", "2026-01-05T00:00:00.000Z"),
    hist(1, "WON", "2026-01-10T00:00:00.000Z"),
    hist(2, "NEW", "2026-01-03T00:00:00.000Z"),
    hist(2, "LOSE", "2026-01-06T00:00:00.000Z"),
    hist(3, "NEW", "2026-02-01T00:00:00.000Z"),
  ];
  const range = {
    from: at("2026-01-01T00:00:00.000Z"),
    to: at("2026-01-31T23:59:59.999Z"),
  };
  const result = conversionCohorts(history, stages, deals, range, { categoryId: 0 });

  assert.equal(result.points.length, 3);
  const k0 = result.points[0];
  assert.equal(k0.entered, 2);
  assert.equal(k0.reachedNext, 1);
  assert.equal(k0.lost, 1);
  assert.equal(k0.conversionPct, 50);
  assert.equal(Math.round(k0.medianDaysToNext), 3);

  const k1 = result.points[1];
  assert.equal(k1.entered, 1);
  assert.equal(k1.reachedNext, 1);
  assert.equal(k1.conversionPct, 100);

  assert.equal(result.totals.createdInPeriod, 2);
  assert.equal(result.totals.successFromCohort, 1);
  assert.equal(result.totals.failFromCohort, 1);
});

test("conversionCohorts: без рабочих стадий точек нет", () => {
  const result = conversionCohorts([], stages.filter((s) => s.semantic !== "P"), new Map(), {
    from: at("2026-01-01T00:00:00.000Z"),
    to: at("2026-01-31T23:59:59.999Z"),
  }, { categoryId: 0 });
  assert.equal(result.points.length, 0);
  assert.equal(result.stagesCount, 0);
});

test("controlOverview: считает уникальные проблемные сделки, а не сумму сигналов", () => {
  const deals = [
    { ...deal(1, "P"), assignedById: 7, stageId: "NEW" },
    { ...deal(2, "P"), assignedById: 7, stageId: "WORK" },
    { ...deal(3, "P", 100_000, 0), stageId: "NEW" },
  ];
  const now = at("2026-03-01T00:00:00.000Z");
  const result = controlOverview(deals, {
    activityByDeal: new Map(),
    stageEnteredAt: new Map([
      [1, "2026-01-01T00:00:00.000Z"],
      [2, "2026-02-25T00:00:00.000Z"],
      [3, "2026-02-25T00:00:00.000Z"],
    ]),
    history: [],
    range: { from: at("2026-02-01T00:00:00.000Z"), to: now },
    now,
    activitiesAvailable: false,
    historyAvailable: true,
  });

  const rule = (key) => result.rules.find((r) => r.key === key);
  assert.equal(rule("no-owner").count, 1);
  assert.equal(rule("stuck").count, 1);
  assert.equal(rule("no-movement").count, 3);
  assert.equal(rule("no-next").available, false);
  assert.equal(result.totals.activeCount, 3);
  assert.equal(result.totals.violatedDeals, 3);
  assert.equal(result.totals.compliancePct, 0);
});

test("managerBreakdown: продажи, план и дисциплина по каждому менеджеру", () => {
  const deals = [
    { ...deal(1, "S", 100_000, 1), stageId: "WON" },
    { ...deal(2, "S", 300_000, 2), stageId: "WON" },
    { ...deal(3, "P", 50_000, 1), stageId: "WORK" },
  ];
  const now = at("2026-03-01T00:00:00.000Z");
  const range = { from: at("2026-02-01T00:00:00.000Z"), to: now };
  const sales = deals.filter((d) => d.stageSemanticId === "S").map((d) => ({ ...d, saleDate: at("2026-02-10T00:00:00.000Z") }));
  const result = managerBreakdown(deals, {
    sales,
    prevSales: [],
    plans: [
      {
        id: 1, metric: "REVENUE", scopeType: "MANAGER", scopeId: "1",
        status: "ACTIVE", periodFrom: "2026-02-01", periodTo: "2026-02-28", target: 200_000,
      },
    ],
    range,
    now,
    activityByDeal: new Map(),
    stageEnteredAt: new Map([[3, "2026-02-20T00:00:00.000Z"]]),
    successEntryByDeal: new Map([[1, "2026-02-10T00:00:00.000Z"], [2, "2026-02-10T00:00:00.000Z"]]),
    failEntryByDeal: new Map(),
  });

  assert.equal(result.managers.length, 2);
  const first = result.managers.find((m) => m.managerId === 1);
  assert.equal(first.revenue, 100_000);
  assert.equal(first.count, 1);
  assert.equal(first.active.count, 1);
  assert.equal(first.plan.revenue.hasPlan, true);
  assert.equal(first.discipline.withNextPct, 0);
  assert.equal(result.totals.revenue, 400_000);
});

test("activityStats: завершённые, плановые, просроченные и покрытие портфеля", () => {
  const deals = [
    { ...deal(1, "P"), stageId: "WORK" },
    { ...deal(2, "P"), stageId: "NEW" },
  ];
  const activities = [
    { id: 1, ownerId: 1, typeId: 2, completed: true, createdAt: "2026-02-01T00:00:00.000Z", endTime: "2026-02-03T00:00:00.000Z", deadline: null, subject: "Звонок" },
    { id: 2, ownerId: 1, typeId: 1, completed: false, createdAt: "2026-02-04T00:00:00.000Z", endTime: null, deadline: "2026-03-05T00:00:00.000Z", subject: "Встреча" },
    { id: 3, ownerId: 2, typeId: 4, completed: false, createdAt: "2026-02-04T00:00:00.000Z", endTime: null, deadline: "2026-02-20T00:00:00.000Z", subject: "Письмо" },
  ];
  const now = at("2026-03-01T00:00:00.000Z");
  const result = activityStats(activities, deals, {
    from: at("2026-02-01T00:00:00.000Z"),
    to: now,
  }, { managerOfDeal: () => 1, now });

  assert.equal(result.kpi.completed, 1);
  assert.equal(result.kpi.planned, 1);
  assert.equal(result.kpi.overdue, 1);
  assert.equal(result.coverage.activeDeals, 2);
  assert.equal(result.coverage.withNext, 1);
  assert.equal(result.types.find((t) => t.typeId === 2).completed, 1);
});

test("lossBreakdown: стадия потери, цикл и доля отказов", () => {
  const deals = [
    { ...deal(1, "F", 200_000, 1), closedAt: "2026-02-15T00:00:00.000Z" },
    { ...deal(2, "S", 400_000, 1), stageId: "WON", closedAt: "2026-02-20T00:00:00.000Z" },
  ];
  const history = [
    hist(1, "NEW", "2026-01-05T00:00:00.000Z"),
    hist(1, "WORK", "2026-01-10T00:00:00.000Z"),
    hist(1, "LOSE", "2026-02-15T00:00:00.000Z"),
    hist(2, "NEW", "2026-01-06T00:00:00.000Z"),
    hist(2, "WON", "2026-02-20T00:00:00.000Z"),
  ];
  const now = at("2026-03-01T00:00:00.000Z");
  const result = lossBreakdown(deals, history, {
    from: at("2026-02-01T00:00:00.000Z"),
    to: now,
  }, {
    successEntryByDeal: new Map([[2, "2026-02-20T00:00:00.000Z"]]),
    failEntryByDeal: new Map([[1, "2026-02-15T00:00:00.000Z"]]),
    firstWorkEntry: new Map([[1, "2026-01-05T00:00:00.000Z"], [2, "2026-01-06T00:00:00.000Z"]]),
    stages,
    prevRange: { from: at("2026-01-01T00:00:00.000Z"), to: at("2026-01-31T23:59:59.999Z") },
    now,
  });

  assert.equal(result.kpi.lostCount, 1);
  assert.equal(result.kpi.lostSum, 200_000);
  assert.equal(result.kpi.lossRate, 50);
  assert.equal(result.byStage[0].code, "WORK");
  assert.equal(result.byStage[0].count, 1);
  assert.equal(result.kpi.medianCycleDays, 41);
});

test("periodRange: предыдущий период той же длины", () => {
  const range = periodRange("custom", at("2026-03-10T12:00:00.000Z"), "2026-03-01", "2026-03-10");
  // Даты периода считаются в локальной зоне, поэтому проверяем подпись, а не UTC.
  assert.equal(range.label, "01.03.2026 — 10.03.2026");
  assert.equal(
    `${range.prevFrom.toLocaleDateString("ru-RU")} — ${range.prevTo.toLocaleDateString("ru-RU")}`,
    "19.02.2026 — 28.02.2026",
  );
});

test("forecastReport: историческая вероятность стадии и линейный фолбэк", () => {
  const deals = [
    { ...deal(1, "P", 100_000, 1), stageId: "WORK" },
    { ...deal(2, "P", 200_000, 1), stageId: "NEW" },
    { ...deal(3, "S", 50_000, 1), stageId: "WON", closedAt: "2026-01-10T00:00:00.000Z" },
    { ...deal(4, "F", 50_000, 1), stageId: "LOSE", closedAt: "2026-01-06T00:00:00.000Z" },
    { ...deal(5, "F", 50_000, 1), stageId: "LOSE", closedAt: "2026-01-05T00:00:00.000Z" },
  ];
  const history = [
    hist(1, "NEW", "2026-01-01T00:00:00.000Z"),
    hist(1, "WORK", "2026-01-07T00:00:00.000Z"),
    hist(2, "NEW", "2026-01-08T00:00:00.000Z"),
    hist(3, "NEW", "2026-01-02T00:00:00.000Z"),
    hist(3, "WORK", "2026-01-05T00:00:00.000Z"),
    hist(3, "WON", "2026-01-10T00:00:00.000Z"),
    hist(4, "NEW", "2026-01-03T00:00:00.000Z"),
    hist(4, "LOSE", "2026-01-06T00:00:00.000Z"),
    hist(5, "NEW", "2026-01-04T00:00:00.000Z"),
    hist(5, "LOSE", "2026-01-05T00:00:00.000Z"),
  ];
  const result = forecastReport(deals, stages, history, {
    categoryId: 0,
    now: at("2026-03-01T00:00:00.000Z"),
  });
  const probability = (code) => result.probabilities.find((row) => row.code === code);

  assert.equal(Math.round(probability("NEW").probability), 33);
  assert.equal(probability("NEW").source, "history");
  assert.equal(Math.round(probability("WORK").probability), 100);
  assert.equal(probability("WAIT").source, "linear");
  assert.equal(Math.round(probability("WAIT").probability), 75);

  assert.equal(result.forecast.weighted, 166_667);
  assert.equal(result.forecast.pessimistic, 133_333);
  assert.equal(result.forecast.optimistic, 200_000);
  assert.equal(result.forecast.expectedCount, 1.3);
  assert.equal(result.byStage.find((row) => row.code === "WORK").weighted, 100_000);
});

test("forecastReport: без истории вероятности линейные", () => {
  const deals = [{ ...deal(1, "P", 100_000, 1), stageId: "WAIT" }];
  const result = forecastReport(deals, stages, [], { categoryId: 0 });
  assert.equal(result.probabilities.every((row) => row.source === "linear"), true);
  assert.equal(Math.round(result.probabilities.find((row) => row.code === "WAIT").probability), 75);
  assert.equal(result.forecast.weighted, 75_000);
});

test("clientReport: повторные, новые и концентрация по компаниям", () => {
  const deals = [
    { ...deal(1, "S", 100_000, 1), stageId: "WON", companyId: 10, closedAt: "2026-01-10T00:00:00.000Z" },
    { ...deal(2, "S", 100_000, 1), stageId: "WON", companyId: 10, closedAt: "2026-02-10T00:00:00.000Z" },
    { ...deal(3, "S", 100_000, 1), stageId: "WON", companyId: 20, closedAt: "2026-02-15T00:00:00.000Z" },
    { ...deal(4, "S", 50_000, 1), stageId: "WON", companyId: null, closedAt: "2026-02-16T00:00:00.000Z" },
  ];
  const range = { from: at("2026-02-01T00:00:00.000Z"), to: at("2026-02-28T23:59:59.999Z") };
  const result = clientReport(deals, range, {
    successEntryByDeal: new Map([
      [1, "2026-01-10T00:00:00.000Z"],
      [2, "2026-02-10T00:00:00.000Z"],
      [3, "2026-02-15T00:00:00.000Z"],
      [4, "2026-02-16T00:00:00.000Z"],
    ]),
    companyById: new Map([[10, "Альфа"], [20, "Бета"]]),
  });

  assert.equal(result.kpi.clients, 2);
  assert.equal(result.kpi.repeatClients, 1);
  assert.equal(result.kpi.repeatRevenueShare, 50);
  assert.equal(result.kpi.newClients, 1);
  assert.equal(result.kpi.returningClients, 1);
  assert.equal(result.kpi.withoutCompany.count, 1);
  assert.equal(result.byCompany.length, 2);
  assert.equal(Math.round(result.kpi.topShare.top1), 50);
});
