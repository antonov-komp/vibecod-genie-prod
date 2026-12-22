import test from "node:test";
import assert from "node:assert/strict";
import {
  WEEKDAYS,
  startOfMonth,
  addMonths,
  monthGrid,
  normalizeRange,
  clampDay,
  isSameDay,
  windowStart,
  dayKey,
  parseDayKey,
} from "../public/calendar.js";

test("сетка месяца: недели с понедельника по воскресенье", () => {
  const weeks = monthGrid(2026, 11); // декабрь 2026, 1-е — вторник
  assert.ok(weeks.length >= 5 && weeks.length <= 6);
  for (const week of weeks) {
    assert.equal(week.length, 7);
    assert.equal(week[0].getDay(), 1);
    assert.equal(week[6].getDay(), 0);
  }
  const flat = weeks.flat();
  const dec1 = flat.find((d) => d.getMonth() === 11 && d.getDate() === 1);
  assert.ok(dec1, "1 декабря есть в сетке");
  assert.equal(flat.filter((d) => d.getMonth() === 11).length, 31);
});

test("сетка месяца: месяц, начинающийся с понедельника, без хвоста прошлого", () => {
  const weeks = monthGrid(2027, 1); // февраль 2027, 1-е — понедельник
  assert.equal(weeks[0][0].getDate(), 1);
  assert.equal(weeks[0][0].getMonth(), 1);
});

test("сдвиг месяцев переживает границу года", () => {
  const jan = startOfMonth(new Date(2026, 0, 15));
  assert.equal(addMonths(jan, -1).getMonth(), 11);
  assert.equal(addMonths(jan, -1).getFullYear(), 2025);
  assert.equal(addMonths(jan, 12).getFullYear(), 2027);
});

test("диапазон нормализуется: конец раньше начала меняются местами", () => {
  const [from, to] = normalizeRange(new Date(2026, 11, 20, 15), new Date(2026, 11, 3, 2));
  assert.equal(from.getDate(), 3);
  assert.equal(to.getDate(), 20);
  assert.equal(from.getHours(), 0);
  assert.equal(to.getHours(), 23);
});

test("границы дат: день вне окна прижимается к краю", () => {
  const min = new Date(2025, 5, 22);
  const max = new Date(2026, 11, 22);
  assert.equal(clampDay(new Date(2020, 0, 1), min, max).getTime(), min.getTime());
  assert.equal(clampDay(new Date(2030, 0, 1), min, max).getTime(), max.getTime());
  const inside = new Date(2026, 6, 1);
  assert.equal(clampDay(inside, min, max).getTime(), inside.getTime());
});

test("начало окна — 18 месяцев назад, тот же день", () => {
  const start = windowStart(new Date(2026, 11, 22), 18);
  assert.equal(start.getFullYear(), 2025);
  assert.equal(start.getMonth(), 5);
  assert.equal(start.getDate(), 22);
  assert.equal(start.getHours(), 0);
});

test("ключ дня и разбор даты согласованы", () => {
  const key = dayKey(new Date(2026, 11, 5));
  assert.equal(key, "2026-12-05");
  const parsed = parseDayKey(key);
  assert.equal(parsed.getFullYear(), 2026);
  assert.equal(parsed.getMonth(), 11);
  assert.equal(parsed.getDate(), 5);
  assert.equal(parseDayKey(""), null);
  assert.equal(parseDayKey("2026-13-40"), null);
});

test("isSameDay сравнивает только дату", () => {
  assert.equal(isSameDay(new Date(2026, 11, 5, 1), new Date(2026, 11, 5, 23)), true);
  assert.equal(isSameDay(new Date(2026, 11, 5), new Date(2026, 11, 6)), false);
});

test("подписи дней недели начинаются с понедельника", () => {
  assert.equal(WEEKDAYS[0], "Пн");
  assert.equal(WEEKDAYS[6], "Вс");
});
