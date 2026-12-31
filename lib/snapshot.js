// Справочники загружаются отдельно. Детализация строится по профилю экрана и фильтрам.

import { isPortalAccessDenied, PortalError } from "./portal.js";
import { buildAggregateFilter } from "./deal-aggregate.js";

const DAY_MS = 86_400_000;

// Шаги снимка. Их видит человек на экране загрузки: он должен понимать, что именно
// сейчас читается с портала и почему это занимает время.
export const SNAPSHOT_STEPS = [
  { key: "funnels", label: "Воронки продаж", hint: "какие процессы есть в CRM" },
  { key: "stages", label: "Стадии и этапы", hint: "порядок и семантика этапов" },
  { key: "users", label: "Сотрудники", hint: "кто отвечает за сделки" },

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
    amount: pick(row, ["amount", "opportunity", "OPPORTUNITY"]) == null || !Number.isFinite(Number(pick(row, ["amount", "opportunity", "OPPORTUNITY"]))) ? null : num(pick(row, ["amount", "opportunity", "OPPORTUNITY"])),
    currency: pick(row, ["currency", "currencyId", "CURRENCY_ID"]) == null ? null : String(pick(row, ["currency", "currencyId", "CURRENCY_ID"])),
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
  const report = (key, detail) => {
    try {
      onProgress(key, detail);
    } catch {
      // прогресс не должен ломать сборку снимка
    }
  };
  const quality = {
    historyAvailable: false,
    activitiesAvailable: false,
    companiesAvailable: false,
    notes: [],
    sources: {},
    detailsComplete: true,
    referenceOnly: true,
  };

  function recordQuality(key, source) {
    quality.sources[key] = source;
    if (!source.complete) {
      quality.detailsComplete = false;
      quality.notes.push(`Неполная выборка: ${key} (${source.received} записей, ${source.reason})`);
    }
  }
  function unavailable(key) {
    recordQuality(key, { complete: false, reason: "unavailable", received: 0, expected: null });
  }
  async function readRows(key, pathname, options) {
    const { rows, quality: source } = await portal.pagedResult(pathname, options);
    recordQuality(key, source);
    return rows;
  }

  report("funnels");
  const rawFunnels = await readRows("funnels", "/deal-categories", { method: "GET", pageSize: 50, maxRows: 500 });
  const funnelRows = rawFunnels.map((row) => ({
    id: num(pick(row, ["id", "categoryId", "ID"])),
    name: String(pick(row, ["name", "title", "NAME"]) ?? "Воронка"),
  }));
  // Пустой или неполный справочник не превращаем в выдуманную воронку.
  if (!quality.sources.funnels.complete) throw new PortalError("protocol_error", "incomplete funnel directory", 502);
  report("funnels", `${funnelRows.length} воронок`);

  report("stages");
  const stages = [];
  for (const funnel of funnelRows) {
    const entityId = funnel.id === 0 ? "DEAL_STAGE" : `DEAL_STAGE_${funnel.id}`;
    try {
      const list = await readRows(`stages:${funnel.id}`, "/statuses/search", { body: { filter: { entityId }, sort: { sort: "asc" } }, pageSize: 50, maxRows: 500 });
      for (const row of list) {
        const stage = normalizeStage(row, funnel.id);
        if (stage.code) stages.push(stage);
      }
    } catch (err) {
      if (isPortalAccessDenied(err)) throw err;
      logger.log(`[snapshot] stages for funnel ${funnel.id} failed: ${err.kind ?? err.message}`);
      unavailable(`stages:${funnel.id}`);
    }
  }
  report("stages", `${stages.length} стадий`);

  report("users");
  let users = [];
  try {
    const rows = await readRows("users", "/users", { method: "GET", params: {}, pageSize: 50, maxRows: 3000 });
    users = rows.map(normalizeUser).filter((u) => u.id);
  } catch (err) {
    if (isPortalAccessDenied(err)) throw err;
    logger.log(`[snapshot] users failed: ${err.kind ?? err.message}`);
    unavailable("users");
  }
  report("users", users.length ? `${users.length} сотрудников` : "нет данных");

  let departmentRows = [];
  try {
    // Справочник отделов отдаётся страницами, поэтому читаем его целиком.
    const list = await readRows("departments", "/departments", { method: "GET", pageSize: 50, maxRows: 2000 });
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
    unavailable("departments");
  }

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

  const sortedDepartments = [...departments.values()].sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name, "ru"));
  return {
    builtAt: new Date().toISOString(), funnels: funnelRows, stages, users,
    departments: sortedDepartments, userById, deals: [], history: [], activities: [],
    activityByDeal: new Map(), stageEnteredAt: new Map(), successEntryByDeal: new Map(),
    failEntryByDeal: new Map(), firstWorkEntry: new Map(), companyById: new Map(),
    quality,
  };
}

// Каждому экрану — минимально необходимый набор источников. Исторические
// переходы читаем в категории и временном окне; связанные сущности — по ID.
const PROFILES = {
  "01": { active: true, closed: "S", history: "sales", recent: true, activities: true, companies: true },
  "02": { closed: "S", previous: true, history: "sales", companies: true },
  "03": { active: true, closed: "S", history: "sales", activities: true, companies: true },
  "04": { active: true, closed: "SF", history: "movement" },
  "05": { history: "cohort", previous: true },
  "06": { active: true, closed: "SF", previous: true, history: "outcomes", activities: true },
  "07": { active: true, closed: "SF", previous: true, history: "outcomes", activities: true, companies: true },
  "08": { active: true, closed: "SF", activities: true, activityReport: true },
  "09": { active: true, history: "movement", activities: true },
  "10": { closed: "SF", previous: true, history: "outcomes", companies: true },
  "11": { active: true, closed: "SF", history: "forecast", training: true, companies: true },
  "12": { closed: "S", history: "sales", companies: true, clientLifetime: true },
};
const DRILLS = {
  sales: { closed: "S", history: "sales", companies: true },
  manager: { closed: "S", history: "sales", companies: true },
  client: { closed: "S", history: "sales", companies: true },
  stage: { active: true, companies: true, history: "movement", activities: true },
  attention: { active: true, history: "movement", activities: true, companies: true },
  potential: { active: true, history: "movement", activities: true, companies: true },
  "no-movement": { active: true, history: "movement", companies: true },
  ids: { direct: true, companies: true, history: "owner", activities: true },
  cohort: { history: "cohort", companies: true },
  activity: { active: true, closed: "SF", activities: true, activityReport: true, companies: true },
  losses: { closed: "F", history: "outcomes", companies: true },
};

const SAFE_ID = n => Number.isSafeInteger(n) && n > 0;
const DETAIL_DEALS_MAX = 4500;
const DETAIL_ACTIVE_MAX = 3000;
const DETAIL_READ_BUDGET = 100;
const DETAIL_DEADLINE_MS = 100_000;
const constraint = values => values.length === 1 ? values[0] : { $in: values };
const idsOf = values => [...new Set(values.map(Number).filter(SAFE_ID))].sort((a,b)=>a-b);
const chunks = (values, size = 500) => Array.from({length:Math.ceil(values.length/size)}, (_,i)=>values.slice(i*size,(i+1)*size));
const contains = (condition, value) => condition === undefined || (typeof condition === "object" ? condition.$in?.includes(value) : condition === value);
const formatRange = (a,b) => ({ $gte:a.toISOString(), $lte:b.toISOString() });
const DAILY_MARGIN_MS = 2 * 86_400_000;
const dateIn = (condition, value) => !condition || (value && value >= condition.$gte && value <= condition.$lte);
const dateNear = (condition, value) => !condition || (value &&
  Date.parse(value) >= Date.parse(condition.$gte) - DAILY_MARGIN_MS &&
  Date.parse(value) <= Date.parse(condition.$lte) + DAILY_MARGIN_MS);
const DEAL_SELECT = ["id","title","categoryId","stageId","stageSemanticId","amount","currency","assignedById","companyId","contactId","createdAt","closedAt","updatedAt"];
const emptyDetails = (reference, quality) => ({
  ...reference, builtAt: new Date().toISOString(), deals: [], history: [], activities: [],
  activityByDeal: new Map(), stageEnteredAt: new Map(), successEntryByDeal: new Map(),
  failEntryByDeal: new Map(), firstWorkEntry: new Map(), companyById: new Map(), quality,
});

export function detailProfile(screen, body = {}) {
  if (screen !== "drill") return PROFILES[screen] ?? null;
  return DRILLS[String(body.mode ?? "sales")] ?? null;
}

export function detailCacheKey(screen, filters, body = {}, version = "") {
  const profile = detailProfile(screen,body);
  return JSON.stringify([version, screen, profile, filters.categoryId, filters.managerId, filters.departmentId,
    filters.allowedCategories ? [...filters.allowedCategories].sort((a,b)=>a-b) : null,
    filters.range.from.toISOString(), filters.range.to.toISOString(), filters.range.prevFrom.toISOString(), filters.range.prevTo.toISOString(),
    screen === "drill" ? [String(body.mode ?? "sales"),String(body.stageId ?? ""),body.mode==="ids"?idsOf((Array.isArray(body.ids)?body.ids:[]).slice(0,500)):null,body.mode==="client"?Number(body.companyId):null] : null]);
}

export async function buildDetailSnapshot(portal, reference, filters, screen, body = {}, { now = new Date() } = {}) {
  const profile = detailProfile(screen,body);
  if (!profile) throw new PortalError("portal_error","unknown detail profile",400);
  const quality = { ...reference.quality, referenceOnly:false, detailsPending:false,
    sources:{...reference.quality.sources}, notes:[...reference.quality.notes],
    historyAvailable:false, activitiesAvailable:false, companiesAvailable:false, activitiesPartial:false };
  const mark = (key, source) => {
    const old = quality.sources[key];
    quality.sources[key] = old ? {
      complete:old.complete && source.complete, reason:old.reason ?? source.reason,
      received:(old.received??0)+(source.received??0), expected:null,
    } : source;
    if (!source.complete) quality.detailsComplete=false;
  };
  const partial = (key, reason) => mark(key,{complete:false,reason,received:0,expected:null});
  let reads=0;
  const readDeadline=Date.now()+DETAIL_DEADLINE_MS;
  const read = async (key,path,options, optional = false) => {
    if (++reads>DETAIL_READ_BUDGET||Date.now()>readDeadline) {partial(key,"request_budget");return [];}
    try {
      const result=await portal.pagedResult(path,{...options,maxPages:Math.min(options.maxPages??40,40)});
      mark(key,result.quality);
      return result.rows;
    } catch (error) {
      if (isPortalAccessDenied(error) || ["cache_expired","context_changed"].includes(error.kind) || !optional) throw error;
      partial(key,"unavailable"); return [];
    }
  };
  const selection = buildAggregateFilter(reference, filters);
  if (selection.invalid) { partial("selection","invalid_filter"); quality.detailsUnavailable=true; return emptyDetails(reference,quality); }
  if (selection.empty) return emptyDetails(reference,quality);
  const base = selection.filter;
  // Даже ADMIN/«все» ограничен перечислением известных воронок; пустой
  // справочник никогда не расширяет запрос. При несовпадении ID отбрасываем строки.
  const categories = reference.funnels.map(f=>Number(f.id)).filter(id=>Number.isSafeInteger(id)&&id>=0&&contains(base.categoryId,id));
  if (!categories.length) {if(base.categoryId!==undefined)partial("selection","unknown_category");return emptyDetails(reference,quality);}
  base.categoryId = constraint(categories);
  if (screen==="drill" && body.mode==="client") {
    const id=Number(body.companyId); if(!SAFE_ID(id)) return emptyDetails(reference,quality);
    base.companyId=id;
  }
  const from = profile.training ? new Date(now.getTime()-365*DAY_MS) : profile.previous ? filters.range.prevFrom : filters.range.from;
  const to = profile.training ? now : filters.range.to;
  const historyFrom = new Date(Math.min(from.getTime(),now.getTime())-180*DAY_MS);
  const historyTo = new Date(Math.max(to.getTime(),now.getTime()));
  quality.historyWindowStart=historyFrom.toISOString();
  if(profile.training)quality.trainingWindowDays=365;
  const dealsById=new Map(), rawHistory=[];
  const matchesCore = (d,f) => SAFE_ID(d.id) && contains(f.id,d.id) && contains(f.categoryId,d.categoryId)
    && contains(f.assignedById,d.assignedById) && contains(f.companyId,d.companyId)
    && contains(f.stageSemanticId,d.stageSemanticId) && contains(f.stageId,d.stageId);
  const matches = (d,f) => matchesCore(d,f) && dateIn(f.closedAt,d.closedAt) && dateIn(f.createdAt,d.createdAt);
  const matchesRoundedDate = (d,f) => matchesCore(d,f) && dateNear(f.closedAt,d.closedAt) && dateNear(f.createdAt,d.createdAt);
  async function search(key, extra, order, maxRows=1500, optional=false) {
    const filter={...base,...extra};
    // Все extra формируются серверным профилем и не могут менять categoryId/assignedById.
    const options={body:{filter,order,select:DEAL_SELECT,autoWindow:false},pageSize:Math.min(500,maxRows),maxRows};
    let rows;
    try { rows=await read(key,"/deals/search",options, false); }
    catch(error) {
      if(isPortalAccessDenied(error)||["cache_expired","context_changed"].includes(error.kind))throw error;
      if(error.code==="UNKNOWN_SELECT_FIELD") {
        const {select,...rest}=options.body;
        rows=await read(key,"/deals/search",{...options,body:rest},optional);
      } else if(optional){partial(key,"unavailable");return [];} else throw error;
    }
    const accepted=[];
    for(const row of rows){
      const deal=normalizeDeal(row);
      if(pick(row,["categoryId","category","CATEGORY_ID"])===null||pick(row,["assignedById","assignedBy","ASSIGNED_BY_ID"])===null){partial(key,"invalid_identity");continue;}
      if(!deal.stageSemanticId) deal.stageSemanticId=reference.stages.find(s=>s.code===deal.stageId&&s.categoryId===deal.categoryId)?.semantic??"";
      if (!matches(deal,filter)) {
        // Портал округляет границы дат до суток: строка чуть вне окна — отбрасываем её.
        if (matchesRoundedDate(deal,filter)) continue;
        partial(key,"filter_mismatch");continue;
      }
      accepted.push(deal);
      if (dealsById.has(deal.id)||dealsById.size<DETAIL_DEALS_MAX)dealsById.set(deal.id,deal);
      else partial(key,"combined_limit");
    }
    return accepted;
  }
  const sem = profile.closed ? constraint([...profile.closed]) : null;
  if(profile.direct) {
    const raw=Array.isArray(body.ids)?body.ids:[];
    if(raw.length>500)partial("directDeals","row_limit");
    const ids=idsOf(raw.slice(0,500));
    for(const batch of chunks(ids))await search("directDeals",{id:constraint(batch)},{id:"asc"},batch.length+1);
  }
  if(profile.active) {
    const stage = screen==="drill"&&body.mode==="stage" ? String(body.stageId??"") : null;
    if (stage!==null&&!stage)return emptyDetails(reference,quality);
    await search("activeDeals",{stageSemanticId:"P",...(stage?{stageId:stage}:{})},{updatedAt:"desc",id:"desc"},DETAIL_ACTIVE_MAX);
  }
  if(profile.closed) await search("closedDeals",{stageSemanticId:sem,closedAt:formatRange(from,to)},{closedAt:"desc",id:"desc"});
  if(profile.recent) {
    // Нам нужны именно 20 последних; наличие следующей страницы — ожидаемо.
    const filter={...base};
    const options={body:{filter,order:{createdAt:"desc",id:"desc"},select:DEAL_SELECT,autoWindow:false},pageSize:20,maxRows:20};
    let answer;
    try { answer=await portal.pagedResult("/deals/search",options); }
    catch(error){
      if(isPortalAccessDenied(error)||["cache_expired","context_changed"].includes(error.kind))throw error;
      if(error.code==="UNKNOWN_SELECT_FIELD"){
        const {select,...rest}=options.body;
        try{answer=await portal.pagedResult("/deals/search",{...options,body:rest});}
        catch(err){if(isPortalAccessDenied(err)||["cache_expired","context_changed"].includes(err.kind))throw err;}
      }
      if(!answer)answer={rows:[],quality:{complete:false,reason:"unavailable",received:0,expected:null}};
    }
    mark("recentDeals",answer.quality.reason==="row_limit"?{...answer.quality,complete:true,reason:null}:answer.quality);
    const recent=[];
    for(const row of answer.rows){const d=normalizeDeal(row);if(pick(row,["categoryId","category","CATEGORY_ID"])!==null&&pick(row,["assignedById","assignedBy","ASSIGNED_BY_ID"])!==null&&matches(d,filter)){recent.push(d.id);if(dealsById.size<DETAIL_DEALS_MAX||dealsById.has(d.id))dealsById.set(d.id,d);else partial("recentDeals","combined_limit");}else partial("recentDeals","filter_mismatch");}
    quality.recentIds=recent;
  }

  if(profile.history) {
    const targeted=profile.history==="owner";
    const selectors=targeted ? [...dealsById.keys()].slice(0,30).map(ownerId=>({ownerId})) : categories.slice(0,30).map(categoryId=>({categoryId}));
    if((targeted?dealsById.size:categories.length)>selectors.length)partial("history","request_limit");
    let remaining=5000;
    for(const selector of selectors) {
      if(remaining===0){partial("history","row_limit");break;}
      const rows=await read("history","/stage-history",{method:"GET",params:{entityType:"deal",...selector,...(!targeted?{createdAfter:historyFrom.toISOString(),createdBefore:historyTo.toISOString()}: {})},pageSize:Math.min(1000,remaining),maxRows:remaining},true);
      remaining-=rows.length;
      for(const raw of rows) {
        const h=normalizeHistory(raw);
        if(!SAFE_ID(h.ownerId)||!h.at||!h.stageId||
           (selector.categoryId!==undefined&&h.categoryId!==selector.categoryId)||
           (selector.ownerId!==undefined&&(h.ownerId!==selector.ownerId||!categories.includes(h.categoryId)))||
           (!targeted&&(h.at<historyFrom.toISOString()||h.at>historyTo.toISOString()))) {partial("history","filter_mismatch");continue;}
        if(!h.semantic)h.semantic=reference.stages.find(s=>s.code===h.stageId&&s.categoryId===h.categoryId)?.semantic??"";
        rawHistory.push(h);
      }
    }
    if(!selectors.length)mark("history",{complete:true,reason:null,received:0,expected:0});
    // История позволяет вернуть сделки, вошедшие в успех/отказ в период,
    // даже если их closedAt лежит вне него; для когорт — кандидаты переходов.
    if(["sales","outcomes","cohort","movement"].includes(profile.history)&&!profile.direct) {
      const relevant=rawHistory.filter(h=>h.at>=from.toISOString()&&h.at<=to.toISOString()&&
        (profile.history==="cohort"||profile.history==="movement"|| (profile.history==="sales"?h.semantic==="S": ["S","F"].includes(h.semantic))));
      const candidateIds=idsOf(relevant.map(h=>h.ownerId)).filter(id=>!dealsById.has(id));
      if(candidateIds.length>3000)partial("historyDeals","row_limit");
      for(const batch of chunks(candidateIds.slice(0,3000))) {
        if(dealsById.size>=DETAIL_DEALS_MAX){partial("historyDeals","combined_limit");break;}
        const extra={id:constraint(batch)};
        if(sem&&profile.history!=="cohort"&&profile.history!=="movement")extra.stageSemanticId=sem;
        if(screen==="09"||screen==="drill"&&["stage","attention","potential","no-movement"].includes(body.mode))extra.stageSemanticId="P";
        if(screen==="drill"&&body.mode==="stage")extra.stageId=String(body.stageId);
        await search("historyDeals",extra,{id:"asc"},batch.length+1,true);
      }
    }
    quality.historyAvailable=quality.sources.history?.complete===true&&quality.sources.historyDeals?.complete!==false;
  }
  if(profile.clientLifetime) {
    // Жизненный цикл — только компании из продаж выбранного периода, не весь
    // справочник; окно 18 месяцев является характеристикой отчёта, не lifetime CRM.
    const companyIds=idsOf([...dealsById.values()].map(d=>d.companyId));
    const since=new Date(Math.min(from.getTime(),now.getTime()-548*DAY_MS));
    quality.clientWindowStart=since.toISOString();
    for(const batch of chunks(companyIds)) {
      if(dealsById.size>=DETAIL_DEALS_MAX){partial("clientDeals","combined_limit");break;}
      await search("clientDeals",{companyId:constraint(batch),stageSemanticId:"S",closedAt:formatRange(since,now)},{closedAt:"desc",id:"desc"},Math.min(1500,DETAIL_DEALS_MAX-dealsById.size),true);
    }
    quality.clientLifetimeLimited=true; partial("clientLifetime","date_window");
  }
  const deals=[...dealsById.values()];
  // Полнота истории по периоду не равна полноте всей жизни сделки.
  const history=rawHistory.filter(h=>dealsById.has(h.ownerId)).sort((a,b)=>a.at.localeCompare(b.at));
  if(profile.history&&profile.history!=="owner"&&deals.some(d=>!d.createdAt||d.createdAt<historyFrom.toISOString())) {
    quality.historyWindowLimited=true;partial("historyContext","history_window");
  }
  const stageSemanticByCode=new Map(reference.stages.map(s=>[s.code,s.semantic]));
  const stageEnteredAt=new Map(),successEntryByDeal=new Map(),failEntryByDeal=new Map(),firstWorkEntry=new Map();
  for(const row of history) {
    const semantic=row.semantic||stageSemanticByCode.get(row.stageId)||"";
    if(semantic==="S")successEntryByDeal.set(row.ownerId,row.at);
    if(semantic==="F")failEntryByDeal.set(row.ownerId,row.at);
    if(semantic==="P"&&!firstWorkEntry.has(row.ownerId))firstWorkEntry.set(row.ownerId,row.at);
    stageEnteredAt.set(row.ownerId,row.at);
  }
  const latestStage=new Map(history.map(h=>[h.ownerId,h.stageId]));
  for(const deal of deals){
    if(deal.stageSemanticId==="S"&&!successEntryByDeal.has(deal.id)&&deal.closedAt)successEntryByDeal.set(deal.id,deal.closedAt);
    if(latestStage.has(deal.id)&&latestStage.get(deal.id)!==deal.stageId)stageEnteredAt.delete(deal.id);
  }

  const activityMap=new Map();
  if(profile.activities) {
    const activityIds=idsOf(deals.filter(d=>profile.activityReport||profile.direct||d.stageSemanticId==="P").map(d=>d.id));
    quality.activityOwnerIds=activityIds;
    const completedFrom=new Date(Math.min(filters.range.from.getTime(),now.getTime()-120*DAY_MS));
    const completedTo=new Date(Math.max(now.getTime(),filters.range.to.getTime()));
    quality.activitiesWindowDays=Math.ceil((completedTo-completedFrom)/DAY_MS);
    let remaining=3000;
    for(const completed of [false,true]) for(const batch of chunks(activityIds)) {
      if(remaining<=0){partial("activities","row_limit");break;}
      const filter={ownerTypeId:2,ownerId:constraint(batch),completed,...(completed?{endTime:formatRange(completedFrom,completedTo)}:{})};
      const rows=await read("activities","/activities/search",{body:{filter,order:{id:"desc"},autoWindow:false},pageSize:Math.min(500,remaining),maxRows:remaining},true);
      remaining-=rows.length;
      for(const row of rows){
        const a=normalizeActivity(row);
        if(!SAFE_ID(a.id)||!batch.includes(a.ownerId)||a.completed!==completed||
           (completed&&!dateIn(filter.endTime,a.endTime??a.createdAt))) {partial("activities","filter_mismatch");continue;}
        activityMap.set(a.id,a);
      }
    }
    if(!activityIds.length)mark("activities",{complete:true,reason:null,received:0,expected:0});
    if(profile.activityReport) {quality.activityDealWindowLimited=true;partial("activityCoverage","deal_window");}
    quality.activitiesAvailable=quality.sources.activities?.complete===true;
    quality.activitiesPartial=!quality.activitiesAvailable||quality.activityDealWindowLimited===true;
  }
  const companyById=new Map();
  if(profile.companies) {
    const companyIds=idsOf(deals.map(d=>d.companyId));
    for(const batch of chunks(companyIds)) {
      const rows=await read("companies","/companies/search",{body:{filter:{id:constraint(batch)},select:["id","title"],order:{id:"asc"}},pageSize:batch.length+1,maxRows:batch.length+1},true);
      for(const raw of rows){const c=normalizeCompany(raw);if(batch.includes(c.id))companyById.set(c.id,c.title);else partial("companies","filter_mismatch");}
    }
    if(!companyIds.length)mark("companies",{complete:true,reason:null,received:0,expected:0});
    if(companyIds.some(id=>!companyById.has(id)))partial("companies","missing_linked_record");
    quality.companiesAvailable=quality.sources.companies?.complete===true;
  }
  const activities=[...activityMap.values()];
  const currencies=[...new Set(deals.map(d=>d.currency).filter(Boolean))];
  quality.mixedCurrencies=currencies.length>1;
  quality.moneyDetailsUnavailable=quality.mixedCurrencies||deals.some(d=>!d.currency||d.amount===null);
  quality.detailCurrency=currencies.length===1&&!quality.moneyDetailsUnavailable?currencies[0]:null;
  // Отдельный маркер: отсутствие связанного источника на экране не означает
  // отсутствие записей в портале.
  return {...reference,builtAt:new Date().toISOString(),deals,history,activities,activityByDeal:groupActivities(activities),
    stageEnteredAt,successEntryByDeal,failEntryByDeal,firstWorkEntry,companyById,quality};
}

export const __testing = { normalizeDeal, normalizeStage, normalizeActivity, normalizeHistory, groupActivities };
