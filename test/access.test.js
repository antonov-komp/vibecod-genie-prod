import test from "node:test";
import assert from "node:assert/strict";
import {
  validateBindings,
  resolveScope,
  allowedFunnels,
  checkCategoryAccess,
  planVisibleInScope,
  mostActiveCategory,
} from "../lib/access.js";

const funnels = [
  { id: 0, name: "Основная" },
  { id: 64, name: "Продажи лицензий" },
  { id: 68, name: "Партнёры" },
];
const funnelIds = new Set(funnels.map((f) => f.id));

test("проверка привязок: неизвестная воронка отклоняется", () => {
  assert.throws(() => validateBindings([{ categoryId: 999, targetType: "USER", targetId: "1" }], funnelIds));
});

test("проверка привязок: цель только отдел или сотрудник", () => {
  assert.throws(() => validateBindings([{ categoryId: 64, targetType: "TEAM", targetId: "5" }], funnelIds));
});

test("проверка привязок: дубликат не сохраняется дважды", () => {
  const rows = validateBindings(
    [
      { categoryId: 64, targetType: "USER", targetId: "8746" },
      { categoryId: 64, targetType: "USER", targetId: "8746" },
    ],
    funnelIds,
  );
  assert.equal(rows.length, 1);
});

test("администратор видит все воронки", () => {
  const scope = resolveScope([], { userId: 8746, departmentIds: [14], isAdmin: true }, funnels);
  assert.equal(scope.mode, "ADMIN");
  assert.deepEqual(scope.allowed, [0, 64, 68]);
});

test("личная привязка перекрывает привязку отдела", () => {
  const bindings = [
    { categoryId: 64, targetType: "DEPARTMENT", targetId: "14" },
    { categoryId: 68, targetType: "USER", targetId: "8746" },
  ];
  const scope = resolveScope(bindings, { userId: 8746, departmentIds: [14], isAdmin: false }, funnels);
  assert.equal(scope.mode, "PERSONAL");
  assert.deepEqual(scope.allowed, [68]);
});

test("без личной привязки действует привязка отдела", () => {
  const bindings = [
    { categoryId: 64, targetType: "DEPARTMENT", targetId: "14" },
    { categoryId: 68, targetType: "USER", targetId: "999" },
  ];
  const scope = resolveScope(bindings, { userId: 8746, departmentIds: [14], isAdmin: false }, funnels);
  assert.equal(scope.mode, "DEPARTMENT");
  assert.deepEqual(scope.allowed, [64]);
});

test("сотрудник в нескольких отделах получает объединение воронок", () => {
  const bindings = [
    { categoryId: 64, targetType: "DEPARTMENT", targetId: "14" },
    { categoryId: 68, targetType: "DEPARTMENT", targetId: "8" },
  ];
  const scope = resolveScope(bindings, { userId: 5, departmentIds: [14, 8], isAdmin: false }, funnels);
  assert.deepEqual(scope.allowed.sort(), [64, 68]);
});

test("без привязок доступа нет", () => {
  const scope = resolveScope([], { userId: 8746, departmentIds: [14], isAdmin: false }, funnels);
  assert.equal(scope.mode, "NONE");
  assert.deepEqual(scope.allowed, []);
  const check = checkCategoryAccess(null, scope);
  assert.equal(check.ok, false);
  assert.equal(check.reason, "no-binding");
});

test("чужая воронка запрещена, своя разрешена", () => {
  const scope = resolveScope([{ categoryId: 64, targetType: "USER", targetId: "7" }], { userId: 7, departmentIds: [], isAdmin: false }, funnels);
  assert.equal(checkCategoryAccess(64, scope).ok, true);
  assert.equal(checkCategoryAccess(68, scope).ok, false);
  const all = checkCategoryAccess(null, scope);
  assert.equal(all.ok, true);
  assert.deepEqual(all.limitedTo, [64]);
});

test("список воронок для фильтра собирается по области доступа", () => {
  const scope = resolveScope([{ categoryId: 64, targetType: "USER", targetId: "7" }], { userId: 7, departmentIds: [], isAdmin: false }, funnels);
  assert.deepEqual(allowedFunnels(funnels, scope).map((f) => f.id), [64]);
});

test("планы: администратор видит план любой области", () => {
  const scope = resolveScope([], { userId: 1, departmentIds: [], isAdmin: true }, funnels);
  assert.equal(planVisibleInScope({ scopeType: "FUNNEL", scopeId: 64 }, scope), true);
  assert.equal(planVisibleInScope({ scopeType: "MANAGER", scopeId: 7 }, scope), true);
  assert.equal(planVisibleInScope({ scopeType: "DEPARTMENT", scopeId: 14 }, scope), true);
});

test("планы: виден план своей воронки и общий план ALL", () => {
  const scope = resolveScope([{ categoryId: 64, targetType: "USER", targetId: "7" }], { userId: 7, departmentIds: [], isAdmin: false }, funnels);
  assert.equal(planVisibleInScope({ scopeType: "FUNNEL", scopeId: 64 }, scope), true);
  assert.equal(planVisibleInScope({ scopeType: "FUNNEL", scopeId: "64" }, scope), true);
  assert.equal(planVisibleInScope({ scopeType: "FUNNEL", scopeId: "ALL" }, scope), true);
});

test("планы: план чужой воронки скрыт", () => {
  const scope = resolveScope([{ categoryId: 64, targetType: "USER", targetId: "7" }], { userId: 7, departmentIds: [], isAdmin: false }, funnels);
  assert.equal(planVisibleInScope({ scopeType: "FUNNEL", scopeId: 68 }, scope), false);
});

test("планы: план менеджера или отдела не виден без роли администратора", () => {
  const scope = resolveScope([{ categoryId: 64, targetType: "USER", targetId: "7" }], { userId: 7, departmentIds: [], isAdmin: false }, funnels);
  assert.equal(planVisibleInScope({ scopeType: "MANAGER", scopeId: 7 }, scope), false);
  assert.equal(planVisibleInScope({ scopeType: "DEPARTMENT", scopeId: 14 }, scope), false);
});

const activeDeals = [
  { categoryId: 64, stageSemanticId: "P", assignedById: 1 },
  { categoryId: 64, stageSemanticId: "P", assignedById: 1 },
  { categoryId: 64, stageSemanticId: "P", assignedById: 1 },
  { categoryId: 68, stageSemanticId: "P", assignedById: 7 },
  { categoryId: 68, stageSemanticId: "P", assignedById: 7 },
  { categoryId: 64, stageSemanticId: "S", assignedById: 7 },
];

test("auto-воронка: без активных сделок выбирается основная", () => {
  assert.equal(mostActiveCategory(funnels, []), 0);
});

test("auto-воронка: самая активная среди всех сделок", () => {
  assert.equal(mostActiveCategory(funnels, activeDeals), 64);
});

test("auto-воронка: учитывает фильтр менеджера", () => {
  assert.equal(mostActiveCategory(funnels, activeDeals, { managerId: 7 }), 68);
  assert.equal(mostActiveCategory(funnels, activeDeals, { managerId: 1 }), 64);
});

test("auto-воронка: учитывает фильтр отдела", () => {
  assert.equal(mostActiveCategory(funnels, activeDeals, { departmentUserIds: new Set([7]) }), 68);
  assert.equal(mostActiveCategory(funnels, activeDeals, { departmentUserIds: new Set([1]) }), 64);
});

test("auto-воронка: не выходит за разрешённые воронки", () => {
  assert.equal(mostActiveCategory(funnels, activeDeals, { allowed: new Set([68]) }), 68);
  assert.equal(mostActiveCategory(funnels, activeDeals, { allowed: new Set([0]) }), 0);
});

test("auto-воронка: пустой набор разрешённых даёт null", () => {
  assert.equal(mostActiveCategory(funnels, activeDeals, { allowed: new Set() }), null);
});
