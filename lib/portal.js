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

function toPortalError(status, data) {
  const nested = data?.error && typeof data.error === "object" ? data.error : {};
  const code = nested.code ?? data?.code ?? null;
  const message = nested.message ?? (typeof data?.error === "string" ? data.error : null) ?? `portal_error_${status}`;
  const details = nested.details ?? data?.details ?? {};
  const userMessage = [nested.userMessage, data?.userMessage].find((v) => typeof v === "string" && v.trim()) ?? null;
  const kind =
    status === 429
      ? "rate_limited"
      : KIND_BY_CODE.get(code) ?? (status === 401 ? "denied" : status === 403 ? "forbidden" : "portal_error");
  return new PortalError(kind, message, status, {
    code,
    userMessage,
    scope: kind === "scope_denied" ? missingScope(message, details) : null,
  });
}

export function createPortalClient({ baseUrl, key, timeoutMs = 180_000, logger = console }) {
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
    try {
      res = await fetch(url, {
        method,
        headers: {
          "X-Api-Key": key,
          Accept: "application/json",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: ctl.signal,
      });
    } catch (err) {
      const kind = err?.name === "AbortError" ? "timeout" : "unreachable";
      throw new PortalError(kind, `${pathname} ${kind} after ${Date.now() - startedAt}ms`);
    } finally {
      clearTimeout(timer);
    }

    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) throw toPortalError(res.status, parsed);
    logger.log(`[portal] ${method} ${pathname} -> ${res.status} in ${Date.now() - startedAt}ms`);
    return { payload: parsed?.data ?? parsed, meta: parsed?.meta ?? null, success: parsed?.success !== false };
  }

  async function get(pathname, params) {
    return raw(pathname, { method: "GET", params });
  }

  async function post(pathname, body) {
    return raw(pathname, { method: "POST", body });
  }

  // Полный обход страниц: закрываемся по meta.hasMore, страхуемся maxRows.
  async function paged(pathname, { method = "POST", body = {}, params = {}, pageSize = 500, maxRows = 20_000 } = {}) {
    const rows = [];
    let offset = 0;
    for (let guard = 0; guard < 200; guard += 1) {
      const answer =
        method === "GET"
          ? await get(pathname, { ...params, limit: pageSize, offset })
          : await post(pathname, { ...body, limit: pageSize, offset });
      const page = Array.isArray(answer.payload) ? answer.payload : [];
      rows.push(...page);
      const hasMore = answer.meta?.hasMore === true || (answer.meta?.hasMore === undefined && page.length >= pageSize);
      if (!hasMore || page.length === 0 || rows.length >= maxRows) break;
      offset += page.length;
    }
    return rows;
  }

  return { enabled, raw, get, post, paged };
}
