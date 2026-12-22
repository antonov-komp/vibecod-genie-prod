import test from "node:test";
import assert from "node:assert/strict";
import {
  periodRange,
  workdaysBetween,
  workdayKeysBetween,
  median,
  summarizeSales,
  salesInPeriod,
  comparePeriods,
  sizeDistribution,
  dynamics,
  stageMovement,
  attentionSignals,
  planFact,
  pfaTrajectory,
  potentialDeals,
  budgetFact,
  funnelSnapshot,
  stageAgeDays,
  recentDeals,
} from "../lib/analytics.js";

const NOW = new Date("2026-10-20T12:00:00+03:00");

test("последние сделки: свежие по дате создания, затем по id, с лимитом", () => {
  const rows = [
    { id: 1, createdAt: "2026-10-01T10:00:00Z" },
    { id: 2, createdAt: "2026-10-05T10:00:00Z" },
    { id: 3, createdAt: "2026-10-05T10:00:00Z" },
    { id: 4, createdAt: null },
    { id: 5, createdAt: "2026-09-20T10:00:00Z" },
  ];
  const top = recentDeals(rows, { limit: 3 });
  assert.deepEqual(top.map((d) => d.id), [3, 2, 1]);
  assert.equal(recentDeals(rows, { limit: 20 }).length, 5);
  // сделка без даты создания уходит в конец
  assert.equal(recentDeals(rows, { limit: 20 }).at(-1).id, 4);
  // исходный массив не меняется
  assert.deepEqual(rows.map((d) => d.id), [1, 2, 3, 4, 5]);
});

test("последние сделки: пустой список и нулевой лимит", () => {
  assert.deepEqual(recentDeals([], { limit: 20 }), []);
  assert.deepEqual(recentDeals([{ id: 1, createdAt: null }], { limit: 0 }), []);
});

test("период «Всё время»: начало — 18 месяцев назад, конец — конец дня", () => {
  const range = periodRange("all", NOW);
  assert.equal(range.preset, "all");
  const from = new Date(range.from);
  assert.equal(from.getFullYear(), 2025);
  assert.equal(from.getMonth(), 3); // октябрь 2026 минус 18 месяцев = апрель 2025
  assert.equal(from.getDate(), 20);
  assert.equal(from.getHours(), 0);
  assert.equal(new Date(range.to).getHours(), 23);
});

const stages = [
  { code: "NEW", name: "Новая", sort: 10, semantic: "P", categoryId: 0 },
  { code: "PREP", name: "Подготовка", sort: 20, semantic: "P", categoryId: 0 },
  { code: "KP", name: "КП", sort: 30, semantic: "P", categoryId: 0 },
  { code: "WON", name: "Успех", sort: 40, semantic: "S", categoryId: 0 },
  { code: "LOSE", name: "Отказ", sort: 50, semantic: "F", categoryId: 0 },
];

function deal(id, amount, overrides = {}) {
  return {
    id,
    title: `Сделка ${id}`,
    categoryId: 0,
    stageId: "PREP",
    stageSemanticId: "P",
    amount,
    currency: "RUB",
    assignedById: 1,
    companyId: null,
    createdAt: "2026-09-01T10:00:00+03:00",
    closedAt: null,
    updatedAt: "2026-10-01T10:00:00+03:00",
    ...overrides,
  };
}

test("период: месяц считается с 1-го числа по сейчас", () => {
  const range = periodRange("month", NOW);
  assert.equal(range.from.getDate(), 1);
  assert.equal(range.from.getMonth(), 9);
  assert.equal(range.to.getDate(), 20);
  assert.ok(range.prevTo < range.from);
});

test("период: предыдущий отрезок той же длины", () => {
  const range = periodRange("custom", NOW, "2026-10-01", "2026-10-10");
  const span = range.to - range.from;
  const prevSpan = range.prevTo - range.prevFrom;
  assert.ok(Math.abs(span - prevSpan) <= 1000);
});

test("период: прошлый месяц целиком и его сравнение", () => {
  const range = periodRange("prev-month", NOW);
  assert.equal(range.from.getMonth(), 8);
  assert.equal(range.from.getDate(), 1);
  assert.equal(range.to.getMonth(), 8);
  assert.equal(range.to.getDate(), 30);
  assert.equal(range.prevFrom.getMonth(), 7);
});

test("период: последние 7, 14 и 30 дней заканчиваются сегодня и не зависят от числа", () => {
  const seven = periodRange("last7", NOW);
  assert.equal(seven.to.getDate(), 20);
  assert.equal(seven.from.getDate(), 14);
  assert.equal(Math.floor((seven.to - seven.from) / 86_400_000) + 1, 7);

  const fourteen = periodRange("last14", NOW);
  assert.equal(Math.floor((fourteen.to - fourteen.from) / 86_400_000) + 1, 14);
  assert.equal(fourteen.from.getDate(), 7);

  const thirty = periodRange("last30", NOW);
  assert.equal(Math.floor((thirty.to - thirty.from) / 86_400_000) + 1, 30);

  // Тот же пресет в другой день даёт другой диапазон с тем же числом дней.
  const otherDay = periodRange("last14", new Date("2027-01-03T09:00:00+03:00"));
  assert.equal(otherDay.to.getDate(), 3);
  assert.equal(otherDay.to.getMonth(), 0);
  assert.equal(Math.floor((otherDay.to - otherDay.from) / 86_400_000) + 1, 14);
});

test("рабочие дни: неделя без выходных", () => {
  // 05.10.2026 — понедельник, 11.10 — воскресенье
  assert.equal(workdaysBetween(new Date("2026-10-05"), new Date("2026-10-11")), 5);
  assert.deepEqual(workdayKeysBetween(new Date("2026-10-05"), new Date("2026-10-06")), ["2026-10-05", "2026-10-06"]);
});

test("медиана: чётное и нечётное количество", () => {
  assert.equal(median([100, 120, 150, 180, 2_000_000]), 150);
  assert.equal(median([100, 200]), 150);
  assert.equal(median([]), 0);
});

test("выручка: только success-сделки и только по дате входа в успех", () => {
  const successEntry = new Map([
    [1, new Date("2026-10-05T10:00:00+03:00")],
    [2, new Date("2026-09-20T10:00:00+03:00")],
  ]);
  const deals = [
    deal(1, 1000, { stageSemanticId: "S", stageId: "WON", closedAt: "2026-10-05T10:00:00+03:00" }),
    deal(2, 9000, { stageSemanticId: "S", stageId: "WON", closedAt: "2026-09-20T10:00:00+03:00" }),
    deal(3, 5000, { stageSemanticId: "P" }),
  ];
  const range = periodRange("month", NOW);
  const sales = salesInPeriod(deals, range, successEntry);
  assert.equal(sales.length, 1);
  assert.equal(sales[0].id, 1);
});

test("выручка: сделка, созданная раньше, попадает в период по дате успеха", () => {
  const deals = [
    deal(7, 500, { stageSemanticId: "S", stageId: "WON", createdAt: "2026-08-01", closedAt: "2026-10-10T10:00:00+03:00" }),
  ];
  const range = periodRange("month", NOW);
  assert.equal(salesInPeriod(deals, range).length, 1);
});

test("сводка: средний чек, медиана и концентрация", () => {
  const sales = [100_000, 120_000, 150_000, 180_000, 2_000_000].map((amount, i) => ({
    id: i + 1,
    amount,
    saleDate: new Date("2026-10-10"),
  }));
  const s = summarizeSales(sales);
  assert.equal(s.revenue, 2_550_000);
  assert.equal(s.count, 5);
  assert.equal(s.median, 150_000);
  assert.ok(s.avg > s.median);
  assert.ok(Math.abs(s.topShare.top1 - 78.43) < 0.1);
  assert.equal(s.concentrated, true);
});

test("сводка: пустой период не даёт деления на ноль", () => {
  const s = summarizeSales([]);
  assert.equal(s.revenue, 0);
  assert.equal(s.avg, 0);
  assert.equal(s.topShare.top3, 0);
  assert.equal(s.concentrated, false);
});

test("сравнение периодов: рост и отсутствие базы", () => {
  assert.deepEqual(comparePeriods(120, 100), { current: 120, previous: 100, abs: 20, pct: 20 });
  const fromZero = comparePeriods(50, 0);
  assert.equal(fromZero.abs, 50);
  assert.equal(fromZero.pct, null);
});

test("распределение по размеру: границы диапазонов не пересекаются", () => {
  const sales = [99_999, 100_000, 299_999, 1_000_000].map((amount, i) => ({ id: i, amount, saleDate: NOW }));
  const buckets = sizeDistribution(sales);
  assert.equal(buckets[0].count, 1);
  assert.equal(buckets[1].count, 2);
  assert.equal(buckets[4].count, 1);
  const totalShare = buckets.reduce((s, b) => s + b.share, 0);
  assert.ok(Math.abs(totalShare - 100) < 0.001);
});

test("динамика: подённо на коротком периоде, помесячно на длинном", () => {
  const short = periodRange("custom", NOW, "2026-10-01", "2026-10-10");
  const daily = dynamics([{ amount: 100, saleDate: new Date("2026-10-03T10:00:00+03:00") }], short, "auto");
  assert.equal(daily.length, 10);
  assert.equal(daily.find((d) => d.key === "2026-10-03").revenue, 100);

  const long = periodRange("custom", NOW, "2026-01-01", "2026-10-20");
  const monthly = dynamics([], long, "auto");
  assert.equal(monthly.length, 10);
});

test("воронка: вход, возврат, успех и длительность", () => {
  const history = [
    { ownerId: 1, stageId: "NEW", categoryId: 0, at: new Date("2026-10-01T10:00:00+03:00") },
    { ownerId: 1, stageId: "PREP", categoryId: 0, at: new Date("2026-10-05T10:00:00+03:00") },
    { ownerId: 1, stageId: "KP", categoryId: 0, at: new Date("2026-10-11T10:00:00+03:00") },
    { ownerId: 1, stageId: "PREP", categoryId: 0, at: new Date("2026-10-13T10:00:00+03:00") },
  ];
  const range = periodRange("month", NOW);
  const dealsById = new Map([[1, deal(1, 300_000)]]);
  const rows = stageMovement(history, range, stages, dealsById);
  const kp = rows.find((r) => r.code === "KP");
  const prep = rows.find((r) => r.code === "PREP");
  assert.equal(kp.entries, 1);
  assert.equal(kp.backward, 1);
  assert.ok(Math.abs(kp.medianDuration - 2) < 0.001);
  // Вход считается по уникальным сделкам, повторные заходы видны отдельно.
  assert.equal(prep.entries, 1);
  assert.equal(prep.entryTransitions, 2);
});

test("воронка: перепрыгивание стадий не создаёт прохождение пропущенных", () => {
  const history = [
    { ownerId: 2, stageId: "PREP", categoryId: 0, at: new Date("2026-10-01T10:00:00+03:00") },
    { ownerId: 2, stageId: "WON", categoryId: 0, at: new Date("2026-10-03T10:00:00+03:00") },
  ];
  const range = periodRange("month", NOW);
  const rows = stageMovement(history, range, stages, new Map([[2, deal(2, 100)]]));
  const kp = rows.find((r) => r.code === "KP");
  assert.equal(kp.entries, 0);
  assert.equal(kp.toSuccess, 0);
  assert.equal(rows.find((r) => r.code === "PREP").toSuccess, 1);
});

test("возраст стадии: считается от входа в текущую стадию", () => {
  const entered = new Map([[5, new Date("2026-10-10T00:00:00+03:00")]]);
  // 10,5 суток до момента NOW округляются до 11.
  assert.equal(stageAgeDays(deal(5, 100), entered, NOW), 11);
});

test("snapshot воронки: суммы и средний возраст по рабочим стадиям", () => {
  const entered = new Map([
    [1, new Date("2026-10-18T00:00:00+03:00")],
    [2, new Date("2026-10-10T00:00:00+03:00")],
  ]);
  const deals = [deal(1, 100), deal(2, 300)];
  const rows = funnelSnapshot(deals, stages, 0, entered, NOW);
  const prep = rows.find((r) => r.code === "PREP");
  assert.equal(prep.count, 2);
  assert.equal(prep.sum, 400);
  // 2,5 и 10,5 дня округляются до 3 и 11 — медиана 7.
  assert.equal(prep.medianAge, 7);
});

test("сигналы внимания: будущее дело снимает флаг «брошена»", () => {
  const deals = [deal(1, 100), deal(2, 200), deal(3, 300)];
  const activityByDeal = new Map([
    [1, { lastDoneAt: new Date("2026-07-01"), nextAt: null }],
    [2, { lastDoneAt: new Date("2026-07-01"), nextAt: new Date("2026-11-01") }],
    [3, { lastDoneAt: new Date("2026-10-19"), nextAt: null }],
  ]);
  const signals = attentionSignals(deals, { activityByDeal, now: NOW });
  const silent = signals.find((s) => s.key === "silent");
  assert.deepEqual(silent.dealIds, [1]);
  assert.equal(signals.find((s) => s.key === "no-next").count, 2);
});

test("сигналы внимания: просроченное следующее действие", () => {
  const deals = [deal(1, 100)];
  const activityByDeal = new Map([[1, { lastDoneAt: new Date("2026-10-01"), nextAt: new Date("2026-10-15") }]]);
  const signals = attentionSignals(deals, { activityByDeal, now: NOW });
  assert.equal(signals.find((s) => s.key === "overdue").count, 1);
});

test("план/факт: без плана — не 0%, а hasPlan=false", () => {
  const range = periodRange("month", NOW);
  const res = planFact({ plan: null, fact: 1000, range, now: NOW });
  assert.equal(res.hasPlan, false);
  assert.equal(res.pct, null);
  assert.ok(res.expectedPct > 0);
});

test("план/факт: отставание от ожидаемого темпа", () => {
  const range = periodRange("custom", NOW, "2026-10-01", "2026-10-31");
  const res = planFact({ plan: { target: 1_000_000 }, fact: 400_000, range, now: NOW });
  assert.equal(res.hasPlan, true);
  assert.equal(res.pct, 40);
  assert.equal(res.remaining, 600_000);
  assert.ok(res.expectedPct > 40);
  assert.ok(["behind", "critical"].includes(res.status));
});

test("план/факт: перевыполнение показывается отдельно, остаток не отрицательный", () => {
  const range = periodRange("custom", NOW, "2026-10-01", "2026-10-31");
  const res = planFact({ plan: { target: 1000 }, fact: 1500, range, now: NOW });
  assert.equal(res.remaining, 0);
  assert.equal(res.over, 500);
  assert.equal(res.status, "done");
});

test("траектория: план идёт по рабочим дням, факт накапливается", () => {
  const range = periodRange("custom", NOW, "2026-10-01", "2026-10-31");
  const sales = [
    { amount: 100, saleDate: new Date("2026-10-02T10:00:00+03:00") },
    { amount: 400, saleDate: new Date("2026-10-06T10:00:00+03:00") },
  ];
  const traj = pfaTrajectory(sales, range, { target: 1000 }, NOW);
  assert.ok(traj.length > 5);
  assert.equal(traj.find((t) => t.key === "2026-10-02").factCum, 100);
  assert.equal(traj.find((t) => t.key === "2026-10-06").factCum, 500);
  assert.ok(traj[traj.length - 1].planCum <= 1000.0001);
});

test("потенциальные сделки: поздняя стадия и крупная сумма выше", () => {
  const entered = new Map();
  const rows = potentialDeals(
    [deal(1, 500_000, { stageId: "NEW" }), deal(2, 100_000, { stageId: "KP" })],
    { stages, stageEnteredAt: entered, now: NOW },
  );
  // Более поздняя стадия весит больше, чем сумма в первой версии приоритета.
  assert.equal(rows[0].id, 2);
});

test("план выбирается по области и метрике, черновики не участвуют", () => {
  const range = periodRange("month", NOW);
  const plans = [
    { id: 1, metric: "REVENUE", scopeType: "FUNNEL", scopeId: "0", status: "ACTIVE", periodFrom: "2026-10-01", periodTo: "2026-10-31", target: 100 },
    { id: 2, metric: "REVENUE", scopeType: "FUNNEL", scopeId: "0", status: "DRAFT", periodFrom: "2026-10-01", periodTo: "2026-10-31", target: 999 },
  ];
  assert.equal(budgetFact(plans, { metric: "REVENUE", scopeType: "FUNNEL", scopeId: "0", range }).id, 1);
  assert.equal(budgetFact(plans, { metric: "REVENUE", scopeType: "FUNNEL", scopeId: "9", range }), null);
});
