// Планы — собственная сущность Пульта, не Bitrix24. Хранятся в /data (единственный том,
// переживающий публикацию), пишутся атомарно.
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

const METRICS = new Set(["REVENUE", "SUCCESS_DEALS_COUNT"]);
const SCOPES = new Set(["DEPARTMENT", "MANAGER", "FUNNEL"]);
const PERIODS = new Set(["MONTH", "QUARTER", "YEAR"]);
const STATUSES = new Set(["DRAFT", "ACTIVE", "CLOSED"]);
const MAX_PLANS = 500;

export class PlanError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const isoDay = (value, field) => {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new PlanError(`Поле ${field} должно быть датой`);
  return d.toISOString().slice(0, 10);
};

export function normalizePlanInput(input = {}) {
  const metric = String(input.metric ?? "").toUpperCase();
  const scopeType = String(input.scopeType ?? "").toUpperCase();
  const periodType = String(input.periodType ?? "MONTH").toUpperCase();
  const status = String(input.status ?? "ACTIVE").toUpperCase();
  const target = Number(input.target);
  const scopeId = input.scopeId === null || input.scopeId === undefined ? "ALL" : String(input.scopeId);

  if (!METRICS.has(metric)) throw new PlanError("Метрика плана должна быть REVENUE или SUCCESS_DEALS_COUNT");
  if (!SCOPES.has(scopeType)) throw new PlanError("Объект плана: DEPARTMENT, MANAGER или FUNNEL");
  if (!PERIODS.has(periodType)) throw new PlanError("Период плана: MONTH, QUARTER или YEAR");
  if (!STATUSES.has(status)) throw new PlanError("Статус плана: DRAFT, ACTIVE или CLOSED");
  if (!Number.isFinite(target) || target <= 0) throw new PlanError("Целевое значение должно быть больше нуля");
  if (scopeId.length > 40) throw new PlanError("Некорректный объект плана");

  const periodFrom = isoDay(input.periodFrom, "periodFrom");
  const periodTo = isoDay(input.periodTo, "periodTo");
  if (periodFrom > periodTo) throw new PlanError("Начало периода позже окончания");

  return { metric, scopeType, scopeId, periodType, periodFrom, periodTo, target, status };
}

export function createPlanStore({ dataDir, logger = console }) {
  const file = path.join(dataDir, "plans.json");
  let cache = null;
  // Один процесс: каждое read-modify-write выполняется последовательно.
  let tail = Promise.resolve();
  function serialize(fn) {
    const operation = tail.then(fn);
    tail = operation.catch(() => {});
    return operation;
  }

  async function readAll() {
    if (cache) return cache;
    try {
      const raw = await readFile(file, "utf8");
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed?.plans)) throw new Error("invalid plans store");
      const plans = parsed.plans;
      cache ??= plans.filter((p) => p && METRICS.has(p.metric) && Number(p.target) > 0);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      cache ??= [];
    }
    return cache;
  }

  async function writeAll(plans) {
    await mkdir(dataDir, { recursive: true });
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify({ plans }, null, 2), "utf8");
    await rename(tmp, file);
    cache = plans;
  }

  async function createUnlocked(input) {
    const plans = [...(await readAll())];
    if (plans.length >= MAX_PLANS) throw new PlanError("Достигнут предел количества планов", 409);
    const normalized = normalizePlanInput(input);
    const nextId = plans.reduce((max, p) => Math.max(max, Number(p.id) || 0), 0) + 1;
    const plan = { id: nextId, ...normalized, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    plans.push(plan);
    await writeAll(plans);
    return plan;
  }

  return {
    async list() {
      return [...(await readAll())].sort(
        (a, b) => String(b.periodFrom).localeCompare(String(a.periodFrom)) || b.id - a.id,
      );
    },
    create(input) {
      return serialize(() => createUnlocked(input));
    },
    update(id, patch) {
      return serialize(async () => {
        const plans = [...(await readAll())];
        const index = plans.findIndex((p) => Number(p.id) === Number(id));
        if (index < 0) throw new PlanError("План не найден", 404);
        const current = plans[index];
        const merged = normalizePlanInput({ ...current, ...patch });
        plans[index] = { ...current, ...merged, updatedAt: new Date().toISOString() };
        await writeAll(plans);
        return plans[index];
      });
    },
    remove(id) {
      return serialize(async () => {
        const plans = [...(await readAll())];
        const next = plans.filter((p) => Number(p.id) !== Number(id));
        if (next.length === plans.length) throw new PlanError("План не найден", 404);
        await writeAll(next);
        return true;
      });
    },
    copy(id, { periodFrom, periodTo, periodType } = {}) {
      return serialize(async () => {
        const plans = await readAll();
        const source = plans.find((p) => Number(p.id) === Number(id));
        if (!source) throw new PlanError("План не найден", 404);
        return createUnlocked({
          ...source,
          periodFrom: periodFrom ?? source.periodFrom,
          periodTo: periodTo ?? source.periodTo,
          periodType: periodType ?? source.periodType,
          status: "DRAFT",
          target: source.target,
        });
      });
    },
  };
}
