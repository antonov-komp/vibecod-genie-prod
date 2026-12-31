import test from "node:test";
import assert from "node:assert/strict";
import { createSlots, READ_JOB_TTL_MS, DETAIL_TTL_MS, INLINE_WAIT_MS } from "../lib/work-queue.js";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("work-queue: TTL результатов и inline-ожидание не короче проекта", () => {
  assert.equal(READ_JOB_TTL_MS, 300000);
  assert.equal(DETAIL_TTL_MS, 300000);
  assert.equal(INLINE_WAIT_MS, 10000);
});

test("work-queue: слоты держат лимит параллельности и переживают ошибку задачи", async () => {
  const slots = createSlots(2);
  const pending = new Map();
  const started = [];
  let active = 0;
  let maxActive = 0;
  const task = (name, fail = false) => slots(() => new Promise((resolve, reject) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    started.push(name);
    pending.set(name, () => {
      active -= 1;
      if (fail) reject(new Error("boom"));
      else resolve(name);
    });
  }));

  const runs = [task("a"), task("b", true), task("c"), task("d")];
  await tick();
  assert.deepEqual(started, ["a", "b"]);
  assert.equal(maxActive, 2);

  pending.get("b")();
  await tick();
  assert.deepEqual(started, ["a", "b", "d"]);

  pending.get("a")();
  await tick();
  pending.get("d")();
  await tick();
  assert.deepEqual(started, ["a", "b", "d", "c"]);
  pending.get("c")();

  const settled = await Promise.allSettled(runs);
  assert.equal(settled[1].status, "rejected");
  assert.equal(settled.filter((r) => r.status === "fulfilled").length, 3);
  assert.equal(maxActive, 2);
});