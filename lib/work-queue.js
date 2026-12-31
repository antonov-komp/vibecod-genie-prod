// Очередь фоновых задач с ограничением параллельности и константы времени жизни кэша.

export const READ_JOB_TTL_MS = 5 * 60_000;
export const DETAIL_TTL_MS = 5 * 60_000;
export const INLINE_WAIT_MS = 10_000;

export function createSlots(limit = 2) {
  const count = Number.isSafeInteger(limit) && limit > 0 ? limit : 1;
  const chains = Array.from({ length: count }, () => Promise.resolve());
  let next = 0;
  return (task) => {
    const index = next;
    next = (next + 1) % chains.length;
    const run = chains[index].then(task, task);
    chains[index] = run.then(() => undefined, () => undefined);
    return run;
  };
}