// Снимки только в памяти процесса. Ключ — портал + сотрудник + SHA256 сессии.
// Запись не содержит ключ приложения, Bearer или REST-клиент.
import { randomUUID } from "node:crypto";
import { PortalError, isPortalAccessDenied } from "./portal.js";

export function isTemporaryPortalFailure(error) {
  return ["timeout", "unreachable", "rate_limited"].includes(error?.kind) ||
    (error?.kind === "portal_error" && [500, 502, 503, 504].includes(error?.status));
}

export function accessStatus(error) {
  return error?.status === 401 ? 401 : 403;
}

const KEY_FAILURES = new Set([
  "MISSING_API_KEY", "INVALID_API_KEY", "KEY_INACTIVE", "KEY_EXPIRED",
  "TOKEN_MISSING", "NO_PORTAL", "PORTAL_CREDENTIALS_REJECTED",
  "PORTAL_SUSPENDED", "PORTAL_DELETED", "PORTAL_BLOCKED", "SCOPE_DENIED",
]);

export function createSessionCache({ freshProgress, maxEntries = 8, idleMs = 30 * 60_000,
  maxStaleMs = 15 * 60_000, now = Date.now } = {}) {
  const entries = new Map();
  const keyFor = ({ portal, userId, sessionDigest }) => JSON.stringify([portal, userId, sessionDigest]);
  const profileFor = ({ isAdmin, departmentIds }) => JSON.stringify([isAdmin, [...(departmentIds ?? [])].sort()]);
  const expired = () => new PortalError("cache_expired", "Снимок больше не актуален", 503);
  function invalidate(entry, error) {
    entry.invalid = error;
    entry.data = null;
    entry.details?.clear();    entry.readJobs?.clear();
    entry.reference = null;
    entry.referenceAt = 0;
    entry.at = 0;
    entry.error = error;
    entry.progress = freshProgress();
  }
  function remove(key, entry) {
    invalidate(entry, expired());
    entries.delete(key);
  }
  function acquire(identity) {
    for (const [key, entry] of entries) {
      if (now() - entry.touchedAt >= idleMs) remove(key, entry);
    }
    const key = keyFor(identity);
    const profile = profileFor(identity);
    let entry = entries.get(key);
    if (entry && entry.profile !== profile && !entry.invalid) {
      remove(key, entry);
      entry = null;
    }
    if (!entry) {
      if (entries.size >= maxEntries) {
        const [oldKey, old] = [...entries].sort((a, b) => a[1].touchedAt - b[1].touchedAt)[0];
        remove(oldKey, old);
      }
      entry = {
        viewId: randomUUID(), isAdmin: identity.isAdmin, userId: identity.userId, sessionDigest: identity.sessionDigest, portal: identity.portal, profile,
        touchedAt: now(), data: null, details: new Map(), reference: null, referenceAt: 0, at: 0, error: null, invalid: null,
        building: false, progress: freshProgress(), lastDurationMs: null, lastForcedRefreshAt: 0,
        lastAttemptAt: 0, generation: 0, signature: null,
      };
      entries.set(key, entry);
    }
    entry.touchedAt = now();
    return entry;
  }
  function deny(error, { userId, portal } = {}) {
    // Для отказа ключа затрагиваются все пользователи. Иначе очищаем все
    // сессии данного сотрудника (включая параллельные вкладки).
    for (const entry of entries.values()) {
      if (KEY_FAILURES.has(error?.code) || ["key_policy","key_scope_policy","no_key"].includes(error?.kind) || (userId === entry.userId && (!portal || portal === entry.portal))) {
        invalidate(entry, error);
      }
    }
  }
  function expireData(entry) {
    if (entry.reference && now() - entry.referenceAt >= maxStaleMs) { entry.reference = null; entry.referenceAt = 0; }
    if (entry.data && now() - entry.at >= maxStaleMs) {
      entry.data = null;
      entry.details?.clear();      entry.readJobs?.clear();
      entry.at = 0;
      entry.error = expired();
    }
  }
  function failed(entry, error) {
    if (entry.invalid) return;
    if (isPortalAccessDenied(error)) {
      deny(error, entry);
      return;
    }
    entry.error = error;
    if (!isTemporaryPortalFailure(error)) {
      entry.reference = null;
      entry.referenceAt = 0;
      entry.data = null;
      entry.details?.clear();      entry.readJobs?.clear();
      entry.at = 0;
    }
    expireData(entry);
  }
  return { acquire, deny, expireData, failed };
}
