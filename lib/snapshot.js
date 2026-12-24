// Сборка снимка портала. Работает только в фоне (см. server.js): посетитель никогда
// не ждёт портал, а получает последний удачный снимок.

import { isPortalAccessDenied } from "./portal.js";

const DAY_MS = 86_400_000;

// Шаги снимка. Их видит человек на экране загрузки: он должен понимать, что именно
// сейчас читается с портала и почему это занимает время.
export const SNAPSHOT_STEPS = [
  { key: "funnels", label: "Воронки продаж", hint: "какие процессы есть в CRM" },
  { key: "stages", label: "Стадии и этапы", hint: "порядок и семантика этапов" },
  { key: "users", label: "Сотрудники", hint: "кто отвечает за сделки" },
  { key: "deals", label: "Сделки и суммы", hint: "закрытые и активные сделки" },
  { key: "history", label: "История стадий", hint: "переходы: вход, возврат, успех, отказ" },
  { key: "activities", label: "Дела и активности", hint: "последнее и следующее действие" },
  { key: "companies", label: "Компании", hint: "клиентский контекст продаж" },
  { key: "compute", label: "Сборка показателей", hint: "выручка, воронка, внимание" },
];

const pick = (obj, keys) => {
  for (const key of keys) {
    const value = obj?.[key];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return null;
};

const num = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};

const toIso = (value) => {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
};

function normalizeDeal(row) {
  const stageId = String(pick(row, ["stageId", "stage", "statusId", "STATUS_ID"]) ?? "");
  const semanticRaw = String(
    pick(row, ["stageSemanticId", "stageSemantic", "semanticId", "STAGE_SEMANTIC_ID"]) ?? "",
  ).toUpperCase();
  return {
    id: num(pick(row, ["id", "ID"])),
    title: String(pick(row, ["title", "name", "TITLE"]) ?? `Сделка ${num(pick(row, ["id", "ID"]))}`),
    categoryId: num(pick(row, ["categoryId", "category", "CATEGORY_ID"])),
    stageId,
    stageSemanticId: ["P", "S", "F"].includes(semanticRaw) ? semanticRaw : "",
    amount: num(pick(row, ["amount", "opportunity", "OPPORTUNITY"])),
    currency: String(pick(row, ["currency", "currencyId", "CURRENCY_ID"]) ?? "RUB"),
    assignedById: num(pick(row, ["assignedById", "assignedBy", "ASSIGNED_BY_ID"])),
    companyId: num(pick(row, ["companyId", "company", "COMPANY_ID"])) || null,
    contactId: num(pick(row, ["contactId", "contact", "CONTACT_ID"])) || null,
    createdAt: toIso(pick(row, ["createdAt", "createdTime", "dateCreate", "DATE_CREATE"])),
    closedAt: toIso(pick(row, ["closedAt", "dateClosed", "CLOSEDATE", "closeDate"])),
    updatedAt: toIso(pick(row, ["updatedAt", "updatedTime", "dateModify", "DATE_MODIFY"])),
  };
}

function normalizeStage(row, categoryId) {
  const code = String(pick(row, ["statusId", "code", "stageId", "STATUS_ID", "id"]) ?? "");
  const semanticRaw = String(
    pick(row, ["semantics", "semantic", "semanticId", "STAGE_SEMANTIC_ID"]) ?? "",
  ).toUpperCase();
  return {
    code,
    name: String(pick(row, ["name", "title", "NAME"]) ?? code),
    sort: num(pick(row, ["sort", "sortOrder", "SORT"])),
    semantic: ["P", "S", "F"].includes(semanticRaw) ? semanticRaw : "P",
    categoryId,
  };
}

function normalizeUser(row) {
  const first = String(pick(row, ["name", "NAME"]) ?? "").trim();
  const last = String(pick(row, ["lastName", "LAST_NAME"]) ?? "").trim();
  const second = String(pick(row, ["secondName", "SECOND_NAME"]) ?? "").trim();
  const full = [last, first, second].filter(Boolean).join(" ").trim();
  // Прокси отдаёт принадлежность как `departmentId` (число или массив) —
  // именно на этом поле раньше и терялись отделы.
  const departments = pick(row, [
    "departmentId",
    "departmentIds",
    "departments",
    "ufDepartment",
    "UF_DEPARTMENT",
  ]);
  const departmentIds = Array.isArray(departments)
    ? departments.map((v) => String(v))
    : departments
      ? [String(departments)]
      : [];
  return {
    id: num(pick(row, ["id", "ID"])),
    name: full || `Сотрудник ${num(pick(row, ["id", "ID"]))}`,
    departmentIds,
  };
}

function normalizeCompany(row) {
  return { id: num(pick(row, ["id", "ID"])), title: String(pick(row, ["title", "name", "TITLE"]) ?? "") };
}

function normalizeActivity(row) {
  const completedRaw = pick(row, ["completed", "COMPLETED"]);
  const completed = completedRaw === true || completedRaw === "Y" || completedRaw === 1 || completedRaw === "1";
  return {
    id: num(pick(row, ["id", "ID"])),
    ownerId: num(pick(row, ["ownerId", "owner_id", "OWNER_ID"])),
    completed,
    createdAt: toIso(pick(row, ["createdAt", "createdTime", "dateCreate", "DATE_CREATE"])),
    endTime: toIso(pick(row, ["endTime", "end", "END_TIME"])),
    deadline: toIso(pick(row, ["deadline", "DEADLINE"])),
    subject: String(pick(row, ["subject", "title", "SUBJECT"]) ?? ""),
    typeId: num(pick(row, ["typeId", "type", "TYPE_ID"])),
  };
}

// Поля записи истории стадий прокси не документирует жёстко — читаем их терпимо
// и один раз пишем в лог, какие ключи реально пришли.
function normalizeHistory(row, keyHints) {
  const at = toIso(
    pick(row, ["createdAt", "createdTime", "dateCreate", "CREATED_TIME", "modifiedAt", "timestamp", "time"]),
  );
  const stageId = String(
    pick(row, ["stageId", "stageCode", "stage", "statusId", "toStageId", "STAGE_ID"]) ?? "",
  );
  const semanticRaw = String(
    pick(row, ["stageSemanticId", "semanticId", "semantics", "STAGE_SEMANTIC_ID"]) ?? "",
  ).toUpperCase();
  if (keyHints && !keyHints.logged) {
    keyHints.logged = true;
    keyHints.keys = Object.keys(row);
  }
  return {
    ownerId: num(pick(row, ["ownerId", "owner_id", "dealId", "deal", "entityId", "OWNER_ID"])),
    stageId,
    categoryId: num(pick(row, ["categoryId", "category", "CATEGORY_ID"])),
    typeId: num(pick(row, ["typeId", "type", "TYPE_ID"])),
    semantic: ["P", "S", "F"].includes(semanticRaw) ? semanticRaw : "",
    at,
  };
}

function groupActivities(activities) {
  const map = new Map();
  for (const act of activities) {
    if (!act.ownerId) continue;
    const row = map.get(act.ownerId) ?? { lastDoneAt: null, nextAt: null, nextSubject: "", lastSubject: "", total: 0 };
    row.total += 1;
    const doneAt = new Date(act.endTime ?? act.createdAt ?? 0).getTime();
    if (act.completed && doneAt) {
      if (!row.lastDoneAt || new Date(row.lastDoneAt).getTime() < doneAt) {
        row.lastDoneAt = new Date(doneAt).toISOString();
        row.lastSubject = act.subject;
      }
    }
    const dueAt = new Date(act.deadline ?? 0).getTime();
    if (!act.completed && dueAt) {
      if (!row.nextAt || new Date(row.nextAt).getTime() > dueAt) {
        row.nextAt = new Date(dueAt).toISOString();
        row.nextSubject = act.subject;
      }
    }
    map.set(act.ownerId, row);
  }
  return map;
}

export async function buildSnapshot(portal, { logger = console, onProgress = () => {} } = {}) {
  const startedAt = Date.now();
  const report = (key, detail) => {
    try {
      onProgress(key, detail);
    } catch {
      // прогресс не должен ломать сборку снимка
    }
  };
  const lookbackMonths = Number(process.env.LOOKBACK_MONTHS || 18);
  const since = new Date(Date.now() - lookbackMonths * 31 * DAY_MS).toISOString();
  const historySince = new Date(Date.now() - (lookbackMonths * 31 + 180) * DAY_MS).toISOString();
  const quality = {
    historyAvailable: false,
    activitiesAvailable: false,
    companiesAvailable: false,
    notes: [],
  };

  report("funnels");
  const funnelsAnswer = await portal.get("/deal-categories", { limit: 50 });
  const funnelRows = (Array.isArray(funnelsAnswer.payload) ? funnelsAnswer.payload : []).map((row) => ({
    id: num(pick(row, ["id", "categoryId", "ID"])),
    name: String(pick(row, ["name", "title", "NAME"]) ?? "Воронка"),
  }));
  if (!funnelRows.length) funnelRows.push({ id: 0, name: "Основная воронка" });
  report("funnels", `${funnelRows.length} воронок`);

  report("stages");
  const stages = [];
  for (const funnel of funnelRows) {
    const entityId = funnel.id === 0 ? "DEAL_STAGE" : `DEAL_STAGE_${funnel.id}`;
    try {
      const answer = await portal.post("/statuses/search", { filter: { entityId }, sort: { sort: "asc" } });
      const list = Array.isArray(answer.payload) ? answer.payload : [];
      for (const row of list) {
        const stage = normalizeStage(row, funnel.id);
        if (stage.code) stages.push(stage);
      }
    } catch (err) {
      if (isPortalAccessDenied(err)) throw err;
      logger.log(`[snapshot] stages for funnel ${funnel.id} failed: ${err.kind ?? err.message}`);
      quality.notes.push("Стадии одной из воронок не загрузились");
    }
  }
  report("stages", `${stages.length} стадий`);

  report("users");
  let users = [];
  try {
    const rows = await portal.paged("/users", { method: "GET", params: {}, pageSize: 50, maxRows: 3000 });
    users = rows.map(normalizeUser).filter((u) => u.id);
  } catch (err) {
    if (isPortalAccessDenied(err)) throw err;
    logger.log(`[snapshot] users failed: ${err.kind ?? err.message}`);
    quality.notes.push("Сотрудники не загрузились — имена менеджеров взяты из сделок");
  }
  report("users", users.length ? `${users.length} сотрудников` : "нет данных");

  let departmentRows = [];
  try {
    // Справочник отделов отдаётся страницами, поэтому читаем его целиком.
    const list = await portal.paged("/departments", { method: "GET", pageSize: 50, maxRows: 2000 });
    departmentRows = list
      .map((row) => ({
        id: String(num(pick(row, ["id", "ID"]))),
        name: String(pick(row, ["name", "NAME", "title"]) ?? ""),
        sort: num(pick(row, ["sort", "SORT"])),
      }))
      .filter((d) => d.id !== "0" && d.name);
  } catch (err) {
    if (isPortalAccessDenied(err)) throw err;
    logger.log(`[snapshot] departments failed: ${err.kind ?? err.message}`);
    quality.notes.push("Справочник отделов не загрузился — привязка воронок к отделам недоступна");
  }

  const dealSelect = [
    "id",
    "title",
    "categoryId",
    "stageId",
    "stageSemanticId",
    "amount",
    "currency",
    "assignedById",
    "companyId",
    "contactId",
    "createdAt",
    "closedAt",
    "updatedAt",
  ];

  const searchDeals = async (filter, sort) => {
    try {
      return await portal.paged(
        "/deals/search",
        { body: { filter, sort, select: dealSelect }, pageSize: 500, maxRows: 30_000 },
      );
    } catch (err) {
      if (isPortalAccessDenied(err)) throw err;
      if (String(err.code ?? "") === "UNKNOWN_SELECT_FIELD" || err.status === 400) {
        logger.log("[snapshot] select refused, retrying without projection");
        return portal.paged("/deals/search", { body: { filter, sort }, pageSize: 500, maxRows: 30_000 });
      }
      throw err;
    }
  };

  report("deals");
  const closedRows = await searchDeals({ closedAt: { $gte: since } }, { closedAt: "desc" });
  const activeRows = await searchDeals({ stageSemanticId: "P" }, { updatedAt: "desc" });

  const dealsById = new Map();
  for (const row of [...closedRows, ...activeRows]) {
    const deal = normalizeDeal(row);
    if (!deal.id) continue;
    if (!deal.stageSemanticId) {
      const stage = stages.find((s) => s.code === deal.stageId && s.categoryId === deal.categoryId);
      if (stage) deal.stageSemanticId = stage.semantic;
    }
    dealsById.set(deal.id, deal);
  }
  const deals = [...dealsById.values()];
  report("deals", `${deals.length} сделок`);

  report("history");
  let history = [];
  const keyHints = {};
  try {
    const rows = await portal.paged("/stage-history", {
      method: "GET",
      params: { entityType: "deal", createdAfter: historySince },
      pageSize: 1000,
      maxRows: 40_000,
    });
    history = rows.map((row) => normalizeHistory(row, keyHints)).filter((h) => dealsById.has(h.ownerId) && h.stageId && h.at);
    quality.historyAvailable = history.length > 0;
    logger.log(
      `[snapshot] stage history rows: ${history.length}; keys: ${(keyHints.keys ?? []).join(",") || "none"}`,
    );
  } catch (err) {
    if (isPortalAccessDenied(err)) throw err;
    logger.log(`[snapshot] stage history failed: ${err.kind ?? err.message} ${err.code ?? ""}`);
    quality.notes.push("История стадий недоступна: движение и возраст стадий считаются по датам сделок");
  }
  report("history", history.length ? `${history.length} переходов` : "история недоступна");

  report("activities");
  let activities = [];
  let activitiesPartial = false;
  try {
    // Дела читаем окном в 120 дней, БЕЗ фильтра по дате: прокси при таком фильтре
    // включает autoWindowing и падает на глубоких страницах. Сортировка по убыванию
    // позволяет просто остановиться, когда пошли записи старше окна.
    const activitiesSince = new Date(Date.now() - 120 * DAY_MS).toISOString();
    const rows = [];
    let offset = 0;
    for (let page = 0; page < 40; page += 1) {
      let answer;
      try {
        answer = await portal.post("/activities/search", {
          filter: { ownerTypeId: 2 },
          sort: { createdAt: "desc" },
          limit: 200,
          offset,
        });
      } catch (err) {
        if (isPortalAccessDenied(err)) throw err;
        logger.log(`[snapshot] activities page at offset ${offset} failed: ${err.kind ?? err.message}`);
        activitiesPartial = true;
        break;
      }
      const pageRows = Array.isArray(answer.payload) ? answer.payload : [];
      let freshInPage = 0;
      for (const row of pageRows) {
        const createdAt = toIso(pick(row, ["createdAt", "createdTime", "DATE_CREATE"]));
        if (createdAt && createdAt < activitiesSince) continue;
        freshInPage += 1;
        rows.push(row);
      }
      // Останавливаемся, только если ВСЯ страница старше окна: сортировка портала
      // не всегда строго убывающая, и обрыв по одной старой записи терял свежие дела.
      if (pageRows.length === 0 || freshInPage === 0 || answer.meta?.hasMore === false || rows.length >= 6000) break;
      offset += pageRows.length;
    }
    if (rows.length >= 6000) activitiesPartial = true;
    activities = rows.map(normalizeActivity).filter(a => dealsById.has(a.ownerId));
    quality.activitiesAvailable = true;
    quality.activitiesPartial = activitiesPartial;
    quality.activitiesWindowDays = 120;
  } catch (err) {
    if (isPortalAccessDenied(err)) throw err;
    logger.log(`[snapshot] activities failed: ${err.kind ?? err.message}`);
    quality.notes.push("Дела и активности недоступны: сигналы по активности ограничены");
  }
  report("activities", activities.length ? `${activities.length} дел` : "нет данных");

  report("companies");
  let companies = [];
  try {
    const rows = await portal.paged("/companies/search", {
      body: { select: ["id", "title"], sort: { id: "asc" } },
      pageSize: 500,
      maxRows: 20_000,
    });
    const visibleCompanies = new Set(deals.map(d => d.companyId));
    companies = rows.map(normalizeCompany).filter((c) => visibleCompanies.has(c.id) && c.title);
    quality.companiesAvailable = true;
  } catch (err) {
    if (isPortalAccessDenied(err)) throw err;
    logger.log(`[snapshot] companies failed: ${err.kind ?? err.message}`);
  }
  report("companies", companies.length ? `${companies.length} компаний` : "нет данных");

  report("compute");
  const sortedHistory = [...history].sort((a, b) => new Date(a.at) - new Date(b.at));
  const stageSemanticByCode = new Map(stages.map((s) => [s.code, s.semantic]));
  const stageEnteredAt = new Map();
  const successEntryByDeal = new Map();
  const failEntryByDeal = new Map();
  const firstWorkEntry = new Map();

  for (const row of sortedHistory) {
    const semantic = row.semantic || stageSemanticByCode.get(row.stageId) || "";
    if (semantic === "S") successEntryByDeal.set(row.ownerId, row.at);
    if (semantic === "F") failEntryByDeal.set(row.ownerId, row.at);
    if (semantic === "P" && !firstWorkEntry.has(row.ownerId)) firstWorkEntry.set(row.ownerId, row.at);
    // История отсортирована по возрастанию — последняя запись и есть вход в текущую стадию.
    stageEnteredAt.set(row.ownerId, row.at);
  }
  for (const deal of deals) {
    if (deal.stageSemanticId === "S" && !successEntryByDeal.has(deal.id) && deal.closedAt) {
      successEntryByDeal.set(deal.id, deal.closedAt);
    }
  }

  const activityByDeal = groupActivities(activities);
  const companyById = new Map(companies.map((c) => [c.id, c.title]));
  const userById = new Map(users.map((u) => [u.id, u]));
  const departments = new Map();
  for (const dep of departmentRows) {
    departments.set(dep.id, { id: dep.id, name: dep.name, sort: dep.sort, userIds: [] });
  }
  for (const user of users) {
    for (const dep of user.departmentIds) {
      if (!departments.has(dep)) {
        departments.set(dep, {
          id: dep,
          name: `Отдел ${dep} (нет в справочнике)`,
          sort: 0,
          userIds: [],
        });
      }
      departments.get(dep).userIds.push(user.id);
    }
  }

  const builtAt = new Date().toISOString();
  report("compute", `${deals.length} сделок в снимке`);
  logger.log(
    `[snapshot] built in ${Date.now() - startedAt}ms: ${deals.length} deals, ${history.length} transitions, ${activities.length} activities`,
  );

  return {
    builtAt,
    funnels: funnelRows,
    stages,
    users,
    departments: [...departments.values()].sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name, "ru")),
    deals,
    history: sortedHistory,
    // Нормализованные дела нужны экрану 08 (разрез по типам и людям).
    // Сигналы внимания по-прежнему берут готовую сводку activityByDeal.
    activities,
    activityByDeal,
    stageEnteredAt,
    successEntryByDeal,
    failEntryByDeal,
    firstWorkEntry,
    companyById,
    userById,
    quality,
  };
}

export const __testing = { normalizeDeal, normalizeStage, normalizeActivity, normalizeHistory, groupActivities };
