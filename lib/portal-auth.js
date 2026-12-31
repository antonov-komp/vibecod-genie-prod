// Персональный REST-клиент VibeCode. Не использует личный ключ разработки.
// Используется HTTP-маршрутами и персональным кэшем.
import { createHash } from "node:crypto";
import { createPortalClient, PortalError } from "./portal.js";

export const VIBE_API_BASE_URL = "https://vibecode.bitrix24.tech/v1";

export const REQUIRED_READ_SCOPES = ["crm","user","department"];
const READ_GET = new Set(["/me", "/deal-categories", "/users", "/users/me", "/departments", "/stage-history"]);
const READ_POST = new Set(["/statuses/search", "/deals/search", "/deals/aggregate", "/activities/search", "/companies/search"]);

const sessionError = () => new PortalError("session_required", "Необходима сессия сотрудника", 401, { code: "SESSION_REQUIRED" });
const configError = () => new PortalError("no_key", "Не настроен OAuth-ключ приложения или API-адрес", 503);
const mismatchError = () => new PortalError("session_mismatch", "Сессия не соответствует сотруднику или порталу", 403);

function numericUserId(value) {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : null;
}

// Gateway проставляет заголовок целиком с Bearer. Не принимаем массивы,
// несколько значений, пробелы внутри токена и альтернативные заголовки клиента.
export function sessionFromHeaders(headers = {}) {
  const raw = headers["x-vibe-authorization"];
  const match = typeof raw === "string" && /^Bearer (vibe_session_[A-Za-z0-9._~+/-]+=*)$/i.exec(raw);
  if (!match || !match[1].startsWith("vibe_session_")) throw sessionError();
  const userId = numericUserId(headers["x-vibe-user-id"]);
  if (userId === null) throw sessionError();
  const token = match[1];
  return {
    userId,
    authorization: `Bearer ${token}`,
    // Для ключа кэша, а не для журналирования.
    sessionDigest: createHash("sha256").update(token).digest("hex"),
  };
}

export function createUserPortalClient({ baseUrl = VIBE_API_BASE_URL, appKey, authorization, timeoutMs, logger } = {}) {
  if (typeof authorization !== "string" || !/^Bearer vibe_session_[A-Za-z0-9._~+/-]+=*$/.test(authorization)) {
    throw sessionError();
  }
  if (typeof appKey !== "string" || !/^vibe_app_[A-Za-z0-9._~+/-]+=*$/.test(appKey)) throw configError();
  // Полный адрес фиксирован, без произвольных хостов, query, credentials и путей.
  if (typeof baseUrl !== "string" || baseUrl.replace(/\/$/, "") !== VIBE_API_BASE_URL) throw configError();
  const client = createPortalClient({ baseUrl: VIBE_API_BASE_URL, key: appKey, authorization, timeoutMs, logger });
  function check(pathname, method) {
    if (method === "GET" && READ_GET.has(pathname)) return;
    if (method === "POST" && READ_POST.has(pathname)) return;
    throw new PortalError("portal_error", "Операция не разрешена клиенту чтения", 400);
  }
  return {
    enabled: true,
    raw(pathname, options = {}) {
      const method = options.method ?? "GET";
      check(pathname, method);
      return client.raw(pathname, options);
    },
    get(pathname, params) {
      check(pathname, "GET");
      return client.get(pathname, params);
    },
    post(pathname, body) {
      check(pathname, "POST");
      return client.post(pathname, body);
    },
    pagedResult(pathname, options = {}) {
      check(pathname, options.method ?? "POST");
      return client.pagedResult(pathname, options);
    },
    paged(pathname, options = {}) {
      check(pathname, options.method ?? "POST");
      return client.paged(pathname, options);
    },
  };
}

// Проверяем авторизованную личность по данным VibeCode, а не только по
// заголовку с ID. /me без session может ответить 200, но currentUser будет null.
export async function verifyPortalIdentity(client, session, { expectedPortal } = {}) {
  const { payload } = await client.get("/me");
  if (payload?.type !== "oauth_app") throw configError();
  const userId = numericUserId(payload.currentUser?.bitrixUserId);
  if (userId === null) throw sessionError();
  if (userId !== session.userId) throw mismatchError();
  const portal = typeof payload.portal === "string" ? payload.portal.toLowerCase() : "";
  if (!portal || !/^[a-z0-9.-]+$/.test(portal)) throw configError();
  if (expectedPortal && portal !== String(expectedPortal).toLowerCase()) throw mismatchError();
  // Режим READONLY и минимально необходимые скоупы должны быть
  // подтверждены самим API; не делаем CRM-запросы с непроверенным ключом.
  if(payload.accessMode!=="READONLY")throw new PortalError("key_policy","OAuth key must be READONLY",503);
  const scopes=Array.isArray(payload.scopes)?new Set(payload.scopes.filter(scope=>typeof scope==="string")):new Set();
  if(!REQUIRED_READ_SCOPES.every(scope=>scopes.has(scope)))throw new PortalError("key_scope_policy","required read scopes missing",503);
  const scopeList=[...scopes].sort();
  // Проверяем реальный профиль текущего пользователя: роль Gateway не всегда
  // соответствует правам администратора портала. null не выдаёт ADMIN.
  const { payload: profile } = await client.get("/users/me");
  if (numericUserId(profile?.id) !== userId) throw mismatchError();
  if (profile.active !== true) throw new PortalError("access_denied", "Профиль сотрудника не активен или не подтверждён", 403);
  return {
    userId,
    portal,
    isAdmin: profile.isAdmin === true,
    name: [profile.name, profile.lastName].filter(s => typeof s === "string").join(" "),
    departmentIds: (Array.isArray(profile.departmentId) ? profile.departmentId : [profile.departmentId])
      .map(numericUserId).filter(id => id !== null),
    sessionDigest: session.sessionDigest,
    keyPolicy: { type:"oauth_app",accessMode:"READONLY",requiredScopesConfirmed:true,scopes:scopeList },
    // Не возвращаем сам Bearer, ключ или необработанный ответ /me.
  };
}

// Entry point для будущего HTTP middleware: одна и та же сессия одновременно
// определяет REST-клиент, проверенную личность и ключ разделения кэша.
export async function createAuthenticatedPortalContext(headers, { expectedPortal, ...config } = {}) {
  const session = sessionFromHeaders(headers);
  const portalClient = createUserPortalClient({ ...config, authorization: session.authorization });
  const identity = await verifyPortalIdentity(portalClient, session, { expectedPortal });
  return { portalClient, identity };
}
