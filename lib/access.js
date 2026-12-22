// Правила доступа к воронкам. Чистые функции: никакого ввода-вывода, покрыты тестами.
//
// Правила (согласованы с заказчиком):
//   • привязка воронки — либо к отделу, либо к сотруднику (одна цель у записи);
//   • личная привязка сотрудника ПЕРЕКРЫВАЕТ привязку его отдела;
//   • администратор платформы видит все воронки;
//   • если привязок нет — доступа нет, человек видит «обратитесь к администратору».

export const TARGET_TYPES = new Set(["DEPARTMENT", "USER"]);
export const MAX_BINDINGS = 200;

export class AccessError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function normalizeBinding(input, funnelIds) {
  const categoryId = Number(input?.categoryId);
  const targetType = String(input?.targetType ?? "").toUpperCase();
  const targetId = String(input?.targetId ?? "").trim();

  if (!Number.isFinite(categoryId) || !funnelIds.has(categoryId)) {
    throw new AccessError("Воронка не найдена в портале");
  }
  if (!TARGET_TYPES.has(targetType)) {
    throw new AccessError("Привязка бывает только к отделу или к сотруднику");
  }
  if (!/^\d+$/.test(targetId)) {
    throw new AccessError("Некорректный ID отдела или сотрудника");
  }
  return { categoryId, targetType, targetId };
}

export function validateBindings(rawBindings, funnelIds) {
  const rows = Array.isArray(rawBindings) ? rawBindings : [];
  if (rows.length > MAX_BINDINGS) throw new AccessError("Слишком много привязок", 409);

  const seen = new Set();
  const result = [];
  for (const raw of rows) {
    const binding = normalizeBinding(raw, funnelIds);
    const key = `${binding.categoryId}|${binding.targetType}|${binding.targetId}`;
    if (seen.has(key)) continue; // дубликат — не ошибка, просто не сохраняем дважды
    seen.add(key);
    result.push({ ...binding, addedAt: raw?.addedAt ?? null, addedBy: raw?.addedBy ?? null });
  }
  return result;
}

export function bindingKey(binding) {
  return `${binding.categoryId}|${binding.targetType}|${binding.targetId}`;
}

// Что изменилось между двумя наборами привязок: для журнала и подсветки правок.
export function diffBindings(before, after) {
  const beforeKeys = new Set((before ?? []).map(bindingKey));
  const afterKeys = new Set((after ?? []).map(bindingKey));
  return {
    added: (after ?? []).filter((binding) => !beforeKeys.has(bindingKey(binding))),
    removed: (before ?? []).filter((binding) => !afterKeys.has(bindingKey(binding))),
  };
}

// Какой набор воронок видит конкретный сотрудник.
export function resolveScope(bindings, who, funnels) {
  const funnelIds = funnels.map((f) => Number(f.id));
  const known = new Set(funnelIds);
  const rows = Array.isArray(bindings) ? bindings : [];

  if (who?.isAdmin) {
    return { mode: "ADMIN", allowed: funnelIds, reason: null };
  }

  const filterKnown = (ids) => [...new Set(ids.map(Number).filter((id) => known.has(id)))];

  const personal = rows.filter(
    (b) => b.targetType === "USER" && Number(b.targetId) === Number(who?.userId),
  );
  if (personal.length) {
    return { mode: "PERSONAL", allowed: filterKnown(personal.map((b) => b.categoryId)), reason: null };
  }

  const departments = new Set((who?.departmentIds ?? []).map(Number));
  const byDepartment = rows.filter(
    (b) => b.targetType === "DEPARTMENT" && departments.has(Number(b.targetId)),
  );
  if (byDepartment.length) {
    return { mode: "DEPARTMENT", allowed: filterKnown(byDepartment.map((b) => b.categoryId)), reason: null };
  }

  return { mode: "NONE", allowed: [], reason: "no-binding" };
}

// Воронки, разрешённые к показу в фильтре и к запросу.
export function allowedFunnels(funnels, scope) {
  const allowed = new Set(scope?.allowed ?? []);
  return funnels.filter((f) => allowed.has(Number(f.id)));
}

// Проверка запрошенной воронки: null = «все доступные».
export function checkCategoryAccess(categoryId, scope) {
  if (scope?.mode === "ADMIN") return { ok: true, categoryId };
  const allowed = (scope?.allowed ?? []).map(Number);
  if (allowed.length === 0) return { ok: false, reason: "no-binding" };
  if (categoryId === null || categoryId === undefined) {
    return { ok: true, categoryId: null, limitedTo: allowed };
  }
  if (!allowed.includes(Number(categoryId))) return { ok: false, reason: "funnel-forbidden" };
  return { ok: true, categoryId: Number(categoryId) };
}

// Виден ли план сотруднику с такой областью доступа.
// Планы по воронкам фильтруются по доступу к воронке; план ALL общий.
// Планы по менеджерам и отделам — управленческие, их видит только администратор.
export function planVisibleInScope(plan, scope) {
  if (scope?.mode === "ADMIN") return true;
  if (!plan) return false;
  if (String(plan.scopeType ?? "").toUpperCase() !== "FUNNEL") return false;
  const scopeId = String(plan.scopeId ?? "").toUpperCase();
  if (scopeId === "ALL") return true;
  const allowed = (scope?.allowed ?? []).map(Number);
  return allowed.includes(Number(scopeId));
}

// Какая воронка считается «самой активной» для режима auto.
// Считаются активные сделки (семантика P) с учётом фильтров менеджера и отдела,
// чтобы при выбранном менеджере не открывалась воронка, где у него нет сделок.
// При равенстве побеждает первая в списке; если активных нет — основная (id 0).
export function mostActiveCategory(funnels, deals, { allowed = null, managerId = null, departmentUserIds = null } = {}) {
  if (!Array.isArray(funnels) || funnels.length === 0) return 0;
  const pool = allowed ? funnels.filter((f) => allowed.has(Number(f.id))) : funnels;
  if (pool.length === 0) return null;

  const department = departmentUserIds ? new Set([...departmentUserIds].map(Number)) : null;
  const counts = new Map();
  for (const deal of deals ?? []) {
    if (deal?.stageSemanticId !== "P") continue;
    if (managerId !== null && deal.assignedById !== managerId) continue;
    if (department && !department.has(Number(deal.assignedById))) continue;
    counts.set(deal.categoryId, (counts.get(deal.categoryId) ?? 0) + 1);
  }

  let best = pool[0].id;
  let bestCount = -1;
  for (const funnel of pool) {
    const count = counts.get(funnel.id) ?? 0;
    if (count > bestCount) {
      best = funnel.id;
      bestCount = count;
    }
  }
  if (bestCount <= 0) {
    const zero = pool.find((f) => Number(f.id) === 0);
    return zero ? zero.id : pool[0].id;
  }
  return best;
}
