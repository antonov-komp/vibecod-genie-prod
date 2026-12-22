import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as access from "../lib/access.js";

const root = path.dirname(fileURLToPath(import.meta.url));
const source = readFileSync(path.join(root, "..", "server.js"), "utf8");

function importedNames(modulePath) {
  const escaped = modulePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`import\\s*\\{([^}]+)\\}\\s*from\\s*"${escaped}"`).exec(source);
  if (!match) return new Set();
  return new Set(
    match[1]
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean),
  );
}

test("server.js импортирует всё, что использует из lib/access.js", () => {
  const imported = importedNames("./lib/access.js");
  const missing = Object.keys(access).filter(
    (name) => new RegExp(`\\b${name}\\b`).test(source) && !imported.has(name),
  );
  assert.deepEqual(missing, [], `не импортированы: ${missing.join(", ")}`);
});
