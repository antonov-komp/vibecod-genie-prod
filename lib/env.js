import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

// `.env` ищем вверх от файла сервера, а не от рабочей папки: приложение должно
// подниматься одинаково и из своей папки, и из корня сеанса.
export function loadEnvUpwards(startDir, maxLevels = 4) {
  const environmentKeys = new Set(Object.keys(process.env));
  let dir = path.resolve(startDir);
  for (let level = 0; level <= maxLevels; level += 1) {
    const file = path.join(dir, ".env");
    if (existsSync(file)) {
      try {
        for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
          const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim());
          if (!m || environmentKeys.has(m[1])) continue;
          process.env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
        }
      } catch {
        // Нечитаемый файл считаем отсутствующим.
      }
      return file;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}
