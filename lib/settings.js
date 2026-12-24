// Настройки доступа к воронкам. Живут в /data рядом с планами: переживают публикацию,
// пишутся атомарно, читаются из памяти. Каждое сохранение поднимает версию и
// оставляет запись в журнале изменений.
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { diffBindings, validateBindings } from "./access.js";

const LOG_LIMIT = 200;

export class SettingsConflict extends Error {
  constructor(current) {
    super("Настройки уже изменил другой администратор");
    this.name = "SettingsConflict";
    this.current = current;
  }
}

export function createSettingsStore({ dataDir, logger = console }) {
  const file = path.join(dataDir, "settings.json");
  const logFile = path.join(dataDir, "settings-log.json");
  let cache = null;
  // Один процесс: каждое read-modify-write выполняется последовательно.
  let tail = Promise.resolve();
  function serialize(fn) {
    const operation = tail.then(fn);
    tail = operation.catch(() => {});
    return operation;
  }
  let logCache = null;

  async function atomicWrite(target, payload) {
    await mkdir(dataDir, { recursive: true });
    const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(payload, null, 2), "utf8");
    await rename(tmp, target);
  }

  async function readState() {
    if (cache) return cache;
    try {
      const parsed = JSON.parse(await readFile(file, "utf8"));
      if (!Number.isSafeInteger(parsed?.version) || parsed.version < 1 || !Array.isArray(parsed?.bindings)) throw new Error("invalid settings store");
      cache ??= {
        version: Number(parsed?.version) || 1,
        bindings: Array.isArray(parsed?.bindings) ? parsed.bindings : [],
        updatedAt: parsed?.updatedAt ?? null,
        updatedBy: parsed?.updatedBy ?? null,
      };
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      cache ??= { version: 1, bindings: [], updatedAt: null, updatedBy: null };
    }
    return cache;
  }

  async function readLog() {
    if (logCache) return logCache;
    try {
      const parsed = JSON.parse(await readFile(logFile, "utf8"));
      logCache ??= Array.isArray(parsed?.entries) ? parsed.entries : [];
    } catch {
      logCache ??= [];
    }
    return logCache;
  }

  async function appendLog(entry) {
    const entries = [...await readLog()];
    entries.push(entry);
    if (entries.length > LOG_LIMIT) entries.splice(0, entries.length - LOG_LIMIT);
    await atomicWrite(logFile, { version: 1, entries });
    logCache = entries;
  }

  return {
    async list() {
      return (await readState()).bindings.slice();
    },

    async state() {
      const current = await readState();
      return {
        version: current.version,
        bindings: current.bindings.slice(),
        updatedAt: current.updatedAt,
        updatedBy: current.updatedBy,
      };
    },

    // Новые записи сначала: так окно настроек показывает свежие правки сверху.
    async log(limit = 20) {
      return (await readLog()).slice(-limit).reverse();
    },

    replace(rawBindings, { funnelIds, updatedBy, expectedVersion = null }) {
      return serialize(async () => {
        const current = await readState();
        if (
          !Number.isSafeInteger(expectedVersion) || expectedVersion !== current.version
        ) {
          throw new SettingsConflict({
            version: current.version,
            updatedAt: current.updatedAt,
            updatedBy: current.updatedBy,
          });
        }
        const bindings = validateBindings(rawBindings, funnelIds);
        const diff = diffBindings(current.bindings, bindings);
        const version = current.version + 1;
        const updatedAt = new Date().toISOString();
        await atomicWrite(file, { version, updatedAt, updatedBy: updatedBy ?? null, bindings });
        cache = { version, bindings, updatedAt, updatedBy: updatedBy ?? null };
        if (diff.added.length || diff.removed.length) {
          try {
            await appendLog({
              at: updatedAt,
              by: updatedBy ?? null,
              added: diff.added,
              removed: diff.removed,
            });
          } catch (error) {
            // Журнал не должен ломать сохранение самих настроек.
            logger.log(`[settings] log write failed: ${error?.message ?? error}`);
          }
        }
        logger.log(`[settings] saved ${bindings.length} bindings by ${updatedBy ?? "?"} (v${version})`);
        return { bindings, version };
      });
    },
  };
}
