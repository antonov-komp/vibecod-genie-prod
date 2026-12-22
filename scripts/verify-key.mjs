// Проверка перед подачей на компетенцию. Значение ключа не выводится.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnvUpwards } from "../lib/env.js";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
loadEnvUpwards(root);
const key = process.env.BITRIX_API_KEY;
const base = process.env.BITRIX_API_BASE_URL;

function git(args, input) {
  const result = spawnSync("git", args, {
    cwd: root,
    input,
    maxBuffer: 128 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.status !== 0 || !result.stdout) throw new Error("git_failed");
  return result.stdout;
}

function checkHistory() {
  const ids = [...new Set(git(["rev-list", "--objects", "--all"])
    .toString("utf8").split(/\r?\n/).map(line => line.split(" ", 1)[0])
    .filter(id => /^[a-f0-9]{40,64}$/.test(id)))];
  if (!ids.length) throw new Error("git_history_empty");
  const blobs = git(["cat-file", "--batch-check=%(objectname) %(objecttype)"], ids.join("\n") + "\n")
    .toString("utf8").split(/\r?\n/).filter(line => /^[a-f0-9]{40,64} blob$/.test(line))
    .map(line => line.split(" ", 1)[0]);
  const secret = Buffer.from(key, "utf8");
  const hits = [];
  for (const id of blobs) {
    if (git(["cat-file", "blob", id]).includes(secret)) hits.push(id);
  }
  console.log(JSON.stringify({
    history: { blobsChecked: blobs.length, currentKeyMatches: hits.length, matchingBlobIds: hits },
  }, null, 2));
  if (hits.length) {
    console.error("WARNING: current key found in Git history. Revoke/rotate it and review the affected objects.");
    process.exitCode = 2;
    return false;
  }
  return true;
}

// Разрешаем только короткие метаданные; произвольные поля/значения ответа не печатаем.
function safeAtom(value) {
  if (typeof value === "boolean") return value;
  if (typeof value === "string" && !value.includes(key) && /^[a-zA-Z0-9_.:-]{1,100}$/.test(value)) return value;
  return undefined;
}

function metadata(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result = {};
  for (const name of ["type", "keyType", "key_type", "accessType", "accessMode", "mode", "readOnly", "readonly", "isReadOnly", "read_only"]) {
    const safe = safeAtom(value[name]);
    if (safe !== undefined) result[name] = safe;
  }
  for (const name of ["scopes", "scope"]) {
    const raw = value[name];
    const scopes = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[ ,]+/) : [];
    if (raw !== undefined) {
      result[name] = scopes.map(safeAtom).filter(s => typeof s === "string");
    }
  }
  return result;
}

async function checkMe() {
  if (!base) throw new Error("base_missing");
  let endpoint;
  try {
    const parsed = new URL(base);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash ||
        !/\/v1\/?$/.test(parsed.pathname)) throw new Error();
    endpoint = new URL(parsed.href.replace(/\/$/, "") + "/me");
  } catch {
    throw new Error("base_not_https_v1");
  }
  // Используется только настроенный доверенный API-прокси; редиректы запрещены.
  let response;
  try {
    response = await fetch(endpoint, {
      method: "GET", headers: { "X-Api-Key": key, Accept: "application/json" },
      redirect: "error", signal: AbortSignal.timeout(180_000),
    });
  } catch {
    throw new Error("me_request_failed");
  }
  if (!response.ok) {
    console.log(JSON.stringify({ endpoint: "/v1/me", httpStatus: response.status, ok: false }, null, 2));
    process.exitCode = 3;
    return;
  }
  let body;
  try { body = await response.json(); } catch { throw new Error("me_invalid_json"); }
  const payload = body?.data ?? body;
  const result = { endpoint: "/v1/me", httpStatus: response.status, ok: body?.success !== false };
  result.metadata = metadata(payload);
  for (const name of ["key", "apiKey", "access", "token"]) {
    const safe = metadata(payload?.[name]);
    if (Object.keys(safe).length) result.metadata[name] = safe;
  }
  // Даже если провайдер неожиданно вернул значение ключа в разрешённом поле,
  // не выводим его. Не сохраняем ответ в файлы.
  console.log(JSON.stringify(result, null, 2).split(key).join("[REDACTED]"));
  if (!result.ok || !Object.keys(result.metadata).length) process.exitCode = 3;
}

try {
  if (!key) throw new Error("key_missing");
  if (checkHistory() && process.argv.includes("--me")) await checkMe();
} catch (error) {
  // Не выводим тела ответа, заголовки, значения переменных или сырые сообщения ошибок.
  const allowed = new Set(["git_failed", "git_history_empty", "key_missing", "base_missing", "base_not_https_v1", "me_request_failed", "me_invalid_json"]);
  console.error("Verification incomplete:", allowed.has(error?.message) ? error.message : "unexpected_error");
  process.exitCode = 1;
}
