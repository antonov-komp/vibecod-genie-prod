import test from "node:test";
import assert from "node:assert/strict";
import { __testing } from "../lib/snapshot.js";

const { normalizeDeal, normalizeStage, normalizeActivity, normalizeHistory, groupActivities } = __testing;

test("normalizeDeal понимает верхний регистр полей портала", () => {
  const deal = normalizeDeal({
    ID: "5",
    TITLE: "Сделка",
    OPPORTUNITY: "1500.50",
    CURRENCY_ID: "USD",
    statusId: "C1:NEW",
    STAGE_SEMANTIC_ID: "S",
    CATEGORY_ID: "0",
    ASSIGNED_BY_ID: "7",
    COMPANY_ID: "3",
    DATE_CREATE: "2026-01-02T10:00:00Z",
  });
  assert.equal(deal.id, 5);
  assert.equal(deal.title, "Сделка");
  assert.equal(deal.amount, 1500.5);
  assert.equal(deal.currency, "USD");
  assert.equal(deal.stageId, "C1:NEW");
  assert.equal(deal.stageSemanticId, "S");
  assert.equal(deal.assignedById, 7);
  assert.equal(deal.companyId, 3);
  assert.equal(deal.createdAt, "2026-01-02T10:00:00.000Z");
});

test("normalizeDeal: семантика приводится к верхнему регистру, неизвестная пустая", () => {
  assert.equal(normalizeDeal({ id: 1, stageSemanticId: "p" }).stageSemanticId, "P");
  assert.equal(normalizeDeal({ id: 1, stageSemanticId: "X" }).stageSemanticId, "");
  assert.equal(normalizeDeal({ id: 1 }).currency, null);
  assert.equal(normalizeDeal({ id: 1 }).amount, null);
});

test("normalizeDeal: компания и контакт без значения — null", () => {
  const deal = normalizeDeal({ id: 9 });
  assert.equal(deal.companyId, null);
  assert.equal(deal.contactId, null);
});

test("normalizeStage: код, название и семантика по умолчанию", () => {
  const stage = normalizeStage({ STATUS_ID: "C1:WON", NAME: "Успех", SORT: "30", STAGE_SEMANTIC_ID: "s" }, 0);
  assert.deepEqual(stage, { code: "C1:WON", name: "Успех", sort: 30, semantic: "S", categoryId: 0 });
  assert.equal(normalizeStage({ statusId: "C1:NEW" }, 1).semantic, "P");
});

test("normalizeActivity: COMPLETED понимает Y/1/true", () => {
  assert.equal(normalizeActivity({ ID: 1, COMPLETED: "Y" }).completed, true);
  assert.equal(normalizeActivity({ ID: 1, COMPLETED: 1 }).completed, true);
  assert.equal(normalizeActivity({ ID: 1, COMPLETED: "N" }).completed, false);
});

test("normalizeHistory: ownerId берётся из DEAL_ID, пустая семантика остаётся пустой", () => {
  const row = normalizeHistory({
    OWNER_ID: "12",
    STAGE_ID: "C1:PREP",
    STAGE_SEMANTIC_ID: "P",
    CREATED_TIME: "2026-03-04T05:06:07Z",
  });
  assert.equal(row.ownerId, 12);
  assert.equal(row.stageId, "C1:PREP");
  assert.equal(row.semantic, "P");
  assert.equal(row.at, "2026-03-04T05:06:07.000Z");
  assert.equal(normalizeHistory({ ownerId: 2, stageId: "X", stageSemanticId: "?" }).semantic, "");
});

test("groupActivities: последнее завершённое и ближайшее будущее по сделке", () => {
  const map = groupActivities([
    { ownerId: 5, completed: true, endTime: "2026-01-01T10:00:00Z", subject: "старое" },
    { ownerId: 5, completed: true, endTime: "2026-01-05T10:00:00Z", subject: "новое" },
    { ownerId: 5, completed: false, deadline: "2026-02-01T10:00:00Z", subject: "позже" },
    { ownerId: 5, completed: false, deadline: "2026-01-20T10:00:00Z", subject: "раньше" },
    { ownerId: 0, completed: true, endTime: "2026-01-01T10:00:00Z" },
  ]);
  const row = map.get(5);
  assert.equal(row.total, 4);
  assert.equal(row.lastSubject, "новое");
  assert.equal(row.nextSubject, "раньше");
  assert.equal(row.nextAt, "2026-01-20T10:00:00.000Z");
  assert.equal(map.has(0), false);
});
