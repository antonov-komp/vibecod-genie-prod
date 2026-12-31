import http from "node:http";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as A from "./lib/analytics.js";
import { aggregateTotals, readDealAggregate, buildAggregateFilter } from "./lib/deal-aggregate.js";
import { loadDealAggregates } from "./lib/outcome-summary.js";
import {
  AccessError,
  MAX_BINDINGS,
  allowedFunnels,
  checkCategoryAccess,
  mostActiveCategory,
  planVisibleInScope,
  resolveScope,
} from "./lib/access.js";
import { loadEnvUpwards } from "./lib/env.js";
import { createPlanStore, PlanError } from "./lib/plans.js";
import { PortalError, isPortalAccessDenied } from "./lib/portal.js";
import { createAuthenticatedPortalContext, VIBE_API_BASE_URL } from "./lib/portal-auth.js";
import { accessStatus, createSessionCache, isTemporaryPortalFailure } from "./lib/session-cache.js";
import { createSettingsStore, SettingsConflict } from "./lib/settings.js";
import { buildSnapshot, buildDetailSnapshot, detailProfile, detailCacheKey, SNAPSHOT_STEPS } from "./lib/snapshot.js";
import { createSlots, READ_JOB_TTL_MS as DEFAULT_READ_JOB_TTL_MS, DETAIL_TTL_MS as DEFAULT_DETAIL_TTL_MS, INLINE_WAIT_MS as DEFAULT_INLINE_WAIT_MS } from "./lib/work-queue.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

loadEnvUpwards(__dirname);

const PORT = process.env.PORT || 3000;
const BASE = process.env.VIBE_API_BASE_URL || VIBE_API_BASE_URL;
const KEY = process.env.VIBE_APP_KEY || "";
const DOMAIN = process.env.BITRIX_PORTAL_DOMAIN || "";
const PUBLIC_DIR = path.join(__dirname, "public");
const DATA_DIR = process.env.DATA_DIR || (existsSync("/data") ? "/data" : path.join(__dirname, "data"));
const PORTAL_TIMEOUT_MS = Number(process.env.PORTAL_TIMEOUT_MS || 180_000);
const REFRESH_MS = Math.max(1000, Number(process.env.REFRESH_MS) || 5 * 60_000);
const RETRY_MS = 30_000;
const DETAIL_TTL_MS = Math.max(1000, Number(process.env.DETAIL_TTL_MS) || DEFAULT_DETAIL_TTL_MS);
const READ_JOB_TTL_MS = Math.max(1000, Number(process.env.READ_JOB_TTL_MS) || DEFAULT_READ_JOB_TTL_MS);
const INLINE_WAIT_MS = Math.max(10, Number(process.env.INLINE_WAIT_MS) || DEFAULT_INLINE_WAIT_MS);
const DETAIL_CACHE_MAX = 16;
const DETAIL_STALE_TTL_MS = Math.max(DETAIL_TTL_MS, Number(process.env.DETAIL_STALE_TTL_MS) || 20 * 60_000);
const READ_JOB_MAX = 24;

// Кто имеет право открывать приложение в iframe: платформа Вайбкода и сам портал.
// Широкий `*` отключает защиту от clickjacking, поэтому origin'ы перечислены явно.
const FRAME_ANCESTORS = [
  "'self'",
  "https://vibecode.bitrix24.tech",
  DOMAIN ? `https://${DOMAIN}` : null,
]
  .filter(Boolean)
  .join(" ");
const CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data:; connect-src 'self'; " +
  `frame-ancestors ${FRAME_ANCESTORS}; base-uri 'none'; form-action 'self'`;

// Единственный источник роли — проверенный профиль сотрудника в Bitrix24.
const planStore = createPlanStore({ dataDir: DATA_DIR });
const settingsStore = createSettingsStore({ dataDir: DATA_DIR });
const portalConfig = { appKey: KEY, baseUrl: BASE, expectedPortal: DOMAIN || undefined, timeoutMs: PORTAL_TIMEOUT_MS };

const TEXT_BY_KIND = {
  session_required: "Откройте приложение в Битрикс24: действующая сессия сотрудника не получена.",
  session_mismatch: "Сессия не соответствует сотруднику или порталу. Откройте приложение заново.",
  cache_expired: "Снимок больше не актуален. Обновите страницу.",
  protocol_error: "Портал вернул неожиданный ответ. Данные скрыты до успешного обновления.",
  no_key: "Приложение запущено без ключа приложения — данные портала недоступны.",
  key_policy: "Ключ OAuth-приложения должен работать в подтверждённом режиме READONLY.",
  key_scope_policy: "В ключе OAuth-приложения не подтверждены необходимые права crm, user и department.",
  timeout: "Портал отвечает дольше обычного, данные ещё не обновились. Он под нагрузкой — попробуйте через несколько минут.",
  unreachable: "Не удалось связаться с порталом. Похоже на временный сбой сети.",
  rate_limited: "Слишком много запросов к порталу. Данные обновятся через несколько минут.",
  denied: "Ключ приложения больше не действует: он отозван, истёк или недействителен.",
  no_portal_access:
    "У ключа приложения нет действующего подключения к порталу Битрикс24. Причина видна на странице ключа в кабинете VibeCode; иногда доступ должен выдать администратор портала. Переподключать Битрикс24 не нужно: у приложения свой ключ.",
  scope_denied: "Ключу приложения не хватает права на эти данные.",
  read_only_key: "Ключ приложения открыт только на чтение, поэтому запись не выполнена.",
  access_denied: "Битрикс24 отказал в доступе: у сотрудника, от имени которого работает приложение, нет прав на эти данные.",
  tariff: "Тариф портала Битрикс24 не включает эту возможность.",
  forbidden: "Платформа VibeCode отказала в доступе к данным портала.",
  portal_error: "Портал вернул ошибку при запросе данных.",
};

function failureText(error) {
  if (!error) return null;
  if (error.kind === "scope_denied" && error.scope) return `Ключу приложения не хватает права «${error.scope}».`;
  return TEXT_BY_KIND[error.kind] || TEXT_BY_KIND.portal_error;
}

// ---- фоновая сборка снимка -------------------------------------------------
function freshProgress() {
  return {
    steps: SNAPSHOT_STEPS.map((step) => ({ ...step, status: "pending", detail: "" })),
    startedAt: null,
    finishedAt: null,
    current: null,
  };
}

const cache = createSessionCache({ freshProgress });
const responseEntries = new WeakMap();

function directorySignature(data) {
  return JSON.stringify([
    data.funnels.map((f) => [Number(f.id), f.name]),
    data.stages.map((s) => [s.categoryId, s.code, s.name, s.sort, s.semantic]),
    data.users.map((u) => [u.id, u.name, u.departmentIds]),
    data.departments.map((d) => [String(d.id), d.name, d.sort, d.userIds]),
  ]);
}

async function refresh(snapshot, portal) {
  if (snapshot.building || snapshot.invalid) return;
  snapshot.building = true;
  snapshot.progress = freshProgress();
  snapshot.progress.startedAt = new Date().toISOString();
  const startedAt = Date.now();
  snapshot.lastAttemptAt = startedAt;
  try {
    // Отозванная/вытесненная запись не должна продолжать сборку или публиковать
    // запоздалый результат. Проверяем и между отдельными операциями.
    const guarded = Object.fromEntries(["get", "post", "pagedResult", "raw"].map(method => [method, async (...args) => {
      if (snapshot.invalid) throw snapshot.invalid;
      const result = await portal[method](...args);
      if (snapshot.invalid) throw snapshot.invalid;
      return result;
    }]));
    const data = await buildSnapshot(guarded, {
      onProgress: (key, detail) => {
        if (snapshot.invalid) return;
        const index = snapshot.progress.steps.findIndex((step) => step.key === key);
        if (index < 0) return;
        snapshot.progress.steps.forEach((step, i) => {
          if (i < index && step.status !== "done") step.status = "done";
        });
        const step = snapshot.progress.steps[index];
        step.status = detail ? "done" : "running";
        if (detail) step.detail = detail;
        snapshot.progress.current = detail ? null : key;
      },
    });
    if (snapshot.invalid) return;
    const signature = directorySignature(data);
    if (snapshot.signature != null && snapshot.signature !== signature) {
      snapshot.generation = (snapshot.generation ?? 0) + 1;
      snapshot.details.clear();
      snapshot.readJobs?.clear();
    }
    snapshot.signature = signature;
    snapshot.data = data;
    snapshot.reference = null;
    snapshot.referenceAt = 0;
    snapshot.at = Date.now();
    snapshot.error = null;
    snapshot.lastDurationMs = Date.now() - startedAt;
    snapshot.progress.steps.forEach(step => { step.status = "done"; });
    snapshot.progress.current = null;
  } catch (err) {
    if (snapshot.invalid) return;
    const running = snapshot.progress.steps.find(step => step.status === "running");
    if (running) {
      running.status = "failed";
      running.detail = "не удалось прочитать";
    }
    snapshot.progress.current = null;
    cache.failed(snapshot, err);
    // Не пишем необработанные ошибки/ответы upstream или идентификаторы сессии.
    console.log("[snapshot] refresh failed");
  } finally {
    if (!snapshot.invalid) snapshot.progress.finishedAt = new Date().toISOString();
    snapshot.building = false;
  }
}

function refreshIfDue(snapshot, portal) {
  if (snapshot.invalid || snapshot.building) return;
  const now = Date.now();
  if ((!snapshot.data || now - snapshot.at >= REFRESH_MS) &&
      (!snapshot.lastAttemptAt || now - snapshot.lastAttemptAt >= RETRY_MS)) {
    void refresh(snapshot, portal);
  }
}

// Кэш только точного профиля экрана/периода и версии локального доступа.
// Не хранит ключи или REST-клиент после завершения запроса.
function scheduleWork(snapshot, kind, task) {
  const field = kind === "detail" ? "detailSlots" : "readSlots";
  if (!snapshot[field]) snapshot[field] = createSlots(2);
  return snapshot[field](task);
}
function ensureDetail(snapshot, portal, reference, filters, screen, body, settingsVersion, generation = snapshot.generation) {
  const key = detailCacheKey(screen,filters,body,settingsVersion);
  const now = Date.now();
  const existing=snapshot.details.get(key);
  if(existing) {
    if(existing.pending) return existing;
    if(now-existing.at < (existing.error?RETRY_MS:DETAIL_TTL_MS)) return existing;
    if(existing.refreshing) return existing;
    if(existing.data && !existing.error && existing.generation===generation && now-existing.at < DETAIL_STALE_TTL_MS) {
      // Устаревшая детализация отдаётся сразу, обновление идёт в фоне.
      existing.refreshing = true;
      existing.promise = scheduleWork(snapshot,"detail",() => runDetail(existing));
      return existing;
    }
  }
  snapshot.details.delete(key);
  for (const [k,v] of snapshot.details) {
    if(v.pending||v.refreshing) continue;
    const keepFor = v.data && !v.error && v.generation===generation ? DETAIL_STALE_TTL_MS : DETAIL_TTL_MS;
    if(now-v.at>=keepFor) snapshot.details.delete(k);
  }
  if(snapshot.details.size>=DETAIL_CACHE_MAX){
    let oldestKey=null, oldestAt=Infinity;
    for(const [k,v] of snapshot.details) if(!v.pending&&!v.refreshing&&v.at<oldestAt){oldestAt=v.at;oldestKey=k;}
    if(oldestKey!==null)snapshot.details.delete(oldestKey);
  }
  const entry={pending:true,at:now,data:null,error:null,promise:null,generation,refreshing:false};
  snapshot.details.set(key,entry);
  entry.promise=scheduleWork(snapshot,"detail",() => runDetail(entry));
  return entry;

  async function runDetail(target) {
    const check = () => {
      if(snapshot.invalid)throw snapshot.invalid;
      if(snapshot.generation!==generation||snapshot.details.get(key)!==target)throw new PortalError("cache_expired","detail context changed",503);
    };
    const guarded={pagedResult:async(...args)=>{
      check();
      if(!snapshot.isAdmin&&(await settingsStore.state()).version!==settingsVersion)throw new PortalError("context_changed","settings changed",409);
      const answer=await portal.pagedResult(...args);
      check();
      return answer;
    }};
    try {
      check();
      const data=await buildDetailSnapshot(guarded,scopedSnapshot(reference,filters.scope),filters,screen,body);
      check();
      target.data=data;
      target.error=null;
    } catch(error) {
      // При фоновом обновлении сохраняем прежние данные, если они есть.
      if(!target.data) target.error=error;
      if(isPortalAccessDenied(error))cache.deny(error,snapshot);
    } finally {
      target.pending=false;
      target.refreshing=false;
      target.at=Date.now();
    }
  }
}
async function waitForDetail(entry, timeoutMs = INLINE_WAIT_MS) {
  if (!entry.pending || timeoutMs <= 0) return;

  let timer;

  try {
    await Promise.race([
      entry.promise,
      new Promise(resolve => {
        timer = setTimeout(resolve, timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function pendingDetails(reference, entry) {
  return {...reference,quality:{...reference.quality,referenceOnly:false,detailsComplete:false,
    detailsPending:entry.pending,detailsUnavailable:!!entry.error,
    sources:{...reference.quality.sources,details:{complete:false,reason:entry.pending?"pending":"unavailable"}}}};
}

function ensureReadJob(
  snapshot, reference, settingsVersion, key, portal, work, generation = snapshot.generation
) {
  if (snapshot.invalid) throw snapshot.invalid;

  const jobs = snapshot.readJobs ??= new Map();
  const now = Date.now();

  for (const [id, job] of jobs) {
    if (
      job.generation !== snapshot.generation ||
      job.settingsVersion !== settingsVersion
    ) {
      jobs.delete(id);
      continue;
    }
    if (!job.pending && !job.refreshing) {
      const keepFor = job.data !== null && !job.error ? DETAIL_STALE_TTL_MS : READ_JOB_TTL_MS;
      if (now - job.completedAt >= keepFor) jobs.delete(id);
    }
  }

  const existing = jobs.get(key);
  if (existing) {
    if (existing.pending || existing.refreshing) return existing;
    if (now - existing.completedAt < READ_JOB_TTL_MS) return existing;
    if (existing.data !== null && !existing.error && now - existing.completedAt < DETAIL_STALE_TTL_MS) {
      // Отдаём прежний результат сразу, пересчёт запускаем фоном.
      existing.refreshing = true;
      existing.promise = scheduleWork(snapshot, "read", () => runJob(existing));
      return existing;
    }
  }

  if (jobs.size >= READ_JOB_MAX) {
    let oldestId = null;
    let oldestAt = Infinity;
    for (const [id, job] of jobs) {
      if (!job.pending && !job.refreshing && job.completedAt < oldestAt) {
        oldestAt = job.completedAt;
        oldestId = id;
      }
    }
    if (oldestId !== null) jobs.delete(oldestId);
  }

  const entry = {
    generation,
    settingsVersion,
    pending: true,
    refreshing: false,
    data: null,
    error: null,
    completedAt: 0,
    promise: null
  };

  jobs.set(key, entry);
  entry.promise = scheduleWork(snapshot, "read", () => runJob(entry));
  return entry;

  async function runJob(target) {
    async function check() {
      if (snapshot.invalid) throw snapshot.invalid;

      if (
        snapshot.generation !== generation ||
        jobs.get(key) !== target
      ) {
        throw new PortalError("cache_expired", "read context changed", 503);
      }

      if (
        !snapshot.isAdmin &&
        (await settingsStore.state()).version !== settingsVersion
      ) {
        throw new PortalError("context_changed", "settings changed", 409);
      }
    }

    const guarded = Object.fromEntries(
      ["post", "pagedResult"].map(method => [
        method,
        async (...args) => {
          await check();
          const result = await portal[method](...args);
          await check();
          return result;
        }
      ])
    );

    try {
      await check();
      const result = await work(guarded);
      await check();
      target.data = result;
      target.error = null;
    } catch (error) {
      if (target.data === null) target.error = error;
      if (isPortalAccessDenied(error)) {
        cache.deny(error, snapshot);
      }
    } finally {
      target.pending = false;
      target.refreshing = false;
      target.completedAt = Date.now();
    }
  }
}

async function autoCategory(portal, snap, filters) {
  const ids=snap.funnels.map(f=>Number(f.id)).filter(id=>!filters.allowedCategories||filters.allowedCategories.has(id));
  if(ids.length<2)return filters.categoryId;
  const selection=buildAggregateFilter(snap,{...filters,categoryId:null});
  if(selection.invalid||selection.empty)return filters.categoryId;
  selection.filter.categoryId=ids.length===1?ids[0]:{$in:ids};
  const active=await readDealAggregate(portal,selection,{stageSemanticId:"P"},["categoryId","currency"]);
  if(!active.complete)return filters.categoryId;
  const counts=new Map();
  for(const group of active.groups)counts.set(Number(group.categoryId),(counts.get(Number(group.categoryId))??0)+group.count);
  return ids.sort((a,b)=>(counts.get(b)??0)-(counts.get(a)??0)||a-b)[0];
}

// ---- разбор фильтров -------------------------------------------------------
function defaultCategoryId(snap, allowedIds = null, options = {}) {
  // Показываем не «главную» воронку из настроек, а ту, где действительно идёт работа:
  // пустой экран по умолчанию читается как «приложение не работает».
  // Фильтры менеджера и отдела учитываются, иначе auto открывал бы воронку без его сделок.
  return mostActiveCategory(snap?.funnels ?? [], snap?.deals ?? [], {
    allowed: allowedIds,
    managerId: options.managerId ?? null,
    departmentUserIds: options.departmentUserIds ?? null,
  });
}

function parseFilters(query, snap, scope = null) {
  const allowedSet =
    scope && scope.mode !== "ADMIN" ? new Set((scope.allowed ?? []).map(Number)) : null;
  const range = A.periodRange(
    query.get("preset") || "month",
    new Date(),
    query.get("from"),
    query.get("to"),
  );
  const rawManager = query.get("managerId");
  const managerId = rawManager && rawManager !== "all" ? Number(rawManager) : null;
  const departmentId = query.get("departmentId") || null;
  const rawCategory = query.get("categoryId");
  const categoryId =
    rawCategory === null || rawCategory === "" || rawCategory === "auto"
      ? defaultCategoryId(snap, allowedSet, {
          managerId,
          departmentUserIds: departmentUserIds(snap, departmentId),
        })
      : rawCategory === "all"
        ? null
        : Number(rawCategory);
  return { range, categoryId, managerId, departmentId, allowedCategories: allowedSet, scope };
}

function departmentUserIds(snap, departmentId) {
  if (!departmentId) return null;
  const department = snap.departments?.find((d) => String(d.id) === String(departmentId));
  return department ? new Set(department.userIds.map(Number)) : new Set();
}

function filterDeals(snap, filters) {
  const allowed = departmentUserIds(snap, filters.departmentId);
  return snap.deals.filter((deal) => {
    if (filters.allowedCategories && !filters.allowedCategories.has(Number(deal.categoryId))) return false;
    if (filters.categoryId !== null && filters.categoryId !== undefined && deal.categoryId !== filters.categoryId) {
      return false;
    }
    if (filters.managerId !== null && filters.managerId !== undefined && deal.assignedById !== filters.managerId) {
      return false;
    }
    if (allowed && !allowed.has(deal.assignedById)) return false;
    return true;
  });
}

// ---- кто открыл приложение -------------------------------------------------
async function scopeFor(snap, identity) {
  const bindings = await settingsStore.list();
  const departmentIds = identity.departmentIds;
  const scope = resolveScope(bindings, identity, snap.funnels);
  return { ...scope, departmentIds };
}

function scopedSnapshot(snap, scope) {
  if (scope.mode === "ADMIN") return snap;
  const ids = new Set(scope.allowed.map(Number));
  const deals = snap.deals.filter(d => ids.has(Number(d.categoryId)));
  const dealIds = new Set(deals.map(d => d.id));
  const companyIds = new Set(deals.map(d => d.companyId));
  return {
    ...snap,
    deals,
    funnels: snap.funnels.filter(f => ids.has(Number(f.id))),
    stages: snap.stages.filter(s => ids.has(Number(s.categoryId))),
    history: snap.history.filter(h => dealIds.has(h.ownerId)),
    activities: snap.activities.filter(a => dealIds.has(a.ownerId)),
    companyById: new Map([...snap.companyById].filter(([id]) => companyIds.has(id))),
  };
}

function noAccessBody(scope) {
  return {
    error:
      scope?.mode === "NONE"
        ? "Нет доступа к воронкам. Обратитесь к администратору."
        : "Эта воронка вам не назначена. Обратитесь к администратору.",
    kind: "no_access",
  };
}

// ---- именование и карточки -------------------------------------------------
function managerName(snap, id) {
  if (!id) return "Не назначен";
  return snap.userById?.get(id)?.name || `Сотрудник ${id}`;
}

function companyName(snap, id) {
  if (!id) return "";
  return snap.companyById?.get(id) || `Компания ${id}`;
}

function stageName(snap, stageId, categoryId) {
  const stage = snap.stages.find((s) => s.code === stageId && (categoryId === undefined || s.categoryId === categoryId));
  return stage?.name || stageId || "—";
}

function funnelName(snap, categoryId) {
  return snap.funnels.find((f) => f.id === categoryId)?.name || "Воронка";
}

function dealUrl(id) {
  return DOMAIN ? `https://${DOMAIN}/crm/deal/details/${id}/` : null;
}

function dealCard(snap, deal, now = new Date()) {
  const activity = snap.activityByDeal.get(deal.id);
  return {
    id: deal.id,
    title: deal.title,
    amount: deal.amount,
    currency: deal.currency,
    companyId: deal.companyId,
    company: companyName(snap, deal.companyId),
    managerId: deal.assignedById,
    manager: managerName(snap, deal.assignedById),
    categoryId: deal.categoryId,
    category: funnelName(snap, deal.categoryId),
    stageId: deal.stageId,
    stage: stageName(snap, deal.stageId, deal.categoryId),
    semantic: deal.stageSemanticId,
    createdAt: deal.createdAt,
    closedAt: deal.closedAt,
    updatedAt: deal.updatedAt,
    stageAge: A.stageAgeDays(deal, snap.stageEnteredAt, now),
    lastDoneAt: activity?.lastDoneAt ?? null,
    lastSubject: activity?.lastSubject ?? "",
    activityKnown: snap.quality?.activitiesAvailable===true && snap.quality.activityOwnerIds?.includes(deal.id)===true,
    nextAt: activity?.nextAt ?? null,
    nextSubject: activity?.nextSubject ?? "",
    url: dealUrl(deal.id),
  };
}

function publicProgress(snapshot) {
  if (snapshot.isAdmin) return snapshot.progress;
  return { ...snapshot.progress, steps: snapshot.progress.steps.map(step => ({ ...step, detail: "" })) };
}

// Не публикуем размеры нефильтрованных служебных выборок или ID чужих воронок.
function publicQuality(quality) {
  if (!quality) return null;
  const { sources, notes, recentIds, activityOwnerIds, ...rest } = quality;
  return {
    ...rest,
    notes: [ ...(rest.detailsComplete ? [] : ["Вспомогательная выборка неполна; детализация и выводы по ней ограничены."]),
      ...(rest.historyWindowLimited ? ["История до начала окна недоступна; первый вход и длительности могут быть оценочными."] : []),
      ...(rest.activityDealWindowLimited ? ["Дела считаются по активным и закрытым в выбранном периоде сделкам."] : []),
      ...(rest.clientLifetimeLimited ? ["История клиента ограничена окном отчёта, это не полный срок жизни клиента."] : []),
      ...(rest.moneyDetailsUnavailable ? ["Суммы детализации несопоставимы: разные валюты или неизвестная сумма/валюта."] : []) ],
    sources: Object.fromEntries(Object.entries(sources ?? {}).filter(([key]) => !key.startsWith("stages:"))
      .map(([key, value]) => [key, { complete: value.complete, reason: value.reason }])),
  };
}

function freshness(snapshot) {
  const at = snapshot.at || snapshot.referenceAt;
  return {
    builtAt: at ? new Date(at).toISOString() : null,
    ageMs: at ? Date.now() - at : null,
    detailReady: false,
    detailRefreshMs: DETAIL_TTL_MS,
    building: snapshot.building,
    refreshMs: REFRESH_MS,
    progress: publicProgress(snapshot),
    warning: snapshot.error ? failureText(snapshot.error) : null,
    errorKind: snapshot.error?.kind ?? null,
    quality: publicQuality((snapshot.data ?? snapshot.reference)?.quality),
  };
}

function emptyContext(filters) {
  return {
    range: {
      preset: filters.range.preset,
      from: filters.range.from.toISOString(),
      to: filters.range.to.toISOString(),
      prevFrom: filters.range.prevFrom.toISOString(),
      prevTo: filters.range.prevTo.toISOString(),
      label: filters.range.label,
    },
    filters: {
      categoryId: filters.categoryId,
      managerId: filters.managerId,
      departmentId: filters.departmentId,
    },
  };
}

function compareKnown(current, previous, money = false) {
  const a = money ? current.sum : current.count;
  const b = money ? previous.sum : previous.count;
  if (a === null || b === null || (money && current.currency && previous.currency && current.currency !== previous.currency)) return null;
  return A.comparePeriods(a, b);
}
function aggregateStage(stage, aggregate, activeCurrency) {
  const totals = aggregateTotals(aggregate, group => String(group.stageId) === stage.code && Number(group.categoryId) === stage.categoryId);
  return { ...stage, count: totals.count, sum: totals.currency && activeCurrency && totals.currency !== activeCurrency ? null : totals.sum,
    currencies: totals.currencies, currency: totals.currency };
}
function aggregateStages(rows, aggregate, currency) {
  const stages = [...rows];
  for (const group of aggregate.groups) {
    const categoryId = Number(group.categoryId);
    const code = String(group.stageId);
    if (!stages.some(row => row.code === code && row.categoryId === categoryId)) {
      stages.push({ code, categoryId, name: code, sort: 9999, avgAge: null, medianAge: null, maxAge: null, dealIds: [] });
    }
  }
  return stages.map(stage => aggregateStage(stage, aggregate, currency));
}
function qualityForScreen(snapshot, filters, selected = null) {
  const f = freshness(snapshot);
  if (selected) { f.quality = publicQuality(selected.quality); f.detailReady = !selected.quality.detailsPending && !selected.quality.detailsUnavailable; f.detailBuiltAt = selected.quality.detailsPending ? null : selected.builtAt; }
  if (f.quality && f.quality.closedSince && filters.range.prevFrom < new Date(f.quality.closedSince)) {
    f.quality.detailsComplete = false;
    f.quality.notes = [...f.quality.notes, "Выбранный или сравнительный период выходит за окно детализации."];
  }
  return f;
}

// ---- экраны ----------------------------------------------------------------
async function screen01(snap, filters, now, snapshot, aggregate) {
  const deals = filterDeals(snap, filters);
  const sales = A.salesInPeriod(deals, filters.range, snap.successEntryByDeal);
  const { won, fail, prevWon, open } = aggregate;
  const closedTotal = won.count === null || fail.count === null ? null : won.count + fail.count;
  const winRate = closedTotal ? (won.count / closedTotal) * 100 : null;

  const plans = (await planStore.list()).filter(plan => planVisibleInScope(plan, filters.scope));
  const revenuePlan = A.budgetFact(plans, {
    metric: "REVENUE",
    scopeType: "FUNNEL",
    scopeId: filters.categoryId === null ? "ALL" : filters.categoryId,
    range: filters.range,
  });
  const planCurrency = snap.deals[0]?.currency ?? null;
  const planKnown = won.sum !== null && (!won.currency || won.currency === planCurrency) &&
    filters.managerId == null && !filters.departmentId;
  const revenuePlanFact = planKnown
    ? A.planFact({ plan: revenuePlan, fact: won.sum, range: filters.range, now })
    : { hasPlan: !!revenuePlan, plan: revenuePlan?.target ?? null, fact: null, pct: null, status: "unavailable" };

  const team = A.groupSales(sales, (s) => s.assignedById).map((row) => ({
    managerId: row.key,
    manager: managerName(snap, row.key),
    revenue: row.revenue,
    count: row.count,
    avg: row.avg,
    share: row.share,
  }));

  const funnel = aggregateStages(A.funnelSnapshot(deals, snap.stages, filters.categoryId, snap.stageEnteredAt, now), aggregate.active, open.currency)
    .map(stage => ({ ...stage, share: open.sum && stage.sum !== null ? stage.sum / open.sum * 100 : null }));

  const signals = A.attentionSignals(deals, {
    activityByDeal: snap.activityByDeal,
    stageEnteredAt: snap.stageEnteredAt,
    now,
  });

  return {
    ...emptyContext(filters),
    screen: "01",
    freshness: qualityForScreen(snapshot, filters),
    aggregateQuality: aggregate.quality,
    aggregateCurrency: { won: won.currency, fail: fail.currency, active: open.currency },
    moneyByCurrency: { won: won.currencies, fail: fail.currencies, active: open.currencies },
    kpi: {
      revenue: won.sum,
      revenueDelta: compareKnown(won, prevWon, true),
      salesCount: won.count,
      countDelta: compareKnown(won, prevWon),
      avgCheck: won.avg,
      avgDelta: won.avg === null || prevWon.avg === null || (won.currency && prevWon.currency && won.currency !== prevWon.currency) ? null : A.comparePeriods(won.avg, prevWon.avg),
      winRate,
      plan: revenuePlanFact,
    },
    active: {
      count: open.count,
      sum: open.sum,
      stuck: (snap.quality.detailsPending||snap.quality.detailsUnavailable||!snap.quality.historyAvailable) ? null : signals.find((s) => s.key === "stuck")?.count ?? 0,
    },
    attention: snap.quality.detailsPending||snap.quality.detailsUnavailable ? [] : signals.map(signal=>((["no-next","overdue","silent"].includes(signal.key)&&!snap.quality.activitiesAvailable)||(signal.key==="stuck"&&!snap.quality.historyAvailable))?{...signal,count:null,sum:null,dealIds:[]}:signal),
    dynamics: snap.quality.detailsPending||snap.quality.detailsUnavailable ? [] : A.dynamics(sales, filters.range, "auto"),
    team: team.slice(0, 8),
    funnel,
    outcomes: {
      success: won.count,
      fail: fail.count,
      successSum: won.sum,
      failSum: fail.sum,
    },
    topDeals: A.sortDealsForList(sales).slice(0, 5).map((d) => dealCard(snap, d, now)),
    // Список «последние сделки» — независимо от периода продаж: свежие по дате создания.
    recentDeals: A.recentDeals(deals.filter(d=>snap.quality.recentIds?.includes(d.id)), { limit: 20 }).map((d) => dealCard(snap, d, now)),
  };
}

async function screen02(snap, filters, now, snapshot, aggregate) {
  const deals = filterDeals(snap, filters);
  const sales = A.salesInPeriod(deals, filters.range, snap.successEntryByDeal);
  const prevSales = A.salesInPeriod(
    deals,
    { from: filters.range.prevFrom, to: filters.range.prevTo },
    snap.successEntryByDeal,
  );
  const summary = A.summarizeSales(sales);
  const prev = A.summarizeSales(prevSales);
  const { won, prevWon } = aggregate;
  const avgDelta = won.avg === null || prevWon.avg === null ||
    (won.currency && prevWon.currency && won.currency !== prevWon.currency)
    ? null
    : A.comparePeriods(won.avg, prevWon.avg);

  const byManager = A.groupSales(sales, (s) => s.assignedById).map((row) => ({
    managerId: row.key,
    manager: managerName(snap, row.key),
    revenue: row.revenue,
    count: row.count,
    avg: row.avg,
    median: row.median,
    share: row.share,
  }));
  const byCompany = A.groupSales(sales, (s) => s.companyId || "").map((row) => ({
    companyId: row.key,
    company: companyName(snap, row.key),
    revenue: row.revenue,
    count: row.count,
    share: row.share,
  }));

  return {
    ...emptyContext(filters),
    screen: "02",
    freshness: freshness(snapshot),
    aggregateQuality: aggregate.quality,
    aggregateCurrency: { won: won.currency, prevWon: prevWon.currency },
    moneyByCurrency: { won: won.currencies, prevWon: prevWon.currencies },
    kpi: {
      revenue: won.sum,
      revenueDelta: compareKnown(won, prevWon, true),
      count: won.count,
      countDelta: compareKnown(won, prevWon),
      avg: won.avg,
      avgDelta,
      median: summary.median,
      medianPrev: prev.median,
      max: summary.max,
      topShare: summary.topShare,
      concentrated: summary.concentrated,
    },
    dynamics: A.dynamics(sales, filters.range, "auto"),
    sizeDistribution: A.sizeDistribution(sales),
    byManager,
    byCompany: byCompany.slice(0, 12),
    sales: A.sortDealsForList(sales).slice(0, 300).map((deal) => ({
      ...dealCard(snap, deal, now),
      saleDate: deal.saleDate.toISOString(),
    })),
  };
}

async function screen03(snap, filters, now, snapshot, aggregate) {
  const deals = filterDeals(snap, filters);
  const sales = A.salesInPeriod(deals, filters.range, snap.successEntryByDeal);
  const plans = (await planStore.list()).filter(plan => planVisibleInScope(plan, filters.scope));
  const funnelScope = filters.categoryId === null ? "ALL" : filters.categoryId;
  const { won } = aggregate;

  const revenuePlan = A.budgetFact(plans, {
    metric: "REVENUE",
    scopeType: "FUNNEL",
    scopeId: funnelScope,
    range: filters.range,
  });
  const countPlan = A.budgetFact(plans, {
    metric: "SUCCESS_DEALS_COUNT",
    scopeType: "FUNNEL",
    scopeId: funnelScope,
    range: filters.range,
  });

  const revenue = A.planFact({ plan: revenuePlan, fact: won.sum, range: filters.range, now });
  const count = A.planFact({ plan: countPlan, fact: won.count, range: filters.range, now });

  const managerSales = A.groupSales(sales, (s) => s.assignedById);
  const managerFacts = new Map(managerSales.map((row) => [Number(row.key), row]));
  const managerIds = new Set([...managerFacts.keys()]);
  for (const plan of plans) {
    if (plan.scopeType === "MANAGER") managerIds.add(Number(plan.scopeId));
  }
  const managers = [...managerIds]
    .filter((id) => id)
    .map((id) => {
      const fact = managerFacts.get(id) ?? { revenue: 0, count: 0 };
      const planRevenue = A.budgetFact(plans, {
        metric: "REVENUE",
        scopeType: "MANAGER",
        scopeId: id,
        range: filters.range,
      });
      const planCount = A.budgetFact(plans, {
        metric: "SUCCESS_DEALS_COUNT",
        scopeType: "MANAGER",
        scopeId: id,
        range: filters.range,
      });
      const revenuePF = A.planFact({ plan: planRevenue, fact: fact.revenue, range: filters.range, now });
      const countPF = A.planFact({ plan: planCount, fact: fact.count, range: filters.range, now });
      return {
        managerId: id,
        manager: managerName(snap, id),
        revenue: { ...revenuePF },
        count: { ...countPF },
      };
    })
    .sort((a, b) => b.revenue.fact - a.revenue.fact);

  const gapDeals = A.potentialDeals(deals, {
    stages: snap.stages,
    stageEnteredAt: snap.stageEnteredAt,
    activityByDeal: snap.activityByDeal,
    categoryId: filters.categoryId,
    now,
    limit: 25,
  });

  return {
    ...emptyContext(filters),
    screen: "03",
    freshness: freshness(snapshot),
    aggregateQuality: aggregate.quality,
    aggregateCurrency: { won: won.currency },
    moneyByCurrency: { won: won.currencies },
    plansPresent: Boolean(revenuePlan || countPlan),
    revenue,
    count,
    trajectory: A.pfaTrajectory(sales, filters.range, revenuePlan, now),
    managers,
    gap: {
      hasPlan: Boolean(revenuePlan),
      remaining: revenue.remaining,
      deals: gapDeals.map((deal) => ({ ...dealCard(snap, deal, now), stageAge: deal.stageAge })),
    },
    activePlans: plans
      .filter((p) => p.status !== "CLOSED" && p.periodFrom <= filters.range.to.toISOString().slice(0, 10))
      .slice(0, 40),
  };
}

async function screen04(snap, filters, now, snapshot, aggregate) {
  const deals = filterDeals(snap, filters);
  const active = deals.filter((d) => d.stageSemanticId === "P");
  const stageFilter = (row) => filters.categoryId === null || row.categoryId === filters.categoryId;

  const historyIds = new Set(deals.map((d) => d.id));
  const history = snap.history.filter((row) => historyIds.has(row.ownerId) && stageFilter(row));
  const movement = A.stageMovement(history, filters.range, snap.stages, new Map(deals.map((d) => [d.id, d]))).filter(
    (row) => filters.categoryId === null || row.categoryId === filters.categoryId,
  );
  const snapshotStages = A.funnelSnapshot(deals, snap.stages, filters.categoryId, snap.stageEnteredAt, now);
  const movementByCode = new Map(movement.map((row) => [row.code, row]));
  const { won, fail, prevWon, prevFail, open } = aggregate;
  const stages = aggregateStages(snapshotStages, aggregate.active, open.currency).map(stage => ({ ...stage, movement: movementByCode.get(stage.code) ?? null }));

  const outcomes = A.outcomesInPeriod(deals, filters.range, snap.successEntryByDeal, snap.failEntryByDeal);
  const cycleOf = (rows) => {
    const values = [];
    for (const deal of rows) {
      const start = snap.firstWorkEntry.get(deal.id);
      if (!start) continue;
      values.push(Math.max(0, (new Date(deal.at) - new Date(start)) / A.DAY_MS));
    }
    return {
      avg: values.length ? values.reduce((s, v) => s + v, 0) / values.length : null,
      median: values.length ? A.median(values) : null,
      sample: snap.quality.detailsPending||snap.quality.detailsUnavailable||!snap.quality.historyAvailable ? null : values.length,
    };
  };

  const startedInPeriod = (rows) =>
    rows.filter((deal) => {
      const start = snap.firstWorkEntry.get(deal.id);
      return start && new Date(start) >= filters.range.from;
    }).length;

  const periodHistory = new Set(history.filter((row) => A.inRange(row.at, filters.range.from, filters.range.to)).map((row) => row.ownerId));
  const noMovement = active.filter((deal) => !periodHistory.has(deal.id));

  const ageBuckets = A.ageDistribution(active, (deal) => A.stageAgeDays(deal, snap.stageEnteredAt, now));

  return {
    ...emptyContext(filters),
    screen: "04",
    freshness: qualityForScreen(snapshot, filters),
    aggregateQuality: aggregate.quality,
    aggregateCurrency: { won: won.currency, fail: fail.currency, active: open.currency },
    moneyByCurrency: { won: won.currencies, fail: fail.currencies, active: open.currencies },
    stages,
    totals: {
      activeCount: open.count,
      activeSum: open.sum,
      success: won.count,
      successSum: won.sum,
      fail: fail.count,
      failSum: fail.sum,
      prevSuccess: prevWon.count,
      prevFail: prevFail.count,
    },
    cycle: { success: cycleOf(outcomes.success), fail: cycleOf(outcomes.fail) },
    startedInPeriod: { success: snap.quality.detailsPending ? null : startedInPeriod(outcomes.success), fail: snap.quality.detailsPending ? null : startedInPeriod(outcomes.fail) },
    noMovement: {
      count: snap.quality.detailsPending||snap.quality.detailsUnavailable||!snap.quality.historyAvailable ? null : noMovement.length,
      sum: snap.quality.detailsPending||snap.quality.detailsUnavailable||!snap.quality.historyAvailable ? null : noMovement.reduce((sum, d) => sum + (Number(d.amount) || 0), 0),
    },
    ageBuckets: snap.quality.detailsPending ? [] : ageBuckets,
    historyAvailable: snap.quality.historyAvailable,
  };
}

async function screen05(snap, filters, now, snapshot) {
  const deals = filterDeals(snap, filters);
  const dealsById = new Map(deals.map((deal) => [deal.id, deal]));
  const funnels =
    filters.categoryId === null
      ? snap.funnels.filter((funnel) => deals.some((deal) => deal.categoryId === funnel.id))
      : snap.funnels.filter((funnel) => funnel.id === filters.categoryId);
  const prevRange = { from: filters.range.prevFrom, to: filters.range.prevTo };

  const cohorts = funnels.map((funnel) => {
    const current = A.conversionCohorts(snap.history, snap.stages, dealsById, filters.range, {
      categoryId: funnel.id,
    });
    const previous = A.conversionCohorts(snap.history, snap.stages, dealsById, prevRange, {
      categoryId: funnel.id,
    });
    const prevByKey = new Map(previous.points.map((point) => [point.key, point]));
    return {
      categoryId: funnel.id,
      category: funnel.name,
      stagesCount: current.stagesCount,
      points: current.points.map((point) => ({
        ...point,
        conversionPctPrev: prevByKey.get(point.key)?.conversionPct ?? null,
      })),
      totals: current.totals,
    };
  });

  return {
    ...emptyContext(filters),
    screen: "05",
    freshness: freshness(snapshot),
    cohorts,
    historyAvailable: snap.quality.historyAvailable,
  };
}

async function screen06(snap, filters, now, snapshot) {
  const deals = filterDeals(snap, filters);
  const sales = A.salesInPeriod(deals, filters.range, snap.successEntryByDeal);
  const prevSales = A.salesInPeriod(
    deals,
    { from: filters.range.prevFrom, to: filters.range.prevTo },
    snap.successEntryByDeal,
  );
  const plans = (await planStore.list()).filter(plan => planVisibleInScope(plan, filters.scope));
  const result = A.managerBreakdown(deals, {
    sales,
    prevSales,
    plans,
    range: filters.range,
    now,
    activityByDeal: snap.activityByDeal,
    stageEnteredAt: snap.stageEnteredAt,
    successEntryByDeal: snap.successEntryByDeal,
    failEntryByDeal: snap.failEntryByDeal,
  });

  return {
    ...emptyContext(filters),
    screen: "06",
    freshness: freshness(snapshot),
    managers: result.managers.map((row) => ({
      ...row,
      manager: managerName(snap, row.managerId),
      departmentIds: snap.userById.get(row.managerId)?.departmentIds ?? [],
    })),
    totals: result.totals,
    previous: result.previous,
    sort: "revenue",
    activitiesAvailable: snap.quality.activitiesAvailable,
    activitiesPartial: Boolean(snap.quality.activitiesPartial),
    historyAvailable: snap.quality.historyAvailable,
  };
}

async function screen07(snap, filters, now, snapshot) {
  const managerId = filters.managerId ? Number(filters.managerId) : null;
  const plans = (await planStore.list()).filter(plan => planVisibleInScope(plan, filters.scope));

  if (!managerId) {
    const deals = filterDeals(snap, filters);
    const sales = A.salesInPeriod(deals, filters.range, snap.successEntryByDeal);
    const result = A.managerBreakdown(deals, {
      sales,
      plans,
      range: filters.range,
      now,
      activityByDeal: snap.activityByDeal,
      stageEnteredAt: snap.stageEnteredAt,
      successEntryByDeal: snap.successEntryByDeal,
      failEntryByDeal: snap.failEntryByDeal,
    });
    return {
      ...emptyContext(filters),
      screen: "07",
      freshness: freshness(snapshot),
      needsManager: true,
      managers: result.managers.map((row) => ({
        managerId: row.managerId,
        manager: managerName(snap, row.managerId),
        revenue: row.revenue,
        count: row.count,
        activeCount: row.active.count,
      })),
    };
  }

  const deals = filterDeals(snap, { ...filters, managerId });
  const sales = A.salesInPeriod(deals, filters.range, snap.successEntryByDeal);
  const prevSales = A.salesInPeriod(
    deals,
    { from: filters.range.prevFrom, to: filters.range.prevTo },
    snap.successEntryByDeal,
  );
  const summary = A.summarizeSales(sales);
  const prevSummary = A.summarizeSales(prevSales);
  const outcomes = A.outcomesInPeriod(
    deals,
    filters.range,
    snap.successEntryByDeal,
    snap.failEntryByDeal,
  );
  const prevOutcomes = A.outcomesInPeriod(
    deals,
    { from: filters.range.prevFrom, to: filters.range.prevTo },
    snap.successEntryByDeal,
    snap.failEntryByDeal,
  );
  const closed = outcomes.success.length + outcomes.fail.length;
  const prevClosed = prevOutcomes.success.length + prevOutcomes.fail.length;
  const revenuePlan = A.budgetFact(plans, {
    metric: "REVENUE",
    scopeType: "MANAGER",
    scopeId: managerId,
    range: filters.range,
  });
  const countPlan = A.budgetFact(plans, {
    metric: "SUCCESS_DEALS_COUNT",
    scopeType: "MANAGER",
    scopeId: managerId,
    range: filters.range,
  });
  const active = deals.filter((deal) => deal.stageSemanticId === "P");
  const signals = A.attentionSignals(deals, {
    activityByDeal: snap.activityByDeal,
    stageEnteredAt: snap.stageEnteredAt,
    now,
  });
  const withNext = active.filter((deal) => {
    const next = new Date(snap.activityByDeal.get(deal.id)?.nextAt ?? 0);
    return !Number.isNaN(next.getTime()) && next > now;
  }).length;
  const overdue = active.filter((deal) => {
    const next = new Date(snap.activityByDeal.get(deal.id)?.nextAt ?? 0);
    return !Number.isNaN(next.getTime()) && next <= now;
  }).length;
  const withoutAny = active.filter((deal) => !snap.activityByDeal.get(deal.id)).length;
  const stages = A
    .funnelSnapshot(deals, snap.stages, filters.categoryId, snap.stageEnteredAt, now)
    .map((stage) => ({
      code: stage.code,
      name: stage.name,
      count: stage.count,
      sum: stage.sum,
      medianAge: stage.medianAge,
    }));
  const companies = A.groupSales(sales, (sale) => sale.companyId || "").slice(0, 7).map((row) => ({
    companyId: row.key,
    company: companyName(snap, row.key),
    revenue: row.revenue,
    count: row.count,
    share: row.share,
  }));

  return {
    ...emptyContext(filters),
    screen: "07",
    freshness: freshness(snapshot),
    profile: {
      managerId,
      name: managerName(snap, managerId),
      departmentIds: snap.userById.get(managerId)?.departmentIds ?? [],
      found: Boolean(snap.userById.get(managerId)),
    },
    kpi: {
      revenue: summary.revenue,
      revenueDelta: A.comparePeriods(summary.revenue, prevSummary.revenue),
      count: summary.count,
      countDelta: A.comparePeriods(summary.count, prevSummary.count),
      avg: summary.avg,
      avgDelta: A.comparePeriods(summary.avg, prevSummary.avg),
      winRate: closed ? (outcomes.success.length / closed) * 100 : null,
      plan: {
        revenue: A.planFact({ plan: revenuePlan, fact: summary.revenue, range: filters.range, now }),
        count: A.planFact({ plan: countPlan, fact: summary.count, range: filters.range, now }),
      },
    },
    dynamics: A.dynamics(sales, filters.range, "auto"),
    active: {
      count: active.length,
      sum: active.reduce((sum, deal) => sum + (Number(deal.amount) || 0), 0),
      stages,
    },
    attention: signals,
    discipline: {
      withNextPct: active.length ? (withNext / active.length) * 100 : null,
      overduePct: active.length ? (overdue / active.length) * 100 : null,
      withoutAnyActivity: withoutAny,
    },
    outcomes: {
      success: outcomes.success.length,
      fail: outcomes.fail.length,
      successSum: outcomes.success.reduce((sum, deal) => sum + (Number(deal.amount) || 0), 0),
      failSum: outcomes.fail.reduce((sum, deal) => sum + (Number(deal.amount) || 0), 0),
    },
    topCompanies: companies,
    sales: A.sortDealsForList(sales).slice(0, 50).map((deal) => ({
      ...dealCard(snap, deal, now),
      saleDate: deal.saleDate.toISOString(),
    })),
    largest: A.sortDealsForList(sales).slice(0, 5).map((deal) => dealCard(snap, deal, now)),
    previous: {
      revenue: prevSummary.revenue,
      count: prevSummary.count,
      avg: prevSummary.avg,
      winRate: prevClosed ? (prevOutcomes.success.length / prevClosed) * 100 : null,
    },
    activitiesAvailable: snap.quality.activitiesAvailable,
    historyAvailable: snap.quality.historyAvailable,
  };
}

async function screen08(snap, filters, now, snapshot) {
  const deals = filterDeals(snap, filters);
  const stats = A.activityStats(snap.activities ?? [], deals, filters.range, {
    managerOfDeal: (deal) => deal.assignedById,
    now,
    windowDays: snap.quality.activitiesWindowDays ?? 120,
  });
  return {
    ...emptyContext(filters),
    screen: "08",
    freshness: freshness(snapshot),
    ...stats,
    managers: stats.managers.map((row) => ({
      ...row,
      manager: managerName(snap, row.managerId),
    })),
    activitiesAvailable: snap.quality.activitiesAvailable,
    activitiesPartial: Boolean(snap.quality.activitiesPartial),
  };
}

async function screen09(snap, filters, now, snapshot) {
  const deals = filterDeals(snap, filters);
  const overview = A.controlOverview(deals, {
    activityByDeal: snap.activityByDeal,
    stageEnteredAt: snap.stageEnteredAt,
    history: snap.history,
    range: filters.range,
    now,
    activitiesAvailable: snap.quality.activitiesAvailable,
    historyAvailable: snap.quality.historyAvailable,
  });
  return {
    ...emptyContext(filters),
    screen: "09",
    freshness: freshness(snapshot),
    ...overview,
    byManager: overview.byManager.map((row) => ({
      ...row,
      manager: managerName(snap, row.managerId),
    })),
  };
}

async function screen10(snap, filters, now, snapshot) {
  const deals = filterDeals(snap, filters);
  const report = A.lossBreakdown(deals, snap.history, filters.range, {
    successEntryByDeal: snap.successEntryByDeal,
    failEntryByDeal: snap.failEntryByDeal,
    firstWorkEntry: snap.firstWorkEntry,
    stages: snap.stages,
    prevRange: { from: filters.range.prevFrom, to: filters.range.prevTo },
    now,
  });
  return {
    ...emptyContext(filters),
    screen: "10",
    freshness: freshness(snapshot),
    ...report,
    byManager: report.byManager.map((row) => ({
      ...row,
      manager: managerName(snap, row.managerId),
    })),
    byFunnel: report.byFunnel.map((row) => ({
      ...row,
      category: funnelName(snap, row.categoryId),
    })),
    topLost: report.topLost.map((deal) => dealCard(snap, deal, now)),
    historyAvailable: snap.quality.historyAvailable,
  };
}

async function screen11(snap, filters, now, snapshot) {
  const deals = filterDeals(snap, filters);
  const report = A.forecastReport(deals, snap.stages, snap.history, {
    categoryId: filters.categoryId,
    now,
  });
  const plans = (await planStore.list()).filter(plan => planVisibleInScope(plan, filters.scope));
  const revenuePlan = A.budgetFact(plans, {
    metric: "REVENUE",
    scopeType: "FUNNEL",
    scopeId: filters.categoryId === null ? "ALL" : filters.categoryId,
    range: filters.range,
  });
  return {
    ...emptyContext(filters),
    screen: "11",
    freshness: freshness(snapshot),
    forecast: report.forecast,
    plan: A.planFact({ plan: revenuePlan, fact: report.forecast.weighted, range: filters.range, now }),
    probabilities: report.probabilities,
    byStage: report.byStage.map((row) => ({
      ...row,
      name: stageName(snap, row.code, filters.categoryId ?? undefined),
    })),
    byManager: report.byManager.map((row) => ({
      ...row,
      manager: managerName(snap, row.managerId),
    })),
    topDeals: report.topDeals.map((deal) => ({
      ...dealCard(snap, deal, now),
      probability: deal.probability,
      weighted: deal.weighted,
    })),
    historyAvailable: snap.quality.historyAvailable,
    probabilitySource: report.probabilities.some((row) => row.source === "history")
      ? "history"
      : "linear",
  };
}

async function screen12(snap, filters, now, snapshot) {
  const deals = filterDeals(snap, filters);
  const report = A.clientReport(deals, filters.range, {
    successEntryByDeal: snap.successEntryByDeal,
    companyById: snap.companyById,
    now,
  });
  return {
    ...emptyContext(filters),
    screen: "12",
    freshness: freshness(snapshot),
    ...report,
    companiesAvailable: snap.quality.companiesAvailable,
  };
}

// ---- список сделок для drill-down -----------------------------------------
function dealsPayload(snap, filters, body, now) {
  const deals = filterDeals(snap, filters);
  const mode = String(body.mode ?? "sales");
  let rows = [];
  let label = "";

  if (mode === "sales") {
    rows = A.salesInPeriod(deals, filters.range, snap.successEntryByDeal).map((deal) => ({
      ...dealCard(snap, deal, now),
      saleDate: deal.saleDate.toISOString(),
    }));
    label = "Успешные продажи периода";
  } else if (mode === "stage") {
    const stageId = String(body.stageId ?? "");
    rows = deals.filter((d) => d.stageId === stageId).map((deal) => dealCard(snap, deal, now));
    label = `Сделки на стадии «${stageName(snap, stageId, filters.categoryId ?? undefined)}»`;
  } else if (mode === "attention") {
    const signal = A.attentionSignals(deals, {
      activityByDeal: snap.activityByDeal,
      stageEnteredAt: snap.stageEnteredAt,
      now,
    }).find((s) => s.key === String(body.signal ?? ""));
    const ids = new Set(signal?.dealIds ?? []);
    rows = deals.filter((d) => ids.has(d.id)).map((deal) => dealCard(snap, deal, now));
    label = signal?.title ?? "Требует внимания";
  } else if (mode === "potential") {
    rows = A.potentialDeals(deals, {
      stages: snap.stages,
      stageEnteredAt: snap.stageEnteredAt,
      activityByDeal: snap.activityByDeal,
      categoryId: filters.categoryId,
      now,
      limit: 200,
    }).map((deal) => dealCard(snap, deal, now));
    label = "Активные сделки, способные закрыть разрыв";
  } else if (mode === "no-movement") {
    const ids = new Set(
      snap.history
        .filter((row) => A.inRange(row.at, filters.range.from, filters.range.to))
        .map((row) => row.ownerId),
    );
    rows = deals
      .filter((deal) => deal.stageSemanticId === "P" && !ids.has(deal.id))
      .map((deal) => dealCard(snap, deal, now));
    label = "Активные сделки без движения за период";
  } else if (mode === "ids") {
    const ids = new Set((Array.isArray(body.ids) ? body.ids : []).slice(0, 500).map(Number));
    rows = deals.filter((deal) => ids.has(deal.id)).map((deal) => dealCard(snap, deal, now));
    label = "Сделки";
  } else if (mode === "manager") {
    const managerId = Number(body.managerId ?? 0);
    rows = A.salesInPeriod(deals, filters.range, snap.successEntryByDeal)
      .filter((deal) => deal.assignedById === managerId)
      .map((deal) => ({ ...dealCard(snap, deal, now), saleDate: deal.saleDate.toISOString() }));
    label = `Продажи: ${managerName(snap, managerId)}`;
  } else if (mode === "cohort") {
    const stageCode = String(body.stageCode ?? "");
    const reached = Boolean(body.reached);
    const dealsById = new Map(deals.map((deal) => [deal.id, deal]));
    const funnels =
      filters.categoryId === null
        ? snap.funnels
        : snap.funnels.filter((funnel) => funnel.id === filters.categoryId);
    const ids = new Set();
    for (const funnel of funnels) {
      const result = A.conversionCohorts(snap.history, snap.stages, dealsById, filters.range, {
        categoryId: funnel.id,
      });
      const point = result.points.find((row) => row.code === stageCode);
      if (!point) continue;
      const picked = reached
        ? point.reachedIds
        : point.dealIds.filter((id) => !point.reachedIds.includes(id));
      for (const id of picked) ids.add(id);
    }
    rows = deals.filter((deal) => ids.has(deal.id)).map((deal) => dealCard(snap, deal, now));
    label = `${reached ? "Дошли дальше" : "Не дошли"}: ${
      stageName(snap, stageCode, filters.categoryId ?? undefined)
    }`;
  } else if (mode === "activity") {
    const typeId = Number(body.typeId ?? 0);
    const state = String(body.state ?? "completed");
    const ids = new Set(
      (snap.activities ?? [])
        .filter((act) => {
          if (typeId && Number(act.typeId) !== typeId) return false;
          if (state === "completed") {
            const when = new Date(act.endTime ?? act.createdAt ?? 0);
            return (
              act.completed &&
              !Number.isNaN(when.getTime()) &&
              A.inRange(when, filters.range.from, filters.range.to)
            );
          }
          if (act.completed) return false;
          if (!act.deadline) return false;
          const deadline = new Date(act.deadline);
          if (Number.isNaN(deadline.getTime())) return false;
          return state === "overdue" ? deadline <= now : deadline > now;
        })
        .map((act) => act.ownerId),
    );
    rows = deals.filter((deal) => ids.has(deal.id)).map((deal) => dealCard(snap, deal, now));
    label = `Дела: ${
      state === "completed" ? "завершённые" : state === "overdue" ? "просроченные" : "запланированные"
    }`;
  } else if (mode === "losses") {
    const outcomes = A.outcomesInPeriod(
      deals,
      filters.range,
      snap.successEntryByDeal,
      snap.failEntryByDeal,
    );
    const stageId = String(body.stageId ?? "");
    const managerId = Number(body.managerId ?? 0) || null;
    let lost = outcomes.fail;
    if (managerId) lost = lost.filter((deal) => deal.assignedById === managerId);
    if (stageId) {
      const stageByKey = new Map(snap.stages.map((stage) => [`${stage.categoryId}:${stage.code}`, stage]));
      lost = lost.filter((deal) => {
        const failAt = new Date(deal.at ?? deal.closedAt ?? 0);
        const dealHistory = snap.history
          .filter(
            (row) =>
              row.ownerId === deal.id &&
              new Date(row.at) <= failAt,
          )
          .sort((a, b) => new Date(a.at) - new Date(b.at));
        const last = dealHistory[dealHistory.length - 1];
        const stage = last
          ? stageByKey.get(`${last.categoryId}:${last.stageId}`) ??
            stageByKey.get(`${deal.categoryId}:${last.stageId}`) ??
            snap.stages.find((row) => row.code === last.stageId)
          : null;
        return stage?.semantic === "P" && stage.code === stageId;
      });
    }
    rows = lost.map((deal) => dealCard(snap, deal, now));
    label = "Потерянные сделки";
  } else if (mode === "client") {
    const companyId = Number(body.companyId ?? 0);
    rows = A.salesInPeriod(deals, filters.range, snap.successEntryByDeal)
      .filter((deal) => deal.companyId === companyId)
      .map((deal) => ({ ...dealCard(snap, deal, now), saleDate: deal.saleDate.toISOString() }));
    label = `Клиент: ${companyName(snap, companyId)}`;
  }

  rows.sort((a, b) => (Number(b.amount) || 0) - (Number(a.amount) || 0));
  return {
    label,
    total: rows.length,
    sum: rows.reduce((sum, row) => sum + (Number(row.amount) || 0), 0),
    rows: rows.slice(0, 300),
    truncated: rows.length > 300,
  };
}

// ---- HTTP ------------------------------------------------------------------
const MIME_BY_EXT = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
};

function errorResponse(error) {
  const denied = isPortalAccessDenied(error);
  return {
    status: denied ? accessStatus(error) : 503,
    payload: {
      error: failureText(error),
      kind: error.kind ?? "portal_error",
      accessRevoked: denied,
      dataUnavailable: denied || !isTemporaryPortalFailure(error),
      temporary: !denied && isTemporaryPortalFailure(error),
      ...(error.diagnostic
        ? { diagnostic: error.diagnostic }
        : {}),
    },
  };
}

function sendJson(res, status, payload) {
  const entry = responseEntries.get(res);
  if (entry) {
    cache.expireData(entry);
    const problem = entry.invalid || (entry.error && !entry.data && !isTemporaryPortalFailure(entry.error) ? entry.error : null);
    if (problem) ({ status, payload } = errorResponse(problem));
  }
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

async function readJsonBody(req, limit = 128 * 1024) {
  const type = String(req.headers["content-type"] ?? "");
  if (!type.includes("application/json")) throw new PlanError("Ожидается application/json", 415);
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new PlanError("Слишком большой запрос", 413);
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new PlanError("Некорректный JSON", 400);
  }
}

function snapshotOrWait(res, snapshot, allowReference = false) {
  cache.expireData(snapshot);
  if (snapshot.invalid) {
    const {status, payload} = errorResponse(snapshot.invalid);
    sendJson(res, status, payload);
    return null;
  }
  if (snapshot.data) return snapshot.data;
  if (allowReference && snapshot.reference) return snapshot.reference;
  const kind = snapshot.error?.kind ?? "loading";
  if (kind === "loading") {
    sendJson(res, 202, {
      error: "Данные ещё загружаются. Портал отвечает медленно — обычно это занимает до минуты.",
      kind,
      freshness: freshness(snapshot),
    });
    return null;
  }
  sendJson(res, 503, {
    dataUnavailable: true,
    error: failureText(snapshot.error ?? { kind }),
    kind,
    code: snapshot.error?.code ?? null,
    freshness: freshness(snapshot),
  });
  return null;
}

export const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, "http://localhost");
  } catch {
    res.writeHead(400).end("Bad request");
    return;
  }

  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("Content-Security-Policy", CONTENT_SECURITY_POLICY);

  let identity, snapshot, portal, settingsVersion;
  try {
    if (url.pathname.startsWith("/api/")) {
      const context = await createAuthenticatedPortalContext(req.headers, portalConfig);
      identity = {
        ...context.identity,
        role: context.identity.isAdmin ? "ADMIN" : "USER",
        adminSource: context.identity.isAdmin ? "profile" : null,
        gateway: true,
      };
      portal = context.portalClient;
      snapshot = cache.acquire(identity);
      responseEntries.set(res, snapshot);
      // Несекретный случайный идентификатор представления. При смене сессии,
      // роли, отдела или привязок клиент не должен оставлять прежние данные.
      settingsVersion = identity.isAdmin ? "" : (await settingsStore.state()).version;
      if(snapshot.settingsVersion!==undefined && snapshot.settingsVersion!==settingsVersion) {
        snapshot.details.clear();
        snapshot.readJobs?.clear();
      }
      snapshot.settingsVersion=settingsVersion;
      res.setHeader("X-Pult-Context", snapshot.viewId + ":" + settingsVersion);
      if (snapshot.invalid) {
        const {status, payload} = errorResponse(snapshot.invalid);
        sendJson(res, status, payload);
        return;
      }
      cache.expireData(snapshot);
      refreshIfDue(snapshot, portal);
    }
    const contextCurrent = async () => {
      if(snapshot.invalid)return false;
      if(identity.isAdmin)return true;
      const actual=(await settingsStore.state()).version;
      if(actual===settingsVersion)return true;
      res.setHeader("X-Pult-Context",snapshot.viewId+":"+actual);
      sendJson(res,409,{error:"Изменились назначения воронок. Откройте приложение заново.",kind:"context_changed",dataUnavailable:true});
      return false;
    };
    if (url.pathname === "/api/health") {
      const snapshotInfo = {
        builtAt: snapshot.at ? new Date(snapshot.at).toISOString() : null,
        building: snapshot.building,
        deals: snapshot.data?.deals?.length ?? 0,
        progress: publicProgress(snapshot),
      };
      // Расширенная диагностика — только администратору, без ключа и сессии.
      sendJson(
        res,
        200,
        identity.isAdmin
          ? {
              keyPresent: Boolean(KEY),
              baseUrlPresent: Boolean(BASE),
              portalDomain: DOMAIN || null,
              portalTimeoutMs: PORTAL_TIMEOUT_MS,
              keyPolicy: identity.keyPolicy,
              snapshot: {
                ...snapshotInfo,
                lastError: snapshot.error ? { kind: snapshot.error.kind, code: snapshot.error.code, message: failureText(snapshot.error) } : null,
                history: snapshot.data?.history?.length ?? 0,
                lastDurationMs: snapshot.lastDurationMs,
              },
            }
          : {
              keyPresent: Boolean(KEY),
              baseUrlPresent: Boolean(BASE),
              portalDomain: DOMAIN || null,
              snapshot: { builtAt: snapshotInfo.builtAt, building: snapshotInfo.building, progress: snapshotInfo.progress },
            },
      );
      return;
    }

    // Лёгкий маршрут для экрана загрузки: только шаги и состояние, без данных портала.
    if (url.pathname === "/api/progress") {
      const kind = snapshot.error?.kind ?? null;
      sendJson(res, 200, {
        ok: true,
        ready: Boolean(snapshot.data),
        referenceReady: Boolean(snapshot.data || snapshot.reference),
        dataUnavailable: !snapshot.data && Boolean(snapshot.error),
        building: snapshot.building,
        progress: publicProgress(snapshot),
        builtAt: (snapshot.at || snapshot.referenceAt) ? new Date(snapshot.at || snapshot.referenceAt).toISOString() : null,
        refreshMs: REFRESH_MS,
        warning: snapshot.error ? failureText(snapshot.error) : null,
        kind,
      });
      return;
    }

    // Кто я и что мне разрешено — доступно ещё до готовности снимка.
    if (url.pathname === "/api/me") {
      const snap = snapshot.data ?? snapshot.reference;
      const scope = snap ? await scopeFor(snap, identity) : null;
      const departments = snap
        ? (identity.userId ? identity.departmentIds : [])
            .map((id) => snap.departments.find((d) => String(d.id) === String(id)))
            .filter(Boolean)
            .map((d) => ({ id: d.id, name: d.name }))
        : [];
      sendJson(res, 200, {
        user: {
          id: identity.userId,
          name: identity.name,
          isAdmin: identity.isAdmin,
          role: identity.role,
          adminSource: identity.adminSource,
          gateway: identity.gateway,
        },
        departments,
        scope: scope
          ? {
              mode: scope.mode,
              allowed: scope.allowed,
              funnels: allowedFunnels(snap.funnels, scope),
              reason: scope.reason,
            }
          : null,
        snapshotReady: Boolean(snap),
      });
      return;
    }

    if (url.pathname === "/api/meta") {
      const snap = snapshotOrWait(res, snapshot, true);
      if (!snap) return;
      const scope = await scopeFor(snap, identity);
      const visibleFunnels = allowedFunnels(snap.funnels, scope);
      const visibleIds = new Set(visibleFunnels.map(f => Number(f.id)));
      const visibleDeals = snap.deals.filter(d => visibleIds.has(Number(d.categoryId)));
      sendJson(res, 200, {
        freshness: freshness(snapshot),
        me: {
          id: identity.userId,
          name: identity.name,
          isAdmin: identity.isAdmin,
          role: identity.role,
          adminSource: identity.adminSource,
          departments: (identity.userId ? identity.departmentIds : [])
            .map((id) => snap.departments.find((d) => String(d.id) === String(id)))
            .filter(Boolean)
            .map((d) => ({ id: d.id, name: d.name })),
        },
        scope: { mode: scope.mode, allowed: scope.allowed, reason: scope.reason },
        funnels: visibleFunnels,
        stages: snap.stages.filter(s => visibleIds.has(Number(s.categoryId))),
        managers: snap.users
          .map((u) => ({ id: u.id, name: u.name }))
          .sort((a, b) => a.name.localeCompare(b.name, "ru")),
        departments: snap.departments.map((d) => ({ id: d.id, name: d.name })),
        currency: null,
        totals: {
          deals: null,
          active: null,
          users: snap.users.length,
        },
      });
      return;
    }

    if (url.pathname === "/api/refresh" && req.method === "POST") {
      // Ручное обновление не чаще раза в минуту: иначе кнопкой можно непрерывно
      // нагружать портал, общий с рабочим пространством сотрудников.
      const now = Date.now();
      const throttled = snapshot.building || now - snapshot.lastForcedRefreshAt < 60_000;
      if (!throttled) {
        snapshot.lastForcedRefreshAt = now;
        void refresh(snapshot, portal);
      }
      sendJson(res, 202, { ok: true, throttled, freshness: freshness(snapshot) });
      return;
    }

    if (url.pathname.startsWith("/api/screen/")) {
      const screen = url.pathname.split("/").pop();
      const snap = snapshotOrWait(res, snapshot, screen === "01" || screen === "04");
      if (!snap) return;
      const generation = snapshot.generation;
      const inlineDeadline = Date.now() + INLINE_WAIT_MS;
      const waitLeft = () => Math.max(0, inlineDeadline - Date.now());
      const scope = await scopeFor(snap, identity);
      if (scope.mode === "NONE") {
        sendJson(res, 403, { ...noAccessBody(scope), scope: { mode: scope.mode } });
        return;
      }
      const filters = parseFilters(url.searchParams, snap, scope);
      const rawCategory=url.searchParams.get("categoryId");
      if (!rawCategory || rawCategory === "auto") {
        const autoKey = "auto:" + detailCacheKey(
          "01",
          {...filters, categoryId:null},
          {},
          settingsVersion
        );

        const job = ensureReadJob(
          snapshot, snap, settingsVersion, autoKey,
          portal, guarded => autoCategory(guarded, snap, filters), generation
        );

        await waitForDetail(job, waitLeft());

        if (snapshot.invalid) throw snapshot.invalid;
        if (!(await contextCurrent())) return;

        if (job.pending || job.generation !== snapshot.generation) {
          sendJson(res, 202, {
            kind: "query_pending",
            error: "Данные ещё готовятся.",
            retryAfterMs: 1500,
            freshness: freshness(snapshot),
          });
          return;
        }

        if (job.error) throw job.error;

        filters.categoryId = job.data;
      }
      const requested = filters.categoryId;
      if (requested !== null && scope.mode !== "ADMIN" && !scope.allowed.map(Number).includes(Number(requested))) {
        sendJson(res, 403, { ...noAccessBody(scope), scope: { mode: scope.mode } });
        return;
      }
      const now = new Date();
      const builder = {
        "01": screen01,
        "02": screen02,
        "03": screen03,
        "04": screen04,
        "05": screen05,
        "06": screen06,
        "07": screen07,
        "08": screen08,
        "09": screen09,
        "10": screen10,
        "11": screen11,
        "12": screen12,
      }[screen];
      if (!builder) {
        sendJson(res, 404, { error: "Экран пока не реализован" });
        return;
      }
      const scoped = scopedSnapshot(snap, scope);
      // Агрегаты независимы от медленной выборки и не ждут её.
      const aggregateScreen=["01","02","03","04"].includes(screen);
      const detail = ensureDetail(snapshot,portal,snap,filters,screen,{},settingsVersion,generation);
      let aggregate = null;

      if (aggregateScreen) {
        const aggregateKey = "aggregate:" + detailCacheKey(
          "01", filters, {}, settingsVersion
        );

        const job = ensureReadJob(
          snapshot, snap, settingsVersion, aggregateKey,
          portal,
          guarded => loadDealAggregates(guarded, scoped, filters), generation
        );

        await waitForDetail(job, waitLeft());

        if (snapshot.invalid) throw snapshot.invalid;
        if (!(await contextCurrent())) return;

        if (job.pending || job.generation !== snapshot.generation) {
          sendJson(res, 202, {
            kind: "query_pending",
            error: "Данные ещё готовятся.",
            retryAfterMs: 1500,
            freshness: freshness(snapshot),
          });
          return;
        }

        if (job.error) throw job.error;

        aggregate = job.data;
      }
      if (aggregateScreen) {
        await waitForDetail(detail, waitLeft());
        if (snapshot.invalid) throw snapshot.invalid;
        if (!(await contextCurrent())) return;
        if (detail.generation !== snapshot.generation || detail.error?.kind === "cache_expired") {
          sendJson(res, 202, {
            kind: "detail_pending",
            error: "Подготавливаем детализацию экрана.",
            retryAfterMs: 1500,
            freshness: freshness(snapshot),
          });
          return;
        }
      } else {
        await waitForDetail(detail, waitLeft());
        if (snapshot.invalid) throw snapshot.invalid;
        if (!(await contextCurrent())) {
          if (snapshot.invalid) throw snapshot.invalid;
          return;
        }
        if (detail.pending || detail.generation !== snapshot.generation) {
          sendJson(res, 202, {
            kind: "detail_pending",
            error: "Подготавливаем детализацию экрана.",
            retryAfterMs: 1500,
            freshness: freshness(snapshot),
          });
          return;
        }
      }
      if(snapshot.invalid)throw snapshot.invalid;
      if(!aggregateScreen&&detail.error){
        if(!(await contextCurrent())){if(snapshot.invalid)throw snapshot.invalid;return;}
        if(detail.error.kind === "cache_expired"){
          sendJson(res, 202, {
            kind: "detail_pending",
            error: "Подготавливаем детализацию экрана.",
            retryAfterMs: 1500,
            freshness: freshness(snapshot),
          });
          return;
        }
        throw detail.error;
      }
      const detailSnap=detail.data??pendingDetails(scoped,detail);
      if(!aggregateScreen&&detailSnap.quality.detailsUnavailable){sendJson(res,422,{error:"Не удалось определить достоверную область детализации",kind:"invalid_filter",quality:publicQuality(detailSnap.quality)});return;}
      const incompatible=detailSnap.quality.moneyDetailsUnavailable===true;
      const safeDetail=incompatible ? {...scoped,quality:{...detailSnap.quality,detailsUnavailable:true}} : detailSnap;
      const result = incompatible&&!aggregateScreen ? {...emptyContext(filters),screen,detailMoneyUnavailable:true}
        : await builder(safeDetail, filters, now, snapshot, aggregate);
      result.freshness = qualityForScreen(snapshot, filters, incompatible?{...detailSnap,quality:{...detailSnap.quality,detailsUnavailable:true}}:detailSnap);
      if(!(await contextCurrent())){if(snapshot.invalid)throw snapshot.invalid;return;}
      sendJson(res, 200, result);
      return;
    }

    if (url.pathname === "/api/deals" && req.method === "POST") {
      const snap = snapshotOrWait(res, snapshot);
      if (!snap) return;
      const generation = snapshot.generation;
      const inlineDeadline = Date.now() + INLINE_WAIT_MS;
      const waitLeft = () => Math.max(0, inlineDeadline - Date.now());
      const body = await readJsonBody(req);
      const scope = await scopeFor(snap, identity);
      if (scope.mode === "NONE") {
        sendJson(res, 403, noAccessBody(scope));
        return;
      }
      const allowedSet = scope.mode === "ADMIN" ? null : new Set(scope.allowed.map(Number));
      const managerId = body.managerId ? Number(body.managerId) : null;
      const departmentId = body.departmentId || null;
      const filters = {
        range: A.periodRange(body.preset || "month", new Date(), body.from, body.to),
        categoryId:
          body.categoryId === undefined || body.categoryId === null || body.categoryId === "auto"
            ? defaultCategoryId(snap, allowedSet, {
                managerId,
                departmentUserIds: departmentUserIds(snap, departmentId),
              })
            : body.categoryId === "all"
              ? null
              : Number(body.categoryId),
        managerId,
        departmentId,
        allowedCategories: allowedSet,
        scope,
      };
      if (
        filters.categoryId !== null &&
        allowedSet &&
        !allowedSet.has(Number(filters.categoryId))
      ) {
        sendJson(res, 403, noAccessBody(scope));
        return;
      }
      if(!detailProfile("drill",body)){sendJson(res,400,{error:"Неизвестный режим детализации"});return;}
      if (body.categoryId === undefined || body.categoryId === null || body.categoryId === "auto") {
        const autoKey = "auto:" + detailCacheKey(
          "01",
          {...filters, categoryId:null},
          {},
          settingsVersion
        );

        const job = ensureReadJob(
          snapshot, snap, settingsVersion, autoKey,
          portal, guarded => autoCategory(guarded, snap, filters), generation
        );

        await waitForDetail(job, waitLeft());

        if (snapshot.invalid) throw snapshot.invalid;
        if (!(await contextCurrent())) return;

        if (job.pending || job.generation !== snapshot.generation) {
          sendJson(res, 202, {
            kind: "query_pending",
            error: "Данные ещё готовятся.",
            retryAfterMs: 1500,
            freshness: freshness(snapshot),
          });
          return;
        }

        if (job.error) throw job.error;

        filters.categoryId = job.data;
      }
      const detail=ensureDetail(snapshot,portal,snap,filters,"drill",body,settingsVersion,generation);

      await waitForDetail(detail, waitLeft());

      if (snapshot.invalid) throw snapshot.invalid;
      if (!(await contextCurrent())) return;

      if (detail.pending || detail.generation !== snapshot.generation) {
        sendJson(res, 202, {
          kind: "detail_pending",
          error: "Данные ещё готовятся.",
          retryAfterMs: 1500,
          freshness: freshness(snapshot),
        });
        return;
      }
      if(snapshot.invalid)throw snapshot.invalid;
      if(detail.error){
        if(!(await contextCurrent())){if(snapshot.invalid)throw snapshot.invalid;return;}
        if(detail.error.kind === "cache_expired"){
          sendJson(res, 202, {
            kind: "detail_pending",
            error: "Данные ещё готовятся.",
            retryAfterMs: 1500,
            freshness: freshness(snapshot),
          });
          return;
        }
        throw detail.error;
      }
      if(detail.data.quality.detailsUnavailable){sendJson(res,422,{error:"Не удалось определить достоверную область детализации",kind:"invalid_filter",quality:publicQuality(detail.data.quality)});return;}
      const q=detail.data.quality;
      if((body.mode==="no-movement"&&!q.historyAvailable)||(body.mode==="attention"&&(["no-next","overdue","silent"].includes(body.signal)&&!q.activitiesAvailable||body.signal==="stuck"&&!q.historyAvailable))){
        sendJson(res,422,{error:"Источник детализации неполон; список не может подтвердить отсутствие действия или движения.",quality:publicQuality(q)});return;
      }
      const result=dealsPayload(detail.data,filters,body,new Date());
      if(detail.data.quality.moneyDetailsUnavailable)result.sum=null;
      result.quality=qualityForScreen(snapshot,filters,detail.data).quality;
      if(!(await contextCurrent())){if(snapshot.invalid)throw snapshot.invalid;return;}
      sendJson(res,200,result);
      return;
    }

    // ---- менеджер настроек: только ADMIN платформы -------------------------
    if (url.pathname === "/api/settings" && (req.method === "GET" || req.method === "PUT")) {
      if (!identity.isAdmin) {
        sendJson(res, 403, {
          error: "Режим доступен только администратору",
          kind: "admin_only",
        });
        return;
      }
      const snap = snapshotOrWait(res, snapshot);
      if (!snap) return;
      if (req.method === "GET") {
        const state = await settingsStore.state();
        sendJson(res, 200, {
          version: state.version,
          updatedAt: state.updatedAt,
          updatedBy: state.updatedBy,
          bindings: state.bindings,
          log: await settingsStore.log(20),
          limits: { bindings: MAX_BINDINGS },
          funnels: snap.funnels,
          departments: snap.departments.map((d) => ({ id: d.id, name: d.name, users: d.userIds.length })),
          users: snap.users
            .map((u) => ({ id: u.id, name: u.name, departmentIds: u.departmentIds }))
            .sort((a, b) => a.name.localeCompare(b.name, "ru")),
        });
        return;
      }
      const body = await readJsonBody(req);
      const funnelIds = new Set(snap.funnels.map((f) => Number(f.id)));
      try {
        const saved = await settingsStore.replace(body.bindings, {
          funnelIds,
          updatedBy: identity.name || identity.userId || "unknown",
          expectedVersion: body.version ?? null,
        });
        sendJson(res, 200, { bindings: saved.bindings, version: saved.version });
      } catch (error) {
        if (error instanceof SettingsConflict) {
          sendJson(res, 409, {
            error: "Настройки уже изменил другой администратор. Перезагрузите их и повторите.",
            kind: "stale_settings",
            version: error.current.version,
            updatedAt: error.current.updatedAt,
            updatedBy: error.current.updatedBy,
          });
          return;
        }
        if (error instanceof AccessError) {
          sendJson(res, error.status || 409, { error: error.message, kind: "invalid_bindings" });
          return;
        }
        throw error;
      }
      return;
    }

    // Проверка эффекта: что именно увидит выбранный сотрудник с текущими привязками.
    if (url.pathname === "/api/settings/preview" && req.method === "GET") {
      if (!identity.isAdmin) {
        sendJson(res, 403, { error: "Режим доступен только администратору", kind: "admin_only" });
        return;
      }
      const snap = snapshotOrWait(res, snapshot);
      if (!snap) return;
      const userId = Number(url.searchParams.get("userId"));
      if (!Number.isFinite(userId) || userId <= 0) {
        sendJson(res, 400, { error: "Укажите сотрудника", kind: "bad_user" });
        return;
      }
      const user = snap.users.find((u) => Number(u.id) === userId);
      if (!user) {
        sendJson(res, 404, { error: "Сотрудник не найден", kind: "user_not_found" });
        return;
      }
      const departmentIds = (user.departmentIds ?? []).map(Number);
      const bindings = await settingsStore.list();
      const scope = resolveScope(bindings, { userId, departmentIds, isAdmin: false }, snap.funnels);
      const personal = bindings.filter(
        (b) => b.targetType === "USER" && Number(b.targetId) === userId,
      );
      const departmentBindings = bindings.filter(
        (b) => b.targetType === "DEPARTMENT" && departmentIds.includes(Number(b.targetId)),
      );
      const personalFunnels = new Set(personal.map((b) => Number(b.categoryId)));
      sendJson(res, 200, {
        user: {
          id: user.id,
          name: user.name,
          departments: snap.departments
            .filter((d) => departmentIds.includes(Number(d.id)))
            .map((d) => d.name),
        },
        mode: scope.mode,
        reason: scope.reason ?? null,
        funnels: allowedFunnels(snap.funnels, scope).map((f) => ({ id: f.id, name: f.name })),
        personal: personal.map((b) => Number(b.categoryId)),
        department: departmentBindings.map((b) => Number(b.categoryId)),
        // Воронки, где личная привязка перекрывает привязку отдела.
        overlap: departmentBindings
          .map((b) => Number(b.categoryId))
          .filter((id) => personalFunnels.has(id)),
      });
      return;
    }

    if (url.pathname === "/api/plans" && req.method === "GET") {
      const plans = await planStore.list();
      if (identity.isAdmin) {
        sendJson(res, 200, { plans });
        return;
      }
      const snap = snapshotOrWait(res, snapshot);
      if (!snap) return;
      const scope = await scopeFor(snap, identity);
      sendJson(res, 200, { plans: plans.filter((plan) => planVisibleInScope(plan, scope)) });
      return;
    }
    if (url.pathname === "/api/plans" && req.method === "POST") {
      const body = await readJsonBody(req);
      const scopeType = String(body.scopeType ?? "FUNNEL").toUpperCase();
      if (!identity.isAdmin) {
        // Планы по менеджерам и отделам — управленческие: их создаёт только администратор.
        if (scopeType !== "FUNNEL") {
          sendJson(res, 403, {
            error: "Создавать планы по менеджерам и отделам может только администратор",
            kind: "admin_only",
          });
          return;
        }
        const snap = snapshotOrWait(res, snapshot);
        if (!snap) return;
        const scope = await scopeFor(snap, identity);
        const check = checkCategoryAccess(
          body.scopeId === "ALL" ? null : Number(body.scopeId),
          scope,
        );
        if (!check.ok) {
          sendJson(res, 403, noAccessBody(scope));
          return;
        }
      }
      sendJson(res, 201, { plan: await planStore.create(body) });
      return;
    }

    const planMatch = /^\/api\/plans\/(\d+)(\/copy)?$/.exec(url.pathname);
    if (planMatch) {
      // Изменение и удаление планов — управленческая операция: проверяем роль
      // на сервере, а не только скрываем кнопки в интерфейсе.
      if (!identity.isAdmin) {
        sendJson(res, 403, { error: "Изменять планы может администратор", kind: "admin_only" });
        return;
      }
      const id = Number(planMatch[1]);
      if (planMatch[2] && req.method === "POST") {
        const body = await readJsonBody(req);
        sendJson(res, 201, { plan: await planStore.copy(id, body) });
        return;
      }
      if (req.method === "PATCH") {
        const body = await readJsonBody(req);
        sendJson(res, 200, { plan: await planStore.update(id, body) });
        return;
      }
      if (req.method === "DELETE") {
        await planStore.remove(id);
        sendJson(res, 200, { ok: true });
        return;
      }
    }

    if (url.pathname.startsWith("/api/")) {
      sendJson(res, 404, { error: "Неизвестный маршрут" });
      return;
    }

    // статика — только из public/
    let rel;
    try {
      rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" }).end("Bad request");
      return;
    }
    const isDotfile = rel.split("/").some((seg) => seg.startsWith("."));
    const filePath = path.resolve(PUBLIC_DIR, rel);
    const insidePublic = filePath === PUBLIC_DIR || filePath.startsWith(PUBLIC_DIR + path.sep);
    if (isDotfile || !insidePublic) {
      res.writeHead(403).end("Forbidden");
      return;
    }
    try {
      const file = await readFile(filePath);
      const type = MIME_BY_EXT[path.extname(filePath).toLowerCase()] || "application/octet-stream";
      res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-cache" });
      res.end(file);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("Страница не найдена");
    }
  } catch (err) {
    if (err instanceof PlanError) {
      sendJson(res, err.status ?? 400, { error: err.message });
      return;
    }
    if (err instanceof PortalError) {
      if (isPortalAccessDenied(err) || ["key_policy","key_scope_policy","no_key"].includes(err.kind)) {
        const rawId = req.headers["x-vibe-user-id"];
        const userId = identity?.userId ?? (typeof rawId === "string" && /^\d+$/.test(rawId) ? Number(rawId) : null);
        cache.deny(err, { userId });
      }
      const {status, payload} = errorResponse(err);
      sendJson(res, status, payload);
      return;
    }
    console.error("[server] unhandled error");
    sendJson(res, 500, { error: "Внутренняя ошибка сервера", dataUnavailable: true });
  }
});

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  server.listen(PORT, () => console.log(`[pult] listening on ${PORT}`));
}
