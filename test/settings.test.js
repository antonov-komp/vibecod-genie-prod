import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createSettingsStore, SettingsConflict } from "../lib/settings.js";
import { diffBindings } from "../lib/access.js";

const funnels = [{ id: 0 }, { id: 64 }, { id: 98 }];
const silent = { log() {} };

const binding = (categoryId, targetType, targetId) => ({ categoryId, targetType, targetId });

async function makeStore() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pult-settings-"));
  return { store: createSettingsStore({ dataDir: dir, logger: silent }), dir };
}

test("diffBindings: что добавили и что убрали", () => {
  const before = [binding(0, "USER", "7"), binding(64, "DEPARTMENT", "14")];
  const after = [binding(0, "USER", "7"), binding(98, "USER", "9")];
  const diff = diffBindings(before, after);
  assert.deepEqual(diff.added, [binding(98, "USER", "9")]);
  assert.deepEqual(diff.removed, [binding(64, "DEPARTMENT", "14")]);
  assert.deepEqual(diffBindings(before, before), { added: [], removed: [] });
});

test("хранилище: пустые настройки начинаются с версии 1", async () => {
  const { store } = await makeStore();
  const state = await store.state();
  assert.equal(state.version, 1);
  assert.deepEqual(state.bindings, []);
});

test("хранилище: сохранение поднимает версию и пишет журнал", async () => {
  const { store, dir } = await makeStore();
  const saved = await store.replace([binding(0, "USER", "7")], {
    funnelIds: new Set([0, 64, 98]),
    updatedBy: "Админ",
    expectedVersion: 1,
  });
  assert.equal(saved.version, 2);
  assert.equal(saved.bindings.length, 1);

  const state = await store.state();
  assert.equal(state.version, 2);

  const log = await store.log(10);
  assert.equal(log.length, 1);
  assert.equal(log[0].by, "Админ");
  assert.equal(log[0].added.length, 1);
  assert.equal(log[0].removed.length, 0);

  const raw = JSON.parse(await readFile(path.join(dir, "settings.json"), "utf8"));
  assert.equal(raw.version, 2);
  assert.equal(raw.bindings.length, 1);
});

test("хранилище: устаревшая версия не затирает чужие правки", async () => {
  const { store } = await makeStore();
  await store.replace([binding(0, "USER", "7")], {
    funnelIds: new Set([0, 64, 98]),
    updatedBy: "Первый",
    expectedVersion: 1,
  });
  await assert.rejects(
    () =>
      store.replace([binding(64, "USER", "9")], {
        funnelIds: new Set([0, 64, 98]),
        updatedBy: "Второй",
        expectedVersion: 1,
      }),
    (error) => {
      assert.ok(error instanceof SettingsConflict);
      assert.equal(error.current.version, 2);
      return true;
    },
  );
  const state = await store.state();
  assert.deepEqual(state.bindings.map((b) => b.categoryId), [0]);
});

test("хранилище: журнал показывает, кого сняли", async () => {
  const { store } = await makeStore();
  await store.replace([binding(0, "USER", "7"), binding(64, "DEPARTMENT", "14")], {
    funnelIds: new Set([0, 64, 98]),
    updatedBy: "Админ",
    expectedVersion: 1,
  });
  await store.replace([binding(0, "USER", "7")], {
    funnelIds: new Set([0, 64, 98]),
    updatedBy: "Админ",
    expectedVersion: 2,
  });
  const log = await store.log(10);
  // Журнал отдаётся новыми записями вперёд.
  const last = log[0];
  assert.equal(last.removed.length, 1);
  assert.equal(last.removed[0].targetId, "14");
  assert.equal(log.length, 2);
});
