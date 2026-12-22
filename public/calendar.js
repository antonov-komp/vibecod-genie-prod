// Чистые календарные функции для выбора периода. Без DOM и сети: их же
// проверяют тесты в test/calendar.test.js.

export const WEEKDAYS = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];

const DAY_MS = 86_400_000;

export function startOfDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

export function endOfDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999);
}

export function startOfMonth(date) {
  return new Date(date.getFullYear(), date.getMonth(), 1);
}

export function addMonths(date, delta) {
  return new Date(date.getFullYear(), date.getMonth() + delta, 1);
}

export function daysInMonth(year, month) {
  return new Date(year, month + 1, 0).getDate();
}

// Сетка месяца, недели с понедельника. Возвращает массив недель по 7 дат,
// включая дни соседних месяцев для заполнения первой и последней недели.
export function monthGrid(year, month) {
  const first = new Date(year, month, 1);
  const lead = (first.getDay() + 6) % 7;
  const total = lead + daysInMonth(year, month);
  const weeksCount = Math.ceil(total / 7);
  const start = new Date(year, month, 1 - lead);
  const weeks = [];
  for (let w = 0; w < weeksCount; w += 1) {
    const week = [];
    for (let d = 0; d < 7; d += 1) {
      week.push(new Date(start.getFullYear(), start.getMonth(), start.getDate() + w * 7 + d));
    }
    weeks.push(week);
  }
  return weeks;
}

export function isSameDay(a, b) {
  return (
    a instanceof Date &&
    b instanceof Date &&
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

// Диапазон приводится к целым дням и правильному порядку.
export function normalizeRange(a, b) {
  const one = startOfDay(a);
  const two = startOfDay(b);
  const [from, to] = one <= two ? [one, two] : [two, one];
  return [from, endOfDay(to)];
}

export function clampDay(date, min, max) {
  const day = startOfDay(date);
  if (min && day < startOfDay(min)) return startOfDay(min);
  if (max && day > startOfDay(max)) return startOfDay(max);
  return date instanceof Date ? new Date(date) : day;
}

// Начало окна данных: N месяцев назад, тот же день, начало дня.
export function windowStart(now, months = 18) {
  return new Date(now.getFullYear(), now.getMonth() - months, now.getDate());
}

export function dayKey(date) {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

export function parseDayKey(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? ""));
  if (!match) return null;
  const [, year, month, day] = match.map(Number);
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return null;
  }
  return date;
}

export function daysBetween(from, to) {
  return Math.floor((startOfDay(to).getTime() - startOfDay(from).getTime()) / DAY_MS) + 1;
}
