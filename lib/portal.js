// Клиент REST-прокси Битрикс24. Ключ живёт только здесь, на сервере.

export class PortalError extends Error {
  constructor(kind, message, status = null, extra = {}) {
    super(message);
    this.kind = kind;
    this.status = status;
    this.code = extra.code ?? null;
    this.scope = extra.scope ?? null;
    this.userMessage = extra.userMessage ?? null;
    this.switchUrl = extra.switchUrl ?? null;
  }
}

const KIND_BY_CODE = new Map([
  ["MISSING_API_KEY", "no_key"],
  ["TOKEN_MISSING", "no_portal_access"],
  ["SESSION_REQUIRED", "session_required"],
  ["SESSION_APP_MISMATCH", "session_mismatch"],
  ["USER_AUTH_REQUIRED", "session_required"],
  ["INVALID_API_KEY", "denied"],
  ["KEY_INACTIVE", "denied"],
  ["KEY_EXPIRED", "denied"],
  ["PORTAL_CREDENTIALS_REJECTED", "denied"],
  ["NO_PORTAL", "no_portal_access"],
  ["PORTAL_SUSPENDED", "forbidden"],
  ["PORTAL_DELETED", "forbidden"],
  ["PORTAL_BLOCKED", "forbidden"],
  ["SCOPE_DENIED", "scope_denied"],
  ["WRITE_BLOCKED_READONLY_KEY", "read_only_key"],
  ["BITRIX_ACCESS_DENIED", "access_denied"],
  ["B24_TARIFF_RESTRICTION", "tariff"],
]);

function missingScope(message, details) {
  if (typeof details?.requiredScope === "string") return details.requiredScope;
  const m =
    /(?:'|")([\w:-]+(?:\.[\w:-]+)*)(?:'|")/.exec(String(message ?? "")) ||
    /\b(vibe:[\w-]+(?:\.[\w-]+)*)/.exec(String(message ?? "")) ||
    /scope:\s*([\w:-]+(?:\.[\w-]+)*)/i.exec(String(message ?? ""));
  return m ? m[1] : null;
}

// Коды доступа важны даже при ошибке внутри HTTP 200.
const ACCESS_STATUS_BY_CODE = new Map([
  ["MISSING_API_KEY", 401], ["INVALID_API_KEY", 401], ["KEY_INACTIVE", 401],
  ["KEY_EXPIRED", 401], ["TOKEN_MISSING", 401], ["SESSION_REQUIRED", 401],
  ["USER_AUTH_REQUIRED", 401], ["NO_PORTAL", 401],
  ["SESSION_APP_MISMATCH", 403], ["SCOPE_DENIED", 403], ["BITRIX_ACCESS_DENIED", 403],
  ["WRITE_BLOCKED_READONLY_KEY", 403], ["B24_TARIFF_RESTRICTION", 403],
  ["PORTAL_CREDENTIALS_REJECTED", 403], ["PORTAL_SUSPENDED", 403],
  ["PORTAL_DELETED", 403], ["PORTAL_BLOCKED", 403],
  ["ACCOUNT_PENDING_ERASURE", 403],
]);

const OTHER_STATUS_BY_CODE = new Map([
  ["UNKNOWN_SELECT_FIELD", 400], ["INVALID_PARAMS", 400], ["VALIDATION_ERROR", 400],
  ["AGGREGATION_LIMIT_EXCEEDED", 422], ["RATE_LIMITED", 429],
  ["CALLER_RATE_LIMITED", 429], ["BITRIX_UNAVAILABLE", 503],
  ["BITRIX_TIMEOUT", 504], ["INTERNAL_ERROR", 500],
]);

function toPortalError(status, data, { redact = false } = {}) {
  const nested = data?.error && typeof data.error === "object" ? data.error : {};
  const reportedCode = nested.code ?? data?.code ?? null;
  // Для пользовательских вызовов не переносим произвольные поля upstream
  // в ошибки, которые могут быть записаны в журнал или отправлены в UI.
  const code = !redact || KIND_BY_CODE.has(reportedCode) || ACCESS_STATUS_BY_CODE.has(reportedCode) || OTHER_STATUS_BY_CODE.has(reportedCode)
    ? reportedCode : null;
  // При явных HTTP 401/403 не переопределяем статус даже при нетипичном коде.
  const envelopeFailure = status >= 200 && status < 300;
  if (envelopeFailure) status = ACCESS_STATUS_BY_CODE.get(reportedCode) ?? OTHER_STATUS_BY_CODE.get(reportedCode) ?? 502;
  const message = nested.message ?? (typeof data?.error === "string" ? data.error : null) ?? `portal_error_${status}`;
  const details = nested.details ?? data?.details ?? {};
  const userMessage = [nested.userMessage, data?.userMessage].find((v) => typeof v === "string" && v.trim()) ?? null;
  const kind =
    status === 429
      ? "rate_limited"
      : KIND_BY_CODE.get(code) ?? (status === 401 ? "denied" : status === 403 ? "forbidden"
        : envelopeFailure && !OTHER_STATUS_BY_CODE.has(code) ? "protocol_error" : "portal_error");
  const scope = kind === "scope_denied" ? missingScope(message, details) : null;
  return new PortalError(kind, redact ? `portal_error_${status}` : message, status, {
    code,
    userMessage: redact ? null : userMessage,
    scope: redact && !["crm", "user", "department", "placement"].includes(scope) ? null : scope,
  });
}

export function isPortalAccessDenied(error) {
  return error?.status === 401 || error?.status === 403 || ACCESS_STATUS_BY_CODE.has(error?.code);
}

export function createPortalClient({ baseUrl, key, timeoutMs = 180_000, logger = console, authorization = null }) {
  const enabled = Boolean(baseUrl && key);

  async function raw(pathname, { method = "GET", body, params } = {}) {
    if (!enabled) throw new PortalError("no_key", "portal env vars are absent");
    const url = new URL(`${baseUrl.replace(/\/$/, "")}${pathname}`);
    for (const [name, value] of Object.entries(params ?? {})) {
      if (value === undefined || value === null || value === "") continue;
      url.searchParams.set(name, String(value));
    }
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    const startedAt = Date.now();
    let res;
    let text;
    try {
      res = await fetch(url, {
        method,
        headers: {
          "X-Api-Key": key,
          // Keep CRM date filters compatible with REST v2.
          "X-Crm-Api": "v2",
          ...(authorization ? { Authorization: authorization } : {}),
          Accept: "application/json",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: ctl.signal,
        // Запрещаем автоматическое перенаправление запросов с ключом и сессией.
        redirect: "manual",
      });
      text = await res.text();
    } catch (err) {
      // Даже если не удалось прочитать тело, уже полученный отказ не является
      // сетевым сбоем, при котором можно показывать предыдущие данные.
      if (res?.status === 401 || res?.status === 403) {
        throw toPortalError(res.status, null, { redact: !!authorization });
      }
      const kind = err?.name === "AbortError" ? "timeout" : "unreachable";
      throw new PortalError(kind, `${pathname} ${kind} after ${Date.now() - startedAt}ms`);
    } finally {
      clearTimeout(timer);
    }

    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok || parsed?.success === false) {
      const error = toPortalError(res.status, parsed, {
        redact: !!authorization
      });

      const knownEndpoints = [
        "/me",
        "/users/me",
        "/users",
        "/departments",
        "/deal-categories",
        "/statuses/search",
        "/deals/search",
        "/deals/aggregate",
        "/stage-history",
        "/activities/search",
        "/companies/search"
      ];

      const safeCode =
        KIND_BY_CODE.has(error.code) ||
        ACCESS_STATUS_BY_CODE.has(error.code) ||
        OTHER_STATUS_BY_CODE.has(error.code)
          ? error.code
          : null;

      error.diagnostic = {
        endpoint: knownEndpoints.includes(pathname)
          ? pathname
          : "other",
        httpStatus: res.status,
        upstreamStatus: error.status,
        code: safeCode,
        kind: error.kind
      };

      logger.log(
        "[portal] request failed " +
        JSON.stringify(error.diagnostic)
      );

      throw error;
    }
    if (authorization && (!parsed || typeof parsed !== "object" || parsed.success !== true || !Object.hasOwn(parsed, "data"))) {
      throw new PortalError("protocol_error", "invalid portal response", 502);
    }
    logger.log(`[portal] ${method} ${pathname} -> ${res.status} in ${Date.now() - startedAt}ms`);
    return { payload: parsed?.data ?? parsed, meta: parsed?.meta ?? null, success: parsed?.success !== false };
  }

  async function get(pathname, params) {
    return raw(pathname, { method: "GET", params });
  }

  async function post(pathname, body) {
    return raw(pathname, { method: "POST", body });
  }

  // Строгая пагинация: данные и признак их полноты неразделимы.
  async function pagedResult(pathname, { method = "POST", body = {}, params = {}, pageSize = 500, maxRows = 20_000, maxPages = 200 } = {}) {
    if (![pageSize, maxRows, maxPages].every(n => Number.isSafeInteger(n) && n > 0)) {
      throw new RangeError("invalid pagination limits");
    }
    const rows = [];
    let offset = 0;
    let expected = null;
    const seenIds = new Set();
    let reportedTruncation = false;
    const finish = (reason = null) => ({
      rows,
      quality: { complete: reason === null, reason, received: rows.length, expected },
    });
    for (let guard = 0; guard < maxPages; guard += 1) {
      const limit = Math.min(pageSize, maxRows - rows.length);
      let answer;
      try {
        answer = method === "GET"
          ? await get(pathname, { ...params, limit, offset })
          : await post(pathname, { ...body, limit, offset });
      } catch (error) {
        // Первоначальный сбой критического источника не подменяем пустыми данными.
        if (isPortalAccessDenied(error) || rows.length === 0) throw error;
        return finish("page_error");
      }
      if (!Array.isArray(answer.payload)) return finish("invalid_page");
      const page = answer.payload;
      const meta = answer.meta;
      if (meta?.truncated === true) reportedTruncation = true;
      if (Number.isSafeInteger(meta?.total) && meta.total >= 0) {
        if (expected !== null && expected !== meta.total) return finish("total_changed");
        expected = meta.total;
      }
      for (const row of page.slice(0,limit)) {
        const id=row && typeof row==="object" ? (row.id??row.ID) : null;
        if(id!==null&&id!==undefined){
          const key=String(id);
          if(seenIds.has(key))return finish("duplicate_page_record");
          seenIds.add(key);
        }
        rows.push(row);
      }
      if (page.length > limit) return finish("oversized_page");
      const hasMore = meta?.hasMore;
      if (hasMore !== undefined && typeof hasMore !== "boolean") return finish("invalid_metadata");
      if (hasMore === true && page.length === 0) return finish("empty_page");
      if (reportedTruncation) return finish("upstream_truncated");
      if (hasMore === false || (hasMore === undefined && page.length < limit)) {
        if (expected !== null && expected !== rows.length) return finish("total_mismatch");
        if (hasMore === undefined && expected === null) return finish("missing_metadata");
        return finish();
      }
      if (rows.length >= maxRows) return finish("row_limit");
      offset += page.length;
    }
    return finish("page_limit");
  }

  // Совместимый интерфейс для старых потребителей. Снимок использует pagedResult.
  async function paged(pathname, options) {
    return (await pagedResult(pathname, options)).rows;
  }

  return { enabled, raw, get, post, paged, pagedResult };
}
