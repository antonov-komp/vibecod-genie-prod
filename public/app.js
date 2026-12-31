import {
  WEEKDAYS,
  addMonths,
  clampDay,
  dayKey,
  daysBetween,
  endOfDay,
  isSameDay,
  monthGrid,
  normalizeRange,
  parseDayKey,
  startOfDay,
  startOfMonth,
  windowStart,
} from "./calendar.js";

const SCREENS = [
  { id: "01", title: "Главная", sub: "Что происходит с отделом прямо сейчас и где нужно внимание", ready: true },
  { id: "02", title: "Продажи / Деньги", sub: "Из чего сложился фактический финансовый результат", ready: true },
  { id: "03", title: "План / Факт", sub: "Соответствует ли результат поставленной цели", ready: true },
  { id: "04", title: "Воронка продаж", sub: "Что происходит с активными сделками и откуда придёт следующий результат", ready: true },
  { id: "05", title: "Конверсии", sub: "Контрольные переходы K0–K5 по сделкам", ready: true },
  { id: "06", title: "Менеджеры", sub: "Рейтинг и загрузка отдела", ready: true },
  { id: "07", title: "Карточка менеджера", sub: "Личный результат, сделки и дисциплина", ready: true },
  { id: "08", title: "Активность", sub: "Звонки, письма, встречи и дела в сделках", ready: true },
  { id: "09", title: "Контроль", sub: "Регламент работы с активными сделками", ready: true },
  { id: "10", title: "Потери", sub: "Отказы, стадия потери и стоимость потерянных сделок", ready: true },
  { id: "11", title: "Прогноз", sub: "Ожидаемый результат по активной воронке", ready: true },
  { id: "12", title: "Клиенты", sub: "Компании, повторные продажи и концентрация", ready: true },
];

const state = {
  screen: "01",
  meta: null,
  filters: {
    preset: "prev-month",
    from: "",
    to: "",
    categoryId: "auto",
    managerId: "all",
    departmentId: "all",
  },
  data: null,
  loading: false,
  chartMetric: "revenue",
  requestId: 0,
  lastBuiltAt: null,
  freshness: null,
  autoSyncTimer: null,
  chipTimer: null,
  tickerTimer: null,
  tickerIndex: 0,
  sessionLost: false,
  contextId: null,
  skippedFor: null,
  managerCardId: null,
  me: null,
  settings: null,
};

const $ = (sel) => document.querySelector(sel);
const view = $("#view");
const nav = $("#nav");
const drawer = $("#drawer");
const stateLine = $("#stateLine");

// ---------- форматирование ----------
const esc = (value) =>
  String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

const nf = new Intl.NumberFormat("ru-RU");
const nf1 = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 1 });

function fmtNum(value) {
  if (value == null || !Number.isFinite(Number(value))) return "н/д";
  return nf.format(Math.round(Number(value) || 0));
}

function fmtMoneyFull(value, currency = "RUB") {
  if (value == null || currency==null || !Number.isFinite(Number(value))) return "н/д";
  const suffix = currency === "RUB" ? " ₽" : ` ${currency}`;
  return `${nf.format(Math.round(Number(value) || 0))}${suffix}`;
}

function fmtMoney(value, currency = "RUB") {
  if (value == null || currency==null || !Number.isFinite(Number(value))) return "н/д";
  const v = Number(value) || 0;
  const abs = Math.abs(v);
  const suffix = currency === "RUB" ? "₽" : currency;
  if (abs >= 1e9) return `${nf1.format(v / 1e9)} млрд ${suffix}`;
  if (abs >= 1e6) return `${nf1.format(v / 1e6)} млн ${suffix}`;
  if (abs >= 1e4) return `${nf.format(Math.round(v / 1e3))} тыс. ${suffix}`;
  return `${nf.format(Math.round(v))} ${suffix}`;
}

function fmtAggregateMoney(value, currencies = {}, fallback = "RUB") {
  const codes = Object.keys(currencies);
  if (codes.length > 1) return codes.map(code => esc(fmtMoney(currencies[code], code))).join(" · ");
  return esc(fmtMoney(value, codes[0] || fallback));
}

function fmtPct(value, digits = 1) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
  return `${Number(value).toLocaleString("ru-RU", { maximumFractionDigits: digits })}%`;
}

function fmtDays(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
  const v = Number(value);
  if (v < 1) return "<1 дн";
  if (v < 31) return `${nf1.format(v)} дн`;
  return `${nf1.format(v / 30)} мес`;
}

function fmtDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric" });
}

function relTime(iso) {
  if (!iso) return "нет данных";
  const diff = Date.now() - new Date(iso).getTime();
  const min = Math.round(diff / 60000);
  if (min < 1) return "только что";
  if (min < 60) return `${min} мин назад`;
  const hours = Math.round(min / 60);
  if (hours < 24) return `${hours} ч назад`;
  return `${Math.round(hours / 24)} дн назад`;
}

function deltaChip(delta) {
  if (!delta) return "";
  if (delta.pct === null) {
    return delta.abs === 0
      ? `<span class="delta" data-dir="flat">0%</span>`
      : `<span class="delta" data-dir="${delta.abs > 0 ? "up" : "down"}">новая база</span>`;
  }
  const dir = Math.abs(delta.pct) < 0.05 ? "flat" : delta.pct > 0 ? "up" : "down";
  const sign = delta.pct > 0 ? "+" : "";
  return `<span class="delta" data-dir="${dir}">${sign}${fmtPct(delta.pct)}</span>`;
}

// ---------- запросы ----------
function queryString() {
  const p = new URLSearchParams();
  p.set("preset", state.filters.preset);
  if (state.filters.preset === "custom") {
    if (state.filters.from) p.set("from", state.filters.from);
    if (state.filters.to) p.set("to", state.filters.to);
  }
  p.set("categoryId", state.filters.categoryId);
  // Экран 07 — карточка одного человека: её managerId не меняет общий фильтр,
  // иначе возврат на 06 показал бы таблицу только по этому менеджеру.
  const managerId =
    state.screen === "07"
      ? state.managerCardId || (state.filters.managerId !== "all" ? state.filters.managerId : null)
      : state.filters.managerId !== "all"
        ? state.filters.managerId
        : null;
  if (managerId) p.set("managerId", managerId);
  if (state.filters.departmentId !== "all") p.set("departmentId", state.filters.departmentId);
  return p;
}

const unavailableResult = () => ({ res: { ok: false, status: 401 }, json: null, unauthorized: true });

async function api(path, options = {}) {
  if (state.sessionLost) return unavailableResult();
  let res;
  try {
    res = await fetch(path, {
      cache: "no-store",
      ...options,
      headers: { Accept: "application/json", ...(options.headers ?? {}) },
    });
  } catch {
    if (state.sessionLost) return unavailableResult();
    if (state.data) showState("Временный сбой сети. Показан последний снимок.", "error");
    checkStaleAge();
    return { res: { ok: false, status: 0 }, json: null, networkError: true };
  }
  const type = res.headers.get("content-type") ?? "";
  const isJson = type.includes("application/json");
  const json = isJson ? await res.json().catch(() => null) : null;

  if (json && typeof json.error === "object" && json.error !== null) {
    json.error = "Ошибка шлюза" + " (HTTP " + res.status + ").";
  }

  const gatewayTemporary =
    [502, 503, 504].includes(res.status) &&
    !json?.kind &&
    !json?.dataUnavailable &&
    !json?.accessRevoked;
  if (state.sessionLost) return unavailableResult();
  const contextId = res.headers.get("x-pult-context");
  if (contextId) {
    if (state.contextId && state.contextId !== contextId) {
      markSessionLost("Пользователь, сессия или настройки доступа изменились. Откройте приложение заново.");
      return unavailableResult();
    }
    state.contextId = contextId;
  }
  // HTML может быть страницей входа, а 401/403 без JSON — ответом шлюза.
  // Локальный admin_only не отменяет права на CRM.
  if (res.status === 401 || (res.status === 403 && json?.kind !== "admin_only") ||
      json?.accessRevoked || (!isJson && res.status < 500)) {
    markSessionLost(json?.error || "Сессия недействительна или доступ закрыт. Откройте приложение заново.");
    return unavailableResult();
  }
  if (json?.dataUnavailable || (!json && res.status < 500) ||
      (res.status >= 500 && !json?.temporary && !gatewayTemporary && !(res.status >= 502 && !isJson))) {
    markSessionLost(json?.error || "Данные недоступны. Обновите страницу.");
    return unavailableResult();
  }
  if (!res.ok && (json?.temporary || res.status >= 502 || res.status === 429)) {
    if (state.data) showState((json?.error || "Временный сбой портала.") + " Показан последний снимок.", "error");
    checkStaleAge();
  }
  return state.sessionLost ? unavailableResult() : { res, json, unauthorized: false };
}

function checkStaleAge() {
  if (state.data && (!state.lastBuiltAt || Date.now() - Date.parse(state.lastBuiltAt) >= 15 * 60_000)) {
    markSessionLost("Снимок устарел. Данные скрыты до успешного обновления. Обновите страницу.");
  }
}

function stopAutoSync() {
  if (state.autoSyncTimer) {
    clearInterval(state.autoSyncTimer);
    state.autoSyncTimer = null;
  }
  if (state.chipTimer) {
    clearInterval(state.chipTimer);
    state.chipTimer = null;
  }
  if (state.tickerTimer) {
    clearInterval(state.tickerTimer);
    state.tickerTimer = null;
  }
}

// При отказе очищаем не только основной экран, но все представления CRM.
// До повторного открытия страницы результаты уже начатых запросов игнорируются.
function markSessionLost(reason) {
  if (state.sessionLost) return;
  state.sessionLost = true;
  state.lossReason = reason;
  state.requestId += 1;
  state.data = state.meta = state.me = state.settings = null;
  state.lastBuiltAt = state.freshness = state.lastProgress = null;
  state.managerCardId = null;
  state.filters.categoryId = "auto";
  state.filters.managerId = state.filters.departmentId = "all";
  state.loading = false;
  stopPolling();
  stopAutoSync();
  setFiltersLocked(true);
  for (const id of ["fFunnel", "fDept", "fManager", "modalRoot", "drawerBody", "drawerTitle", "drawerSum", "drawerKicker", "accountChip"]) {
    const el = document.getElementById(id);
    if (el) el.textContent = "";
  }
  drawer.hidden = true;
  const account = $("#accountChip");
  if (account) account.hidden = true;
  for (const id of ["fRefresh", "fSettings"]) {
    const el = document.getElementById(id);
    if (el) el.disabled = true;
  }
  nav.querySelectorAll("button").forEach(el => { el.disabled = true; });
  const line = $("#sessionLine");
  if (line) line.hidden = false;
  const sessionText = $("#sessionText");
  if (sessionText) sessionText.textContent = reason;
  const chip = $("#freshChip");
  if (chip) {
    chip.dataset.lost = "true";
    chip.dataset.building = "false";
    chip.dataset.stale = "true";
    chip.textContent = "нет данных";
    chip.title = reason;
  }
  const ticker = $("#snapTicker");
  if (ticker) {
    ticker.dataset.mode = "lost";
    ticker.textContent = "данные скрыты";
  }
  view.innerHTML = '<div class="access-blocked"><h2>Данные недоступны</h2><p>' + esc(reason) + '</p></div>';
  showState(reason, "error");
}

async function loadMeta() {
  if (state.sessionLost) return false;
  const { res, json } = await api("/api/meta");
  if (state.sessionLost) return false;
  if (!res.ok) {
    state.meta = null;
    renderMetaError(json?.error || `Портал недоступен (${res.status})`);
    return false;
  }
  if (json.scope?.mode === "NONE") {
    markSessionLost("Нет доступа к назначенным воронкам. Обратитесь к администратору.");
    return false;
  }
  state.meta = json;
  state.me = { user: json.me, scope: json.scope };
  renderFilters();
  renderAccountChip();
  return true;
}

async function loadMe() {
  const { res, json } = await api("/api/me");
  if (!res.ok || !json) return null;
  state.me = json;
  renderAccountChip();
  return json;
}

function renderAccountChip() {
  const me = state.me;
  const chip = $("#accountChip");
  if (!chip) return;
  if (!me?.user) {
    chip.textContent = "";
    chip.hidden = true;
    return;
  }
  if (!me.user.id && !me.user.isAdmin) {
    // Личность не пришла от шлюза — не показываем выдуманное «Гость».
    chip.textContent = "";
    chip.hidden = true;
    return;
  }
  chip.hidden = false;
  const name = me.user.name || (me.user.id ? `Сотрудник ${me.user.id}` : "Гость");
  const departments = (me.departments ?? []).map((d) => d.name).join(", ");
  chip.textContent = `${name}${departments ? ` · ${departments}` : ""}${me.user.isAdmin ? " · администратор" : ""}`;
  chip.title = me.user.isAdmin
    ? "Роль ADMIN: доступны все воронки и менеджер настроек"
    : "Доступ к воронкам назначает администратор в менеджере настроек";
}

function renderNoAccess(me, scope) {
  const name = me?.name || (me?.id ? `Сотрудник ${me.id}` : "");
  const idPart = me?.id ? `ID ${me.id}` : "ID не передан шлюзом";
  const rolePart = me?.role ? `роль ${me.role}` : "роль не определена";
  view.innerHTML = `
    <div class="access-blocked">
      <h2>Нет доступа к воронкам</h2>
      <p>Для вашей учётной записи не назначена ни одна анализируемая воронка. Обратитесь к администратору: он привяжет воронки к вашему отделу или лично к вам в менеджере настроек.</p>
      <div class="access-meta">${
        name ? `Вы вошли как ${esc(name)}` : "Учётная запись не определена"
      } · ${esc(idPart)} · ${esc(rolePart)}${scope?.mode === "NONE" ? " · привязок нет" : ""}</div>
      <div class="access-meta" style="margin-top:6px">Передайте администратору свой ID — он назначит воронки лично вам или вашему отделу.</div>
    </div>`;
  showState(null);
}

async function loadScreen({ silent = false, attempt = 0 } = {}) {
  if (state.sessionLost) return;
  const requestId = ++state.requestId;
  state.loading = true;
  if (!silent) { state.data = null; renderSkeleton(); }
  const { res, json } = await api(`/api/screen/${state.screen}?${queryString().toString()}`);
  if (requestId !== state.requestId) return;
  state.loading = false;
  if (state.sessionLost) return;
  if (res.status === 202 && ["detail_pending", "query_pending"].includes(json?.kind)) {
    stopPolling();

    showState(
      json.error || "Подготавливаем детализацию экрана.",
      "info"
    );

    const delay = Math.min(
      10000,
      Math.max(800, Number(json.retryAfterMs) || 1500)
    );

    setTimeout(() => {
      if (
        !state.sessionLost &&
        requestId === state.requestId &&
        !state.loading
      ) {
        void loadScreen({ silent: true, attempt });
      }
    }, delay);

    return;
  }

  if (res.status === 202) {
    showState(json?.error || "Данные ещё собираются с портала. Это занимает до минуты.", "info");
    state.lastProgress = json?.freshness?.progress ?? state.lastProgress;
    state.data = null;
    await pollProgress();
    return;
  }
  if (!res.ok && attempt < 4 && (json?.temporary || res.status === 429 || res.status >= 502)) {
    showState((json?.error || "Данные временно недоступны.") + " Повторяем загрузку…", "info");
    const delay = Math.min(6000, 1200 * (attempt + 1));
    setTimeout(() => {
      if (!state.sessionLost && requestId === state.requestId && !state.loading) {
        void loadScreen({ silent: true, attempt: attempt + 1 });
      }
    }, delay);
    return;
  }
  if (!res.ok) {
    showState(json?.error || `Не удалось загрузить экран (${res.status})`, "error");
    if (!state.data) renderLoader(json?.freshness?.progress ?? state.lastProgress, json?.error ?? null, json?.kind ?? null);
    return;
  }
  stopPolling();
  state.data = json;
  state.lastBuiltAt = json.freshness?.builtAt ?? null;
  showState(json.freshness?.warning, json.freshness?.warning ? "info" : null);
  updateAutoFunnelLabel();
  renderScreen();
  // Короткий повтор только для агрегатного ответа, пока фоновая
  // детализация конкретного экрана не завершилась. Смена фильтра отменяет показ.
  if (json.freshness?.quality?.detailsPending && attempt < 60) {
    showState("Детализация догружается…", "info");
    setTimeout(() => {
      if (!state.sessionLost && requestId === state.requestId && !state.loading) {
        void loadScreen({ silent: true, attempt: attempt + 1 });
      }
    }, 2500);
  }
}

function showState(text, tone) {
  if (state.sessionLost && text !== state.lossReason) return;
  if (!text) {
    stateLine.hidden = true;
    stateLine.textContent = "";
    return;
  }
  stateLine.hidden = false;
  stateLine.dataset.tone = tone === "error" ? "error" : "info";
  stateLine.textContent = text;
}

// ---------- каркас ----------
function renderNav() {
  nav.innerHTML = SCREENS.map(
    (s) => `
    <button class="nav-item" type="button" data-screen="${s.id}" ${s.ready ? "" : "disabled"} ${
      s.id === state.screen ? 'aria-current="page"' : ""
    }>
      <b>${s.id}</b>
      <span>${esc(s.title)}${s.ready ? "" : '<i class="soon">скоро</i>'}</span>
    </button>`,
  ).join("");
}

function renderFilters() {
  const meta = state.meta;
  const funnel = $("#fFunnel");
  const dept = $("#fDept");
  const manager = $("#fManager");

  funnel.innerHTML =
    `<option value="auto">Самая активная</option><option value="all">Все воронки</option>` +
    (meta?.funnels ?? [])
      .map((f) => `<option value="${esc(f.id)}">${esc(f.name)}</option>`)
      .join("");
  funnel.value = state.filters.categoryId;

  const departments = meta?.departments ?? [];
  dept.innerHTML =
    `<option value="all">Все отделы</option>` +
    departments.map((d) => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join("");
  dept.value = state.filters.departmentId;
  dept.closest(".field").hidden = departments.length === 0;

  manager.innerHTML =
    `<option value="all">Все менеджеры</option>` +
    (meta?.managers ?? []).map((m) => `<option value="${esc(m.id)}">${esc(m.name)}</option>`).join("");
  manager.value = state.filters.managerId;

  $("#portalLine").textContent = "Bitrix24 · сделки";
}

function updateAutoFunnelLabel() {
  const select = $("#fFunnel");
  if (!select) return;
  const auto = select.querySelector('option[value="auto"]');
  if (!auto) return;
  const resolved = state.data?.filters?.categoryId;
  const funnel = resolved == null
    ? null
    : (state.meta?.funnels ?? []).find((f) => Number(f.id) === Number(resolved));
  auto.textContent = funnel ? `Самая активная — ${funnel.name}` : "Самая активная";
  if (state.filters.categoryId === "auto") select.value = "auto";
}

function renderMetaError(message) {
  if (state.sessionLost) return;
  view.innerHTML = `
    <div class="panel">
      <div class="empty-block">
        <h3>Данные портала недоступны</h3>
        <p>${esc(message)}</p>
        <button class="btn-primary" type="button" id="retryMeta">Проверить снова</button>
      </div>
    </div>`;
  $("#retryMeta")?.addEventListener("click", async () => {
    if (await loadMeta()) loadScreen();
  });
}

function renderSkeleton() {
  renderLoader(state.lastProgress, null, null);
}

let progressTimer = null;

function stopPolling() {
  if (progressTimer) {
    clearInterval(progressTimer);
    progressTimer = null;
  }
}

function elapsedLabel(startedAt) {
  if (!startedAt) return "—";
  const seconds = Math.max(0, Math.round((Date.now() - new Date(startedAt).getTime()) / 1000));
  if (seconds < 60) return `${seconds} с`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes} мин ${seconds % 60} с`;
}

const STEP_STATUS_MARK = { pending: "·", running: "▸", done: "✓", failed: "✕" };

function renderLoader(progress, warning, kind) {
  if (state.sessionLost) return;
  const steps = progress?.steps ?? [];
  const total = steps.length || 1;
  const done = steps.filter((s) => s.status === "done").length;
  const failed = steps.some((s) => s.status === "failed");
  const stopped = Boolean(warning) && !progress?.current;
  const pct = Math.round((done / total) * 100);
  const circumference = 2 * Math.PI * 42;
  const offset = circumference * (1 - Math.max(2, pct) / 100);
  const current = steps.find((s) => s.status === "running");
  const finishedAt = progress?.finishedAt;
  const elapsed = elapsedLabel(progress?.startedAt ?? finishedAt);

  view.innerHTML = `
    <div class="panel loader">
      <div class="loader-head">
        <div>
          <div class="loader-kicker">снимок портала · Bitrix24</div>
          <h2>${stopped ? "Снимок не собрался" : "Читаем данные из портала"}</h2>
          <p>${
            stopped
              ? "Экран откроется, когда снимок удастся собрать. Ниже — на каком шаге остановились."
              : "Пульт один раз собирает снимок сделок, стадий и активностей. Портал отвечает медленно — это нормально, экран откроется сам."
          }</p>
        </div>
        <div class="loader-ring" aria-hidden="true">
          <svg viewBox="0 0 96 96">
            <circle class="track" cx="48" cy="48" r="42"></circle>
            <circle class="value" data-error="${failed || stopped}" cx="48" cy="48" r="42"
              stroke-dasharray="${circumference.toFixed(1)}"
              stroke-dashoffset="${offset.toFixed(1)}"></circle>
          </svg>
          <b>${pct}%</b>
        </div>
      </div>

      <div class="loader-bar" data-error="${failed || stopped}"><i style="width:${Math.max(2, pct)}%"></i></div>

      <ol class="loader-steps">
        ${steps
          .map(
            (step, index) => `<li class="loader-step" data-status="${esc(step.status)}">
              <span class="mark">${STEP_STATUS_MARK[step.status] ?? "·"}</span>
              <span>
                <b>${String(index + 1).padStart(2, "0")} · ${esc(step.label)}</b>
                <small>${esc(step.detail || (step.status === "running" ? "читаем…" : step.hint))}</small>
              </span>
            </li>`,
          )
          .join("")}
      </ol>

      ${
        warning
          ? `<div class="loader-error">${esc(warning)}</div>`
          : ""
      }

      <div class="loader-foot">
        <span>${stopped ? "снимок не собран" : current ? `шаг ${steps.indexOf(current) + 1} из ${steps.length}` : "завершаем"}</span>
        <span>${elapsed}</span>
        <button class="btn-ghost" type="button" id="retrySnapshot">${stopped ? "Собрать заново" : "Обновить сейчас"}</button>
      </div>
    </div>
    ${
      steps.length
        ? ""
        : `<div class="panel"><div class="muted-note">Ждём первый ответ приложения…</div></div>`
    }`;

  $("#retrySnapshot")?.addEventListener("click", async () => {
    $("#retrySnapshot").disabled = true;
    $("#retrySnapshot").textContent = "Запускаю…";
    await api("/api/refresh", { method: "POST" });
    pollProgress();
  });
}

function updateChip(freshnessInfo) {
  if (state.sessionLost) return;
  const chip = $("#freshChip");
  if (!chip) return;
  if (state.sessionLost) return;
  if (freshnessInfo) state.freshness = { ...(state.freshness ?? {}), ...freshnessInfo };
  chip.title = "Снимок пересобирается каждые 5 минут; экран подхватывает обновление сам.";
  if (!freshnessInfo?.builtAt) {
    chip.textContent = "нет снимка";
    chip.dataset.stale = "true";
    chip.dataset.building = freshnessInfo?.building ? "true" : "false";
    return;
  }
  const age = freshnessInfo.ageMs ?? 0;
  chip.dataset.building = freshnessInfo.building ? "true" : "false";
  chip.dataset.stale = age > 10 * 60_000 ? "true" : "false";
  chip.textContent = freshnessInfo.building
    ? "собираем новый снимок…"
    : age < 60_000
      ? "снимок свежий"
      : `обновлено ${relTime(freshnessInfo.builtAt)}`;
  renderTicker();
}

// Мини-отчёт рядом с индикатором. В покое перебирает короткие факты снимка,
// во время сборки — одна строка: что читается сейчас и сколько шагов осталось.
function tickerFacts() {
  const data = state.data;
  const meta = state.meta;
  const currency = data?.freshness?.quality?.detailCurrency ?? meta?.currency ?? "RUB";
  const facts = [];
  const revenue = data?.kpi?.revenue;
  if (Number.isFinite(revenue) && (!data?.freshness?.quality?.mixedCurrencies || data?.aggregateQuality)) facts.push(`выручка периода ${fmtMoney(revenue, data?.aggregateCurrency?.won ?? currency)}`);
  const sales = data?.kpi?.salesCount ?? data?.kpi?.count;
  if (Number.isFinite(sales)) facts.push(`продаж ${fmtNum(sales)}`);
  const activeCount = data?.active?.count ?? data?.totals?.activeCount;
  const activeSum = data?.active?.sum ?? data?.totals?.activeSum;
  if (Number.isFinite(activeCount)) {
    facts.push(`в работе ${fmtNum(activeCount)} сделок${activeSum == null || (data?.freshness?.quality?.moneyDetailsUnavailable&&!data?.aggregateQuality) ? "" : " на " + fmtMoney(activeSum, data?.aggregateCurrency?.active ?? currency)}`);
  }
  const signal = data?.attention?.find((item) => item.count > 0);
  if (signal) facts.push(`${signal.title.toLowerCase()}: ${fmtNum(signal.count)}`);
  if (meta?.totals?.deals) facts.push(`в снимке ${fmtNum(meta.totals.deals)} сделок`);
  if (state.freshness?.builtAt) {
    const at = new Date(state.freshness.builtAt);
    facts.push(`снимок собран в ${at.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}`);
  }
  return facts;
}

function renderTicker() {
  const el = $("#snapTicker");
  if (!el) return;
  if (state.sessionLost) return;
  const progress = state.freshness?.progress;
  const steps = progress?.steps ?? [];
  const building = Boolean(state.freshness?.building);

  if (building) {
    const current = steps.find((step) => step.status === "running");
    const done = steps.filter((step) => step.status === "done").length;
    const left = Math.max(0, steps.length - done - (current ? 1 : 0));
    el.dataset.mode = "building";
    el.textContent = current
      ? `сейчас: ${current.label} · осталось ${left} из ${steps.length}`
      : steps.length
        ? `собираем снимок · осталось ${left} из ${steps.length}`
        : "собираем снимок портала";
    return;
  }

  el.dataset.mode = "idle";
  const facts = tickerFacts();
  if (!facts.length) {
    el.textContent = "";
    return;
  }
  el.textContent = facts[state.tickerIndex % facts.length];
  state.tickerIndex = (state.tickerIndex + 1) % facts.length;
}

// Снимок пересобирается на сервере сам. Клиент следит за временем сборки и
// перерисовывает текущий экран, как только появился новый снимок, — без перезагрузки страницы.
function startAutoSync() {
  if (state.sessionLost) return;
  if (state.autoSyncTimer) return;
  state.autoSyncTimer = setInterval(syncTick, 25_000);
  state.tickerTimer = setInterval(renderTicker, 6000);
  state.chipTimer = setInterval(() => {
    checkStaleAge();
    if (state.sessionLost || !state.freshness?.builtAt) return;
    updateChip({
      builtAt: state.freshness.builtAt,
      ageMs: Date.now() - new Date(state.freshness.builtAt).getTime(),
      building: state.freshness.building,
    });
  }, 15_000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void syncTick();
  });
}

async function syncTick() {
  if (state.loading || state.sessionLost) return;
  const { json } = await api("/api/progress");
  if (state.sessionLost) return;
  if (!json) return;
  if (json.warning) showState(json.warning + (json.ready ? " Показан последний снимок." : ""), "error");
  checkStaleAge();
  if (state.sessionLost) return;
  const builtAt = json.builtAt ?? null;
  updateChip({
    builtAt,
    ageMs: builtAt ? Date.now() - new Date(builtAt).getTime() : null,
    building: json.building,
    progress: json.progress,
  });
  const f=state.data?.freshness;
  const detailExpired=f?.detailBuiltAt && Date.now()-new Date(f.detailBuiltAt).getTime()>=(f.detailRefreshMs??120000);
  if (json.builtAt && (json.builtAt !== state.lastBuiltAt || f?.quality?.detailsPending || (f?.quality?.detailsUnavailable&&!f?.quality?.moneyDetailsUnavailable) || detailExpired)) {
    await loadScreen({ silent: true });
  }
}

async function refreshNow() {
  if (state.sessionLost) return;
  const button = $("#fRefresh");
  const previousText = button.textContent;
  button.disabled = true;
  button.textContent = "Обновляю…";
  try {
    const { json } = await api("/api/refresh", { method: "POST" });
    if (state.sessionLost) return;
    if (json?.throttled) {
      showState("Новый снимок собирали меньше минуты назад — показываю актуальные данные. Повторите чуть позже.", "info");
      await loadScreen({ silent: true });
      return;
    }
    showState("Собираю новый снимок портала…", "info");
    const startedAt = Date.now();
    let result = null;
    while (Date.now() - startedAt < 180_000) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const { json: progress } = await api("/api/progress");
      if (state.sessionLost) return;
      if (!progress) continue;
      updateChip({
        builtAt: progress.builtAt,
        ageMs: progress.builtAt ? Date.now() - new Date(progress.builtAt).getTime() : null,
        building: progress.building,
        progress: progress.progress,
      });
      if (!progress.building) {
        result = progress;
        break;
      }
    }
    if (result?.warning) {
      showState(result.warning, "error");
    } else {
      showState(null);
    }
    if (await loadMeta()) await loadScreen({ silent: true });
  } finally {
    button.disabled = state.sessionLost;
    button.textContent = previousText;
  }
}

// Пока снимок портала собирается впервые, фильтры бесполезны: запросы вернут
// только «данные готовятся». Поэтому до готовности они заблокированы.
function setFiltersLocked(locked) {
  const filters = $("#filters");
  if (filters) filters.dataset.locked = locked ? "1" : "0";
  for (const id of ["periodBtn", "fFunnel", "fDept", "fManager"]) {
    const control = document.getElementById(id);
    if (!control) continue;
    control.disabled = locked;
    if (locked) control.title = "Идёт сборка данных портала: фильтры станут доступны после неё";
    else control.removeAttribute("title");
  }
  if (locked) closePeriodPop();
}

async function pollProgress() {
  stopPolling();
  const tick = async () => {
    if (state.sessionLost) return;
    const { json } = await api("/api/progress");
    if (state.sessionLost) return;
    if (!json) return;
    if (json.progress) state.lastProgress = json.progress;
    updateChip({ builtAt: json.builtAt, ageMs: json.builtAt ? Date.now() - new Date(json.builtAt).getTime() : null, building: json.building });

    if (json.ready || (json.referenceReady && ["01","02","03","04"].includes(state.screen))) {
      stopPolling();
      setFiltersLocked(false);
      if (await loadMeta()) {
        await loadScreen();
        startAutoSync();
      }
      return;
    }
    renderLoader(json.progress, json.warning, json.kind);
    if (json.warning && !json.building) stopPolling();
  };
  await tick();
  if (!state.sessionLost && !progressTimer) progressTimer = setInterval(tick, 1200);
}

function setScreen(id) {
  if (state.sessionLost) return;
  const screen = SCREENS.find((s) => s.id === id) ?? SCREENS[0];
  state.screen = screen.id;
  $("#screenNum").textContent = screen.id;
  $("#screenTitle").textContent = screen.title;
  $("#screenSub").textContent = screen.sub;
  syncOpenTabLink();
  renderNav();
  if (location.hash !== `#/${screen.id}`) history.replaceState(null, "", `#/${screen.id}`);
  loadScreen();
}

function openManagerCard(id) {
  const numeric = Number(id);
  state.managerCardId = Number.isFinite(numeric) && numeric > 0 ? numeric : null;
  setScreen("07");
}

// Кнопка «В новой вкладке» ведёт прямой ссылкой на этот же экран Пуль­та:
// браузер открывает отдельную вкладку, шлюз проводит по своей сессии.
function syncOpenTabLink() {
  const link = $("#fOpenTab");
  if (!link) return;
  const target = `/#/${state.screen}`;
  link.setAttribute("href", target);
  link.title = `Открыть Пульт в отдельной вкладке браузера: ${location.origin}${target}`;
}

// ---------- графики ----------
function areaChart(points, metric, { currency = "RUB", plan = null } = {}) {
  const W = 900;
  const H = 230;
  const pad = { l: 46, r: 14, t: 14, b: 24 };
  const values = points.map((p) => Number(p[metric]) || 0);
  const maxValue = Math.max(...values, ...(plan ? plan.map((p) => p.planCum) : []), 1);
  const innerW = W - pad.l - pad.r;
  const innerH = H - pad.t - pad.b;
  const x = (i) => pad.l + (points.length <= 1 ? innerW / 2 : (i / (points.length - 1)) * innerW);
  const y = (v) => pad.t + innerH - (v / maxValue) * innerH;

  const grid = [0, 0.25, 0.5, 0.75, 1]
    .map((k) => {
      const value = maxValue * k;
      const yy = y(value);
      return `<line class="grid-line" x1="${pad.l}" x2="${W - pad.r}" y1="${yy}" y2="${yy}" />
        <text class="axis-label" x="${pad.l - 6}" y="${yy + 3}" text-anchor="end">${metric === "revenue" ? fmtMoney(value, currency) : fmtNum(value)}</text>`;
    })
    .join("");

  const linePath = points.map((p, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(Number(p[metric]) || 0).toFixed(1)}`).join(" ");
  const areaPath = `${linePath} L${x(points.length - 1).toFixed(1)},${(pad.t + innerH).toFixed(1)} L${x(0).toFixed(1)},${(pad.t + innerH).toFixed(1)} Z`;
  const dots = points
    .map((p, i) => {
      const value = Number(p[metric]) || 0;
      if (!value) return "";
      return `<circle class="dot" cx="${x(i).toFixed(1)}" cy="${y(value).toFixed(1)}" r="2.6"><title>${esc(p.label)}: ${
        metric === "revenue" ? fmtMoneyFull(value, currency) : metric === "avg" ? fmtMoney(value, currency) : fmtNum(value)
      }</title></circle>`;
    })
    .join("");

  const planPath = plan
    ? `<path class="line" style="stroke:#79aad6;stroke-dasharray:4 4;opacity:.85" d="${plan
        .map((p, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(p.planCum).toFixed(1)}`)
        .join(" ")}" />`
    : "";

  const ticks = points
    .map((p, i) => {
      const step = Math.ceil(points.length / 9);
      if (i % step !== 0 && i !== points.length - 1) return "";
      return `<text class="axis-label" x="${x(i).toFixed(1)}" y="${H - 6}" text-anchor="middle">${esc(p.label)}</text>`;
    })
    .join("");

  return `
    <svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Динамика показателя">
      <defs>
        <linearGradient id="areaFill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#e8a33d" stop-opacity="0.28" />
          <stop offset="100%" stop-color="#e8a33d" stop-opacity="0" />
        </linearGradient>
      </defs>
      ${grid}
      <path class="area" d="${areaPath}" />
      <path class="line" d="${linePath}" />
      ${planPath}
      ${dots}
      ${ticks}
    </svg>`;
}

function barRow(label, value, max, right) {
  const width = max > 0 ? Math.max(1.5, (value / max) * 100) : 0;
  return `<div class="funnel-row">
    <div class="funnel-name" title="${esc(label)}">${esc(label)}</div>
    <div class="funnel-bar"><i style="width:${width.toFixed(1)}%"></i></div>
    <div class="funnel-meta">${right}</div>
  </div>`;
}

// ---------- экран 01 ----------
function screen01(data) {
  const currency = data.freshness?.quality?.detailCurrency ?? state.meta?.currency ?? "RUB";
  const plan = data.kpi.plan;
  const funnelUsesCount = data.active.sum == null;
  const funnelMax = Math.max(...data.funnel.map(f => (funnelUsesCount ? f.count : f.sum) ?? 0), 1);
  const planCard = plan?.hasPlan
    ? `<div class="kpi accent">
         <div class="kpi-label">План периода</div>
         <div class="kpi-value">${fmtPct(plan.pct)}</div>
         <div class="kpi-foot"><span class="status-chip" data-status="${esc(plan.status)}">${statusText(plan.status)}</span>
         <span>${fmtMoney(plan.plan, currency)}</span></div>
       </div>`
    : `<div class="kpi">
         <div class="kpi-label">План периода</div>
         <div class="kpi-value" style="font-size:20px;color:var(--muted)">не задан</div>
         <div class="kpi-foot"><button class="btn-ghost" type="button" data-open-plan style="padding:4px 10px">Задать план</button></div>
       </div>`;

  return `
    <div class="kpi-row">
      <div class="kpi">
        <div class="kpi-label">Выручка</div>
        <div class="kpi-value">${fmtAggregateMoney(data.kpi.revenue, data.moneyByCurrency?.won, currency)}</div>
        <div class="kpi-foot">${deltaChip(data.kpi.revenueDelta)}<span>к прошлому периоду</span></div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Продажи</div>
        <div class="kpi-value">${fmtNum(data.kpi.salesCount)}<small>сделок</small></div>
        <div class="kpi-foot">${deltaChip(data.kpi.countDelta)}<span>успешных закрытий</span></div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Средний чек</div>
        <div class="kpi-value">${fmtMoney(data.kpi.avgCheck, data.aggregateCurrency?.won ?? currency)}</div>
        <div class="kpi-foot">${deltaChip(data.kpi.avgDelta)}<span>к прошлому периоду</span></div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Конверсия закрытий</div>
        <div class="kpi-value">${data.kpi.winRate === null ? "—" : fmtPct(data.kpi.winRate)}</div>
        <div class="kpi-foot"><span>${fmtNum(data.outcomes.success)} успех / ${fmtNum(data.outcomes.fail)} отказ</span></div>
      </div>
      ${planCard}
    </div>

    <div class="panel">
      <div class="panel-head">
        <h2 class="panel-title">Требует внимания</h2>
        <span class="panel-note">${esc(data.range.label)} · клик открывает конкретные сделки</span>
      </div>
      <div class="signals">
        ${data.attention
          .map(
            (s) => `<button class="signal" type="button" data-signal="${esc(s.key)}" data-zero="${s.count === 0}">
              <div class="signal-count">${fmtNum(s.count)}</div>
              <div class="signal-title">${esc(s.title)}</div>
              <div class="signal-sum">${s.sum ? fmtMoney(s.sum, currency) : esc(s.hint)}</div>
            </button>`,
          )
          .join("")}
      </div>
    </div>

    <div class="grid-2">
      <div class="panel">
        <div class="panel-head">
          <h2 class="panel-title">Динамика выручки</h2>
          <span class="panel-note">детализация по дате входа в успех</span>
        </div>
        <div class="chart-wrap">${areaChart(data.dynamics, "revenue", { currency })}</div>
      </div>
      <div class="panel">
        <div class="panel-head">
          <h2 class="panel-title">Активная воронка</h2>
          <span class="panel-note">${fmtNum(data.active.count)} сделок · ${fmtAggregateMoney(data.active.sum, data.moneyByCurrency?.active, currency)}</span>
        </div>
        <div class="funnel-list">
          ${
            data.funnel.length
              ? data.funnel
                  .map((f) =>
                    barRow(
                      f.name,
                      (funnelUsesCount ? f.count : f.sum) ?? 0,
                      funnelMax,
                      `${fmtNum(f.count)} · ${fmtAggregateMoney(f.sum, f.currencies, currency)} · ${fmtDays(f.medianAge)}`,
                    ),
                  )
                  .join("")
              : `<div class="muted-note">В выбранной воронке нет активных сделок.</div>`
          }
        </div>
      </div>
    </div>

    <div class="grid-2">
      <div class="panel">
        <div class="panel-head">
          <h2 class="panel-title">Команда</h2>
          <span class="panel-note">выручка периода</span>
        </div>
        <table class="table">
          <thead><tr><th>Менеджер</th><th class="num">Выручка</th><th class="num">Продажи</th><th class="num">Доля</th></tr></thead>
          <tbody>
            ${
              data.team.length
                ? data.team
                    .map(
                      (m) => `<tr class="clickable" data-manager="${esc(m.managerId)}">
                        <td class="strong">${esc(m.manager)}</td>
                        <td class="num">${fmtMoney(m.revenue, currency)}</td>
                        <td class="num">${fmtNum(m.count)}</td>
                        <td class="num"><div class="bar-cell"><div class="share-bar"><i style="width:${Math.min(100, m.share).toFixed(1)}%"></i></div><span>${fmtPct(m.share, 0)}</span></div></td>
                      </tr>`,
                    )
                    .join("")
                : `<tr><td colspan="4" class="dim">За период успешных продаж нет.</td></tr>`
            }
          </tbody>
        </table>
      </div>
      <div class="panel">
        <div class="panel-head">
          <h2 class="panel-title">Крупнейшие продажи</h2>
          <span class="panel-note">нажмите на сделку</span>
        </div>
        ${
          data.topDeals.length
            ? `<table class="table"><tbody>${data.topDeals
                .map(
                  (d) => `<tr class="clickable" data-deal="${esc(d.id)}">
                    <td><div class="strong">${esc(d.title)}</div><div class="dim" style="font-size:11px">${esc(d.company || d.manager)}</div></td>
                    <td class="num strong">${fmtMoney(d.amount, d.currency)}</td>
                  </tr>`,
                )
                .join("")}</tbody></table>`
            : `<div class="muted-note">Успешных продаж за период нет.</div>`
        }
      </div>
    </div>
    ${recentDealsPanel(data, currency)}`;
}

// Панель «Последние сделки» на главной: 20 свежих по дате создания.
function recentDealsPanel(data, currency) {
  const rows = data.recentDeals ?? [];
  return `
    <div class="panel">
      <div class="panel-head">
        <h2 class="panel-title">Последние сделки</h2>
        <span class="panel-note">новые ${rows.length} по дате создания</span>
      </div>
      ${
        rows.length
          ? `<table class="table">
              <thead><tr><th>Сделка</th><th>Стадия</th><th>Ответственный</th><th class="num">Сумма</th><th class="num">Создана</th></tr></thead>
              <tbody>${rows
                .map(
                  (d) => `<tr class="clickable" data-deal="${esc(d.id)}">
                    <td><div class="strong">${esc(d.title)}</div><div class="dim" style="font-size:11px">${esc(d.company || d.category || "")}</div></td>
                    <td>${esc(d.stage)}</td>
                    <td>${esc(d.manager)}</td>
                    <td class="num strong">${fmtMoney(d.amount, d.currency)}</td>
                    <td class="num dim">${d.createdAt ? fmtDate(d.createdAt) : "—"}</td>
                  </tr>`,
                )
                .join("")}</tbody>
            </table>`
          : `<div class="muted-note">Сделок пока нет.</div>`
      }
    </div>`;
}

function statusText(status) {
  return (
    {
      "no-plan": "план не задан",
      unavailable: "факт недоступен",
      done: "выполнен",
      ahead: "опережаем",
      "on-track": "идём по темпу",
      behind: "отстаём",
      critical: "существенно отстаём",
    }[status] ?? status
  );
}

// ---------- экран 02 ----------
function screen02(data) {
  const currency = data.freshness?.quality?.detailCurrency ?? state.meta?.currency ?? "RUB";
  const metric = state.chartMetric;
  const metricLabel = { revenue: "Сумма", count: "Количество", avg: "Средний чек" }[metric];
  const distribution = data.sizeDistribution;
  const distMax = Math.max(...distribution.map((d) => d.sum), 1);
  const companyMax = Math.max(...data.byCompany.map((c) => c.revenue), 1);
  const managerMax = Math.max(...data.byManager.map((m) => m.revenue), 1);

  return `
    <div class="kpi-row">
      <div class="kpi"><div class="kpi-label">Выручка</div><div class="kpi-value">${fmtMoney(data.kpi.revenue, currency)}</div>
        <div class="kpi-foot">${deltaChip(data.kpi.revenueDelta)}<span>к прошлому периоду</span></div></div>
      <div class="kpi"><div class="kpi-label">Продажи</div><div class="kpi-value">${fmtNum(data.kpi.count)}</div>
        <div class="kpi-foot">${deltaChip(data.kpi.countDelta)}<span>успешных сделок</span></div></div>
      <div class="kpi"><div class="kpi-label">Средний чек</div><div class="kpi-value">${fmtMoney(data.kpi.avg, currency)}</div>
        <div class="kpi-foot">${deltaChip(data.kpi.avgDelta)}<span>искажается крупными</span></div></div>
      <div class="kpi"><div class="kpi-label">Медианный чек</div><div class="kpi-value">${fmtMoney(data.kpi.median, currency)}</div>
        <div class="kpi-foot"><span>типичная сделка · ранее ${fmtMoney(data.kpi.medianPrev, currency)}</span></div></div>
      <div class="kpi"><div class="kpi-label">Крупнейшая продажа</div><div class="kpi-value">${fmtMoney(data.kpi.max, currency)}</div>
        <div class="kpi-foot"><span>за период</span></div></div>
    </div>

    <div class="panel">
      <div class="panel-head">
        <h2 class="panel-title">Концентрация выручки</h2>
        <span class="panel-note">${data.kpi.concentrated ? "результат зависит от нескольких сделок" : "результат распределён устойчиво"}</span>
      </div>
      <div class="metric-strip">
        <div><span>TOP-1</span><b style="${data.kpi.topShare.top1 >= 45 ? "color:#e5675c" : ""}">${fmtPct(data.kpi.topShare.top1, 0)}</b></div>
        <div><span>TOP-3</span><b style="${data.kpi.topShare.top3 >= 70 ? "color:#e5675c" : ""}">${fmtPct(data.kpi.topShare.top3, 0)}</b></div>
        <div><span>TOP-5</span><b>${fmtPct(data.kpi.topShare.top5, 0)}</b></div>
        <div><span>Сделок</span><b>${fmtNum(data.kpi.count)}</b></div>
        <div><span>Выручка</span><b>${fmtMoney(data.kpi.revenue, currency)}</b></div>
      </div>
    </div>

    <div class="panel">
      <div class="panel-head">
        <h2 class="panel-title">Динамика: ${metricLabel.toLowerCase()}</h2>
        <div class="toggle-group">
          <button type="button" data-metric="revenue" aria-pressed="${metric === "revenue"}">Сумма</button>
          <button type="button" data-metric="count" aria-pressed="${metric === "count"}">Количество</button>
          <button type="button" data-metric="avg" aria-pressed="${metric === "avg"}">Средний чек</button>
        </div>
      </div>
      <div class="chart-wrap">${areaChart(data.dynamics, metric, { currency })}</div>
    </div>

    <div class="grid-2">
      <div class="panel">
        <div class="panel-head">
          <h2 class="panel-title">Распределение по размеру</h2>
          <span class="panel-note">сумма и доля выручки</span>
        </div>
        <div class="funnel-list">
          ${distribution
            .map((b) =>
              barRow(b.label, b.sum, distMax, `${fmtNum(b.count)} · ${fmtMoney(b.sum, currency)} · ${fmtPct(b.share, 0)}`),
            )
            .join("")}
        </div>
      </div>
      <div class="panel">
        <div class="panel-head">
          <h2 class="panel-title">Вклад менеджеров</h2>
          <span class="panel-note">нажмите на менеджера</span>
        </div>
        <div class="funnel-list">
          ${
            data.byManager.length
              ? data.byManager
                  .map((m) =>
                    `<div class="funnel-row" data-manager="${esc(m.managerId)}" style="cursor:pointer">
                      <div class="funnel-name">${esc(m.manager)}</div>
                      <div class="funnel-bar"><i style="width:${((m.revenue / managerMax) * 100).toFixed(1)}%"></i></div>
                      <div class="funnel-meta">${fmtNum(m.count)} · ${fmtMoney(m.revenue, currency)}</div>
                    </div>`,
                  )
                  .join("")
              : `<div class="muted-note">Продаж за период нет.</div>`
          }
        </div>
      </div>
    </div>

    <div class="grid-2">
      <div class="panel">
        <div class="panel-head"><h2 class="panel-title">Компании</h2><span class="panel-note">клиентский контекст продаж</span></div>
        <table class="table">
          <thead><tr><th>Компания</th><th class="num">Выручка</th><th class="num">Сделки</th></tr></thead>
          <tbody>
            ${
              data.byCompany.length
                ? data.byCompany
                    .map(
                      (c) => `<tr>
                        <td class="strong">${esc(c.company || "Без компании")}</td>
                        <td class="num">${fmtMoney(c.revenue, currency)}</td>
                        <td class="num">${fmtNum(c.count)}</td>
                      </tr>`,
                    )
                    .join("")
                : `<tr><td colspan="3" class="dim">Нет данных.</td></tr>`
            }
          </tbody>
        </table>
      </div>
      <div class="panel">
        <div class="panel-head"><h2 class="panel-title">Успешные продажи</h2><span class="panel-note">${fmtNum(data.sales.length)} последних · нажмите на сделку</span></div>
        <div style="max-height:420px;overflow:auto">
          <table class="table">
            <thead><tr><th>Сделка</th><th>Компания</th><th class="num">Сумма</th><th class="num">Дата</th></tr></thead>
            <tbody>
              ${
                data.sales.length
                  ? data.sales
                      .map(
                        (s) => `<tr class="clickable" data-deal="${esc(s.id)}">
                          <td><div class="strong">${esc(s.title)}</div><div class="dim" style="font-size:11px">${esc(s.manager)}</div></td>
                          <td class="dim">${esc(s.company || "—")}</td>
                          <td class="num">${fmtMoney(s.amount, s.currency)}</td>
                          <td class="num dim">${fmtDate(s.saleDate)}</td>
                        </tr>`,
                      )
                      .join("")
                  : `<tr><td colspan="4" class="dim">Успешных продаж за период нет.</td></tr>`
              }
            </tbody>
          </table>
        </div>
      </div>
    </div>`;
}

// ---------- экран 03 ----------
function planBlock(title, pf, currency, unit) {
  if (!pf?.hasPlan) {
    return `<div class="plan-block">
      <div class="kpi-label">${esc(title)}</div>
      <div class="plan-pct" style="font-size:22px;color:var(--muted)">План не задан</div>
      <div class="plan-legend" style="margin-top:10px"><span>факт: ${unit === "money" ? fmtMoney(pf?.fact ?? 0, currency) : fmtNum(pf?.fact ?? 0)}</span><span>${fmtPct(pf?.expectedPct ?? 0, 0)} периода прошло</span></div>
    </div>`;
  }
  const status = pf.status;
  return `<div class="plan-block">
    <div class="kpi-label">${esc(title)}</div>
    <div class="plan-pct">${fmtPct(pf.pct)}<small>${statusText(status)}</small></div>
    <div class="plan-scale">
      <i data-status="${esc(status)}" style="width:${Math.min(100, Math.max(0, pf.pct)).toFixed(1)}%"></i>
      <em style="left:${Math.min(100, Math.max(0, pf.expectedPct)).toFixed(1)}%"></em>
    </div>
    <div class="plan-legend">
      <span>факт ${unit === "money" ? fmtMoney(pf.fact, currency) : fmtNum(pf.fact)} из ${unit === "money" ? fmtMoney(pf.plan, currency) : fmtNum(pf.plan)}</span>
      <span>${pf.over ? "перевыполнение" : "осталось"} ${unit === "money" ? fmtMoney(pf.over || pf.remaining, currency) : fmtNum(pf.over || pf.remaining)}</span>
    </div>
    <div class="plan-legend" style="margin-top:6px">
      <span>прошло ${pf.elapsedWorkdays} из ${pf.totalWorkdays} раб. дней</span>
      <span>ожидалось ${fmtPct(pf.expectedPct, 0)} · отклонение ${pf.deviationPct > 0 ? "+" : ""}${fmtPct(pf.deviationPct, 0)}</span>
    </div>
  </div>`;
}

function screen03(data) {
  const currency = data.freshness?.quality?.detailCurrency ?? state.meta?.currency ?? "RUB";
  const gap = data.gap;
  return `
    ${
      data.plansPresent
        ? ""
        : `<div class="panel"><div class="empty-block">
            <h3>План не задан</h3>
            <p>Пульт не показывает фиктивные цели. Задайте план по выручке и количеству продаж на выбранную воронку — факт уже считается из сделок.</p>
            <button class="btn-primary" type="button" data-open-plan>Задать план</button>
          </div></div>`
    }

    <div class="plan-hero">
      ${planBlock("План по выручке", data.revenue, currency, "money")}
      ${planBlock("План по количеству продаж", data.count, currency, "count")}
    </div>

    <div class="panel">
      <div class="panel-head">
        <h2 class="panel-title">Контрольная траектория</h2>
        <div class="chart-legend">
          <span><i style="background:var(--amber)"></i>факт</span>
          <span><i style="background:var(--blue)"></i>план по рабочим дням</span>
        </div>
      </div>
      ${
        data.trajectory.length
          ? `<div class="chart-wrap">${areaChart(
              data.trajectory.map((p) => ({ ...p, revenue: p.factCum, label: p.key.slice(8) + "." + p.key.slice(5, 7) })),
              "revenue",
              { currency, plan: data.trajectory },
            )}</div>`
          : `<div class="muted-note">В периоде ещё нет рабочих дней для траектории.</div>`
      }
    </div>

    <div class="grid-2">
      <div class="panel">
        <div class="panel-head"><h2 class="panel-title">План / факт менеджеров</h2><span class="panel-note">нажмите на строку — сделки менеджера</span></div>
        <table class="table">
          <thead><tr><th>Менеджер</th><th class="num">Выручка</th><th class="num">План</th><th class="num">%</th><th class="num">Откл.</th></tr></thead>
          <tbody>
            ${
              data.managers.length
                ? data.managers
                    .map(
                      (m) => `<tr class="clickable" data-manager="${esc(m.managerId)}">
                        <td class="strong">${esc(m.manager)}</td>
                        <td class="num">${fmtMoney(m.revenue.fact, currency)}</td>
                        <td class="num dim">${m.revenue.hasPlan ? fmtMoney(m.revenue.plan, currency) : "—"}</td>
                        <td class="num">${m.revenue.hasPlan ? fmtPct(m.revenue.pct, 0) : "—"}</td>
                        <td class="num ${m.revenue.hasPlan && m.revenue.deviationPct < -10 ? "strong" : "dim"}">${
                          m.revenue.hasPlan ? `${m.revenue.deviationPct > 0 ? "+" : ""}${fmtPct(m.revenue.deviationPct, 0)}` : "—"
                        }</td>
                      </tr>`,
                    )
                    .join("")
                : `<tr><td colspan="5" class="dim">Данных за период нет.</td></tr>`
            }
          </tbody>
        </table>
      </div>

      <div class="panel">
        <div class="panel-head">
          <h2 class="panel-title">Что может закрыть разрыв</h2>
          <span class="panel-note">${
            !gap.hasPlan ? "план не задан" : gap.remaining ? fmtMoney(gap.remaining, currency) : "план закрыт"
          }</span>
        </div>
        <div style="max-height:360px;overflow:auto">
          ${
            gap.deals.length
              ? gap.deals
                  .slice(0, 15)
                  .map(
                    (d) => `<div class="deal-row" data-deal="${esc(d.id)}">
                      <div>
                        <div class="deal-title">${esc(d.title)}</div>
                        <div class="deal-sub">${esc(d.stage)} · ${esc(d.manager)} · ${fmtDays(d.stageAge)} на стадии</div>
                      </div>
                      <div class="deal-amount">${fmtMoney(d.amount, d.currency)}</div>
                      <div class="deal-flags">
                        <span class="flag" data-tone="${d.nextAt ? "ok" : "bad"}">${d.nextAt ? `следующее: ${fmtDate(d.nextAt)}` : "нет следующего действия"}</span>
                      </div>
                    </div>`,
                  )
                  .join("")
              : `<div class="muted-note">Активных сделок нет.</div>`
          }
        </div>
        <div style="margin-top:12px"><button class="btn-ghost" type="button" data-all-potential>Все активные сделки</button></div>
      </div>
    </div>

    <div class="panel">
      <div class="panel-head">
        <h2 class="panel-title">Планы</h2>
        <div><button class="btn-primary" type="button" data-open-plan style="margin-right:8px">Новый план</button></div>
      </div>
      ${
        data.activePlans.length
          ? `<table class="table">
              <thead><tr><th>Период</th><th>Метрика</th><th>Объект</th><th class="num">Цель</th><th>Статус</th><th></th></tr></thead>
              <tbody>
                ${data.activePlans
                  .map(
                    (p) => `<tr>
                      <td class="strong">${esc(p.periodFrom)} — ${esc(p.periodTo)}</td>
                      <td class="dim">${p.metric === "REVENUE" ? "Выручка" : "Кол-во продаж"}</td>
                      <td class="dim">${esc(scopeLabel(p))}</td>
                      <td class="num">${p.metric === "REVENUE" ? fmtMoney(p.target, currency) : fmtNum(p.target)}</td>
                      <td><span class="status-chip" data-status="${p.status === "ACTIVE" ? "ahead" : "no-plan"}">${esc(p.status)}</span></td>
                      <td class="num"><button class="btn-ghost" type="button" data-plan-toggle="${esc(p.id)}" data-next="${p.status === "ACTIVE" ? "DRAFT" : "ACTIVE"}" style="padding:3px 8px">${p.status === "ACTIVE" ? "в черновик" : "активировать"}</button>
                      <button class="btn-ghost" type="button" data-plan-delete="${esc(p.id)}" style="padding:3px 8px">удалить</button></td>
                    </tr>`,
                  )
                  .join("")}
              </tbody>
            </table>`
          : `<div class="muted-note">Планов пока нет. План — внутренняя сущность Пульта, Bitrix24 его не содержит.</div>`
      }
    </div>`;
}

function scopeLabel(plan) {
  if (plan.scopeType === "MANAGER") return `Менеджер #${plan.scopeId}`;
  if (plan.scopeType === "DEPARTMENT") return `Отдел ${plan.scopeId}`;
  return plan.scopeId === "ALL" ? "Все воронки" : `Воронка #${plan.scopeId}`;
}

// ---------- экран 04 ----------
function screen04(data) {
  const currency = data.freshness?.quality?.detailCurrency ?? state.meta?.currency ?? "RUB";
  return `
    <div class="kpi-row">
      <div class="kpi"><div class="kpi-label">Активных сделок</div><div class="kpi-value">${fmtNum(data.totals.activeCount)}</div>
        <div class="kpi-foot"><span>${fmtAggregateMoney(data.totals.activeSum, data.moneyByCurrency?.active, currency)}</span></div></div>
      <div class="kpi"><div class="kpi-label">Успех за период</div><div class="kpi-value">${fmtNum(data.totals.success)}</div>
        <div class="kpi-foot"><span>${fmtAggregateMoney(data.totals.successSum, data.moneyByCurrency?.won, currency)} · ранее ${fmtNum(data.totals.prevSuccess)}</span></div></div>
      <div class="kpi"><div class="kpi-label">Отказ за период</div><div class="kpi-value">${fmtNum(data.totals.fail)}</div>
        <div class="kpi-foot"><span>${fmtAggregateMoney(data.totals.failSum, data.moneyByCurrency?.fail, currency)} · ранее ${fmtNum(data.totals.prevFail)}</span></div></div>
      <div class="kpi"><div class="kpi-label">Без движения</div><div class="kpi-value">${fmtNum(data.noMovement.count)}</div>
        <div class="kpi-foot"><span>${fmtMoney(data.noMovement.sum, currency)}</span></div></div>
      <div class="kpi"><div class="kpi-label">Цикл до успеха</div><div class="kpi-value">${fmtDays(data.cycle.success.median)}</div>
        <div class="kpi-foot"><span>медиана · среднее ${fmtDays(data.cycle.success.avg)}</span></div></div>
    </div>

    ${
      data.historyAvailable
        ? ""
        : `<div class="panel"><div class="muted-note">История стадий неполна или недоступна. Движение, возраст и цикл по детализации не являются полными показателями.</div></div>`
    }

    <div class="panel">
      <div class="panel-head">
        <h2 class="panel-title">Рабочие стадии</h2>
        <span class="panel-note">снимок сейчас + движение за ${esc(data.range.label)}</span>
      </div>
      <div class="stage-flow">
        ${data.stages
          .map(
            (s) => `<div class="stage-card" data-stage="${esc(s.code)}">
              <div class="stage-order">ЭТАП ${String(s.sort).padStart(2, "0")}</div>
              <div class="stage-name">${esc(s.name)}</div>
              <div class="stage-big"><b>${fmtNum(s.count)}</b><span>${fmtAggregateMoney(s.sum, s.currencies, currency)}</span></div>
              <div class="stage-grid">
                <span>средний возраст</span><b>${fmtDays(s.avgAge)}</b>
                <span>медиана</span><b>${fmtDays(s.medianAge)}</b>
                <span>входов</span><b>${fmtNum(data.historyAvailable ? s.movement?.entries ?? 0 : null)}</b>
                <span>вперёд</span><b>${fmtNum(data.historyAvailable ? s.movement?.forward ?? 0 : null)}</b>
                <span>возвратов</span><b class="${(s.movement?.backward ?? 0) > 0 ? "neg" : ""}">${fmtNum(data.historyAvailable ? s.movement?.backward ?? 0 : null)}</b>
                <span>в успех / отказ</span><b>${fmtNum(data.historyAvailable ? s.movement?.toSuccess ?? 0 : null)} / ${fmtNum(data.historyAvailable ? s.movement?.toFail ?? 0 : null)}</b>
                <span>время на стадии</span><b>${fmtDays(s.movement?.medianDuration)}</b>
              </div>
            </div>`,
          )
          .join("")}
      </div>
    </div>

    <div class="grid-2">
      <div class="panel">
        <div class="panel-head"><h2 class="panel-title">Исходы периода</h2><span class="panel-note">цикл от первого входа в работу</span></div>
        <table class="table">
          <thead><tr><th>Исход</th><th class="num">Сделок</th><th class="num">Сумма</th><th class="num">Медиана цикла</th><th class="num">Начали в периоде</th></tr></thead>
          <tbody>
            <tr>
              <td class="strong">Успех</td>
              <td class="num">${fmtNum(data.totals.success)}</td>
              <td class="num">${fmtAggregateMoney(data.totals.successSum, data.moneyByCurrency?.won, currency)}</td>
              <td class="num">${fmtDays(data.cycle.success.median)}</td>
              <td class="num dim">${fmtNum(data.startedInPeriod.success)}</td>
            </tr>
            <tr>
              <td class="strong">Отказ</td>
              <td class="num">${fmtNum(data.totals.fail)}</td>
              <td class="num">${fmtAggregateMoney(data.totals.failSum, data.moneyByCurrency?.fail, currency)}</td>
              <td class="num">${fmtDays(data.cycle.fail.median)}</td>
              <td class="num dim">${fmtNum(data.startedInPeriod.fail)}</td>
            </tr>
          </tbody>
        </table>
        <div class="muted-note" style="margin-top:10px">Сделка, начатая в прошлом периоде и закрытая сейчас, попадает в текущий исход — это правильно по дате результата.</div>
      </div>

      <div class="panel">
        <div class="panel-head"><h2 class="panel-title">Возраст активных сделок</h2><span class="panel-note">сколько стоят на текущей стадии</span></div>
        <div class="funnel-list">
          ${data.ageBuckets
            .map(
              (b) =>
                barRow(
                  b.label,
                  b.count,
                  Math.max(...data.ageBuckets.map((x) => x.count), 1),
                  `${fmtNum(b.count)} · ${fmtMoney(b.sum, currency)}`,
                ),
            )
            .join("")}
        </div>
        <div style="margin-top:12px"><button class="btn-ghost" type="button" data-no-movement>Сделки без движения</button></div>
      </div>
    </div>`;
}

// ---------- экран 05 ----------
function screen05(data) {
  const currency = data.freshness?.quality?.detailCurrency ?? state.meta?.currency ?? "RUB";
  if (!data.historyAvailable) {
    return `<div class="panel"><div class="muted-note">История стадий недоступна: когортную конверсию посчитать нельзя. Проверьте права ключа на историю стадий — без неё экран не показывает нули вместо данных.</div></div>`;
  }
  const cohorts = data.cohorts ?? [];
  if (!cohorts.length) {
    return `<div class="panel"><div class="empty-block"><h3>Нет данных для конверсии</h3><p class="muted-note">В выбранной области нет рабочих стадий или сделок.</p></div></div>`;
  }
  return cohorts
    .map((cohort) => {
      if (cohort.points.length < 2) {
        return `<div class="panel"><div class="panel-head"><h2 class="panel-title">${esc(cohort.category)}</h2></div>
          <div class="muted-note">В воронке меньше двух рабочих стадий — конверсию считать не из чего.</div></div>`;
      }
      return `
      <div class="panel">
        <div class="panel-head">
          <h2 class="panel-title">${esc(cohort.category)}</h2>
          <span class="panel-note">${esc(data.range.label)} · когорта по входу в стадию</span>
        </div>
        <div class="stage-flow">
          ${cohort.points
            .map(
              (point, index) => `<div class="stage-card">
                <div class="stage-order">K${index} · ${esc(point.code)}</div>
                <div class="stage-name">${esc(point.name)}</div>
                <div class="stage-big"><b>${fmtNum(point.entered)}</b><span>${fmtMoney(point.sum, currency)}</span></div>
                <div class="stage-grid">
                  <span>конверсия дальше</span><b>${fmtPct(point.conversionPct)}</b>
                  <span>к прошлому</span><b class="${point.conversionPctPrev !== null && point.conversionPct !== null && point.conversionPct - point.conversionPctPrev < -5 ? "neg" : ""}">${fmtPct(point.conversionPctPrev)}</b>
                  <span>дошли</span><b>${fmtNum(point.reachedNext)}</b>
                  <span>ещё в работе</span><b>${fmtNum(point.stillInProgress)}</b>
                  <span>потеряли</span><b class="${point.lost ? "neg" : ""}">${fmtNum(point.lost)}</b>
                  <span>дней до следующей</span><b>${fmtDays(point.medianDaysToNext)}</b>
                </div>
                <div style="display:flex;gap:6px;margin-top:8px">
                  <button class="btn-ghost" type="button" style="padding:3px 8px" data-cohort="${esc(point.code)}" data-reached="1">дошли</button>
                  <button class="btn-ghost" type="button" style="padding:3px 8px" data-cohort="${esc(point.code)}" data-reached="0">не дошли</button>
                </div>
              </div>`,
            )
            .join("")}
        </div>
        <div class="kpi-row" style="margin-top:14px">
          <div class="kpi"><div class="kpi-label">Вошло в K0</div><div class="kpi-value">${fmtNum(cohort.totals.createdInPeriod)}</div><div class="kpi-foot"><span>сделок периода</span></div></div>
          <div class="kpi"><div class="kpi-label">Дошли до успеха</div><div class="kpi-value">${fmtNum(cohort.totals.successFromCohort)}</div><div class="kpi-foot"><span>из когорты K0</span></div></div>
          <div class="kpi"><div class="kpi-label">Ушли в отказ</div><div class="kpi-value">${fmtNum(cohort.totals.failFromCohort)}</div><div class="kpi-foot"><span>из когорты K0</span></div></div>
          <div class="kpi"><div class="kpi-label">Ещё в работе</div><div class="kpi-value">${fmtNum(cohort.totals.activeFromCohort)}</div><div class="kpi-foot"><span>из когорты K0</span></div></div>
        </div>
      </div>`;
    })
    .join("");
}

// ---------- экран 06 ----------
function screen06(data) {
  const currency = data.freshness?.quality?.detailCurrency ?? state.meta?.currency ?? "RUB";
  const rows = data.managers ?? [];
  const hasPlans = rows.some((row) => row.plan?.revenue?.hasPlan || row.plan?.count?.hasPlan);
  return `
    <div class="kpi-row">
      <div class="kpi"><div class="kpi-label">Выручка</div><div class="kpi-value">${fmtMoney(data.totals.revenue, currency)}</div>
        <div class="kpi-foot">${deltaChip({ current: data.totals.revenue, previous: data.previous.revenue, abs: data.totals.revenue - data.previous.revenue, pct: data.previous.revenue ? ((data.totals.revenue - data.previous.revenue) / data.previous.revenue) * 100 : null })}<span>к прошлому периоду</span></div></div>
      <div class="kpi"><div class="kpi-label">Продажи</div><div class="kpi-value">${fmtNum(data.totals.count)}<small>сделок</small></div>
        <div class="kpi-foot"><span>ранее ${fmtNum(data.previous.count)}</span></div></div>
      <div class="kpi"><div class="kpi-label">Активные сделки</div><div class="kpi-value">${fmtNum(data.totals.activeCount)}</div>
        <div class="kpi-foot"><span>${fmtMoney(data.totals.activeSum, currency)}</span></div></div>
      <div class="kpi"><div class="kpi-label">Проблемные сделки</div><div class="kpi-value">${fmtNum(data.totals.attentionDeals)}</div>
        <div class="kpi-foot"><span>хотя бы один сигнал внимания</span></div></div>
      <div class="kpi"><div class="kpi-label">Выполнение планов</div><div class="kpi-value">${fmtPct(data.totals.planPct)}</div>
        <div class="kpi-foot"><span>${data.totals.planRevenue ? fmtMoney(data.totals.planRevenue, currency) : "планы не заданы"}</span></div></div>
    </div>

    <div class="panel">
      <div class="panel-head"><h2 class="panel-title">Рейтинг и загрузка</h2>
        <span class="panel-note">${esc(data.range.label)} · клик по имени открывает карточку менеджера</span></div>
      <table class="table">
        <thead><tr>
          <th>Менеджер</th><th class="num">Выручка</th><th class="num">Продажи</th><th class="num">Средний чек</th>
          <th class="num">Доля</th>${hasPlans ? '<th class="num">План</th>' : ""}<th class="num">Win rate</th>
          <th class="num">Активные</th><th class="num">Следующее дело</th><th class="num">Просрочено</th>
        </tr></thead>
        <tbody>
          ${rows.length
            ? rows
                .map(
                  (row) => `<tr>
                    <td><button class="btn-ghost" type="button" style="padding:2px 0;font-weight:600" data-manager-card="${esc(row.managerId)}">${esc(row.manager)}</button>
                      <div class="dim" style="font-size:11px">${row.departmentIds?.length ? `отдел ${row.departmentIds.join(", ")}` : "без отдела"}</div></td>
                    <td class="num">${fmtMoney(row.revenue, currency)}<div class="dim" style="font-size:11px">${deltaChip(row.revenueDelta)}</div></td>
                    <td class="num">${fmtNum(row.count)}</td>
                    <td class="num">${fmtMoney(row.avg, currency)}</td>
                    <td class="num">${fmtPct(row.share, 0)}</td>
                    ${hasPlans ? `<td class="num">${row.plan?.revenue?.hasPlan ? `${fmtPct(row.plan.revenue.pct, 0)}<div class="dim" style="font-size:11px">${fmtMoney(row.plan.revenue.plan, currency)}</div>` : "—"}</td>` : ""}
                    <td class="num">${row.winRate === null ? "—" : fmtPct(row.winRate, 0)}</td>
                    <td class="num">${fmtNum(row.active.count)}<div class="dim" style="font-size:11px">${fmtMoney(row.active.sum, currency)} · ${fmtDays(row.active.medianStageAge)}</div></td>
                    <td class="num">${fmtPct(row.discipline.withNextPct, 0)}</td>
                    <td class="num ${row.discipline.overduePct > 0 ? "neg" : ""}">${fmtPct(row.discipline.overduePct, 0)}</td>
                  </tr>`,
                )
                .join("")
            : `<tr><td colspan="10" class="dim">Нет менеджеров с продажами или активными сделками за период.</td></tr>`}
        </tbody>
      </table>
      ${!data.activitiesAvailable ? '<div class="muted-note" style="margin-top:10px">Дела и активности недоступны: колонки «Следующее дело» и «Просрочено» показывают нули, а не факт дисциплины.</div>' : ""}
    </div>`;
}

// ---------- экран 07 ----------
function screen07(data) {
  const currency = data.freshness?.quality?.detailCurrency ?? state.meta?.currency ?? "RUB";
  if (data.needsManager) {
    return `<div class="panel">
      <div class="panel-head"><h2 class="panel-title">Выберите менеджера</h2><span class="panel-note">карточка открывается по человеку</span></div>
      <div class="signals">
        ${(data.managers ?? [])
          .map(
            (row) => `<button class="signal" type="button" data-manager-card="${esc(row.managerId)}">
              <div class="signal-count">${fmtNum(row.count)}</div>
              <div class="signal-title">${esc(row.manager)}</div>
              <div class="signal-sum">${fmtMoney(row.revenue, currency)} · активных ${fmtNum(row.activeCount)}</div>
            </button>`,
          )
          .join("") || '<div class="muted-note">В текущей области видимости нет менеджеров с продажами или сделками.</div>'}
      </div>
      <div style="margin-top:12px"><button class="btn-ghost" type="button" data-card-back>← К списку менеджеров</button></div>
    </div>`;
  }
  const plan = data.kpi.plan?.revenue;
  const planCard = plan?.hasPlan
    ? `<div class="kpi accent"><div class="kpi-label">План менеджера</div><div class="kpi-value">${fmtPct(plan.pct)}</div>
       <div class="kpi-foot"><span class="status-chip" data-status="${esc(plan.status)}">${statusText(plan.status)}</span><span>${fmtMoney(plan.plan, currency)}</span></div></div>`
    : `<div class="kpi"><div class="kpi-label">План менеджера</div><div class="kpi-value" style="font-size:20px;color:var(--muted)">не задан</div>
       <div class="kpi-foot"><span>план воронки сюда не подставляется</span></div></div>`;
  const stageMax = Math.max(...(data.active.stages ?? []).map((stage) => stage.sum), 1);
  return `
    <div class="panel">
      <div class="panel-head"><h2 class="panel-title">${esc(data.profile.name)}</h2>
        <span class="panel-note">${data.profile.departmentIds?.length ? `отдел ${data.profile.departmentIds.join(", ")}` : "без отдела"} · ${esc(data.range.label)}</span></div>
      ${data.profile.found ? "" : '<div class="muted-note">Сотрудник не найден в снимке — показаны только сделки с его ID.</div>'}
      <button class="btn-ghost" type="button" data-card-back>← К списку менеджеров</button>
    </div>

    <div class="kpi-row">
      <div class="kpi"><div class="kpi-label">Выручка</div><div class="kpi-value">${fmtMoney(data.kpi.revenue, currency)}</div>
        <div class="kpi-foot">${deltaChip(data.kpi.revenueDelta)}<span>к прошлому периоду</span></div></div>
      <div class="kpi"><div class="kpi-label">Продажи</div><div class="kpi-value">${fmtNum(data.kpi.count)}<small>сделок</small></div>
        <div class="kpi-foot">${deltaChip(data.kpi.countDelta)}<span>успешных закрытий</span></div></div>
      <div class="kpi"><div class="kpi-label">Средний чек</div><div class="kpi-value">${fmtMoney(data.kpi.avg, currency)}</div>
        <div class="kpi-foot">${deltaChip(data.kpi.avgDelta)}<span>к прошлому периоду</span></div></div>
      <div class="kpi"><div class="kpi-label">Win rate</div><div class="kpi-value">${data.kpi.winRate === null ? "—" : fmtPct(data.kpi.winRate)}</div>
        <div class="kpi-foot"><span>${fmtNum(data.outcomes.success)} успех / ${fmtNum(data.outcomes.fail)} отказ</span></div></div>
      ${planCard}
    </div>

    <div class="grid-2">
      <div class="panel"><div class="panel-head"><h2 class="panel-title">Динамика выручки</h2><span class="panel-note">по дате входа в успех</span></div>
        <div class="chart-wrap">${areaChart(data.dynamics, "revenue", { currency })}</div></div>
      <div class="panel"><div class="panel-head"><h2 class="panel-title">Активная воронка</h2>
        <span class="panel-note">${fmtNum(data.active.count)} сделок · ${fmtMoney(data.active.sum, currency)}</span></div>
        <div class="funnel-list">${
          data.active.stages.length
            ? data.active.stages.map((stage) => barRow(stage.name, stage.sum, stageMax, `${fmtNum(stage.count)} · ${fmtMoney(stage.sum, currency)} · ${fmtDays(stage.medianAge)}`)).join("")
            : '<div class="muted-note">Активных сделок нет.</div>'
        }</div></div>
    </div>

    <div class="panel"><div class="panel-head"><h2 class="panel-title">Требует внимания</h2><span class="panel-note">по сделкам этого менеджера</span></div>
      <div class="signals">${data.attention
        .map((signal) => `<button class="signal" type="button" data-signal="${esc(signal.key)}" data-zero="${signal.count === 0}">
          <div class="signal-count">${fmtNum(signal.count)}</div>
          <div class="signal-title">${esc(signal.title)}</div>
          <div class="signal-sum">${signal.sum ? fmtMoney(signal.sum, currency) : esc(signal.hint)}</div>
        </button>`)
        .join("")}</div></div>

    <div class="grid-2">
      <div class="panel"><div class="panel-head"><h2 class="panel-title">Дисциплина</h2><span class="panel-note">по активным сделкам</span></div>
        <table class="table"><tbody>
          <tr><td>С будущим делом</td><td class="num strong">${fmtPct(data.discipline.withNextPct, 0)}</td></tr>
          <tr><td>Просрочено следующее действие</td><td class="num ${data.discipline.overduePct > 0 ? "neg" : ""}">${fmtPct(data.discipline.overduePct, 0)}</td></tr>
          <tr><td>Без единого дела в окне</td><td class="num">${fmtNum(data.discipline.withoutAnyActivity)}</td></tr>
        </tbody></table>
        <div class="muted-note" style="margin-top:10px">Окно дел — 120 дней; сигналы не взаимоисключающие.</div></div>
      <div class="panel"><div class="panel-head"><h2 class="panel-title">Исходы периода</h2><span class="panel-note">закрытые сделки</span></div>
        <table class="table"><tbody>
          <tr><td>Успех</td><td class="num strong">${fmtNum(data.outcomes.success)}</td><td class="num">${fmtMoney(data.outcomes.successSum, currency)}</td></tr>
          <tr><td>Отказ</td><td class="num strong">${fmtNum(data.outcomes.fail)}</td><td class="num">${fmtMoney(data.outcomes.failSum, currency)}</td></tr>
        </tbody></table>
        <div class="muted-note" style="margin-top:10px">Win rate считается от закрытых в периоде сделок, а не от всех активных.</div></div>
    </div>

    <div class="grid-2">
      <div class="panel"><div class="panel-head"><h2 class="panel-title">Продажи периода</h2><span class="panel-note">до 50 по сумме</span></div>
        ${data.sales.length
          ? `<table class="table"><tbody>${data.sales
              .map((deal) => `<tr class="clickable" data-deal="${esc(deal.id)}"><td><div class="strong">${esc(deal.title)}</div><div class="dim" style="font-size:11px">${esc(deal.company || "без компании")} · ${fmtDate(deal.saleDate)}</div></td><td class="num strong">${fmtMoney(deal.amount, deal.currency)}</td></tr>`)
              .join("")}</tbody></table>`
          : '<div class="muted-note">Продаж за период нет.</div>'}</div>
      <div class="panel"><div class="panel-head"><h2 class="panel-title">Компании</h2><span class="panel-note">выручка периода</span></div>
        <div class="funnel-list">${
          data.topCompanies.length
            ? data.topCompanies.map((row) => barRow(row.company || "Без компании", row.revenue, Math.max(...data.topCompanies.map((item) => item.revenue), 1), `${fmtNum(row.count)} · ${fmtMoney(row.revenue, currency)}`)).join("")
            : '<div class="muted-note">В сделках периода не указаны компании.</div>'
        }</div></div>
    </div>`;
}

// ---------- экран 08 ----------
function screen08(data) {
  const currency = data.freshness?.quality?.detailCurrency ?? state.meta?.currency ?? "RUB";
  const buckets = (data.dynamics ?? []).slice(-14);
  const maxBucket = Math.max(...buckets.map((row) => row.completed), 1);
  const coverageRows = data.coverage.activeDeals
    ? [
        ["С будущим делом", data.coverage.withNext],
        ["Без будущего дела", Math.max(0, data.coverage.activeDeals - data.coverage.withNext)],
        ["Без единого дела в окне", data.coverage.withoutAnyActivity],
      ]
    : [];
  return `
    ${data.activitiesAvailable ? "" : '<div class="panel"><div class="muted-note">Дела и активности недоступны: экран не показывает нули вместо данных. Причина — в предупреждении над экраном.</div></div>'}
    <div class="kpi-row">
      <div class="kpi"><div class="kpi-label">Завершено дел</div><div class="kpi-value">${fmtNum(data.kpi.completed)}</div>
        <div class="kpi-foot"><span>за ${esc(data.range.label)}</span></div></div>
      <div class="kpi"><div class="kpi-label">Запланировано</div><div class="kpi-value">${fmtNum(data.kpi.planned)}</div>
        <div class="kpi-foot"><span>будущие дела сейчас</span></div></div>
      <div class="kpi"><div class="kpi-label">Просрочено</div><div class="kpi-value ${data.kpi.overdue ? "neg" : ""}">${fmtNum(data.kpi.overdue)}</div>
        <div class="kpi-foot"><span>дедлайн уже прошёл</span></div></div>
      <div class="kpi"><div class="kpi-label">Сделок затронуто</div><div class="kpi-value">${fmtNum(data.kpi.dealsTouched)}</div>
        <div class="kpi-foot"><span>с завершённым делом периода</span></div></div>
      <div class="kpi"><div class="kpi-label">Покрытие портфеля</div><div class="kpi-value">${fmtPct(data.kpi.coveragePct)}</div>
        <div class="kpi-foot"><span>активных сделок с будущим делом</span></div></div>
    </div>

    <div class="grid-2">
      <div class="panel"><div class="panel-head"><h2 class="panel-title">По типам дел</h2><span class="panel-note">клик по числу открывает сделки</span></div>
        <table class="table">
          <thead><tr><th>Тип</th><th class="num">Завершено</th><th class="num">Запланировано</th><th class="num">Просрочено</th><th class="num">Доля</th></tr></thead>
          <tbody>
            ${(data.types ?? []).length
              ? data.types
                  .map(
                    (row) => `<tr>
                      <td class="strong">${esc(row.label)}</td>
                      <td class="num"><button class="btn-ghost" type="button" style="padding:1px 4px" data-activity-type="${row.typeId}" data-activity-state="completed">${fmtNum(row.completed)}</button></td>
                      <td class="num"><button class="btn-ghost" type="button" style="padding:1px 4px" data-activity-type="${row.typeId}" data-activity-state="planned">${fmtNum(row.planned)}</button></td>
                      <td class="num"><button class="btn-ghost" type="button" style="padding:1px 4px" data-activity-type="${row.typeId}" data-activity-state="overdue">${fmtNum(row.overdue)}</button></td>
                      <td class="num">${fmtPct(row.share, 0)}</td>
                    </tr>`,
                  )
                  .join("")
              : '<tr><td colspan="5" class="dim">За выбранный период дел нет.</td></tr>'}
          </tbody>
        </table>
        <div class="muted-note" style="margin-top:10px">Типы дел — фиксированная карта; незнакомый тип считается «Прочее» и не теряется.</div>
      </div>
      <div class="panel"><div class="panel-head"><h2 class="panel-title">По менеджерам</h2><span class="panel-note">объём и покрытие рядом</span></div>
        <table class="table">
          <thead><tr><th>Менеджер</th><th class="num">Завершено</th><th class="num">План</th><th class="num">Просрочено</th><th class="num">Сделок</th><th class="num">Покрытие</th></tr></thead>
          <tbody>
            ${(data.managers ?? []).length
              ? data.managers
                  .map(
                    (row) => `<tr>
                      <td><button class="btn-ghost" type="button" style="padding:2px 0;font-weight:600" data-manager-card="${esc(row.managerId)}">${esc(row.manager || `Сотрудник ${row.managerId}`)}</button></td>
                      <td class="num">${fmtNum(row.completed)}</td>
                      <td class="num">${fmtNum(row.planned)}</td>
                      <td class="num ${row.overdue ? "neg" : ""}">${fmtNum(row.overdue)}</td>
                      <td class="num">${fmtNum(row.deals)}</td>
                      <td class="num">${fmtPct(row.coveragePct, 0)}</td>
                    </tr>`,
                  )
                  .join("")
              : '<tr><td colspan="6" class="dim">Нет данных по менеджерам.</td></tr>'}
          </tbody>
        </table>
      </div>
    </div>

    <div class="grid-2">
      <div class="panel"><div class="panel-head"><h2 class="panel-title">Покрытие портфеля</h2><span class="panel-note">${fmtNum(data.coverage.activeDeals)} активных сделок</span></div>
        <div class="funnel-list">${
          coverageRows.length
            ? coverageRows
                .map(([label, value]) =>
                  barRow(label, value, Math.max(data.coverage.activeDeals, 1), `${fmtNum(value)}`),
                )
                .join("")
            : '<div class="muted-note">Активных сделок нет — покрытие не определено.</div>'
        }</div>
        <div class="muted-note" style="margin-top:10px">Покрытие ограничено окном дел ${fmtNum(data.windowDays ?? 120)} дней; более старые дела в снимок не попадают.</div>
      </div>
      <div class="panel"><div class="panel-head"><h2 class="panel-title">Динамика завершённых</h2><span class="panel-note">последние ${buckets.length} интервалов</span></div>
        <div class="funnel-list">${
          buckets.length
            ? buckets
                .map((row) =>
                  barRow(
                    row.label,
                    row.completed,
                    maxBucket,
                    `${fmtNum(row.completed)} завершено · ${fmtNum(row.planned)} план · ${fmtNum(row.overdue)} просрочено`,
                  ),
                )
                .join("")
            : '<div class="muted-note">Нет точек динамики.</div>'
        }</div>
      </div>
    </div>`;
}

// ---------- экран 09 ----------
function screen09(data) {
  const currency = data.freshness?.quality?.detailCurrency ?? state.meta?.currency ?? "RUB";
  return `
    <div class="kpi-row">
      <div class="kpi"><div class="kpi-label">Активных сделок</div><div class="kpi-value">${fmtNum(data.totals.activeCount)}</div>
        <div class="kpi-foot"><span>${fmtMoney(data.totals.activeSum, currency)}</span></div></div>
      <div class="kpi"><div class="kpi-label">Нарушают регламент</div><div class="kpi-value ${data.totals.violatedDeals ? "neg" : ""}">${fmtNum(data.totals.violatedDeals)}</div>
        <div class="kpi-foot"><span>${fmtMoney(data.totals.violatedSum, currency)}</span></div></div>
      <div class="kpi"><div class="kpi-label">Покрытие регламента</div><div class="kpi-value">${fmtPct(data.totals.compliancePct)}</div>
        <div class="kpi-foot"><span>сделок без нарушений</span></div></div>
      <div class="kpi"><div class="kpi-label">Пороги</div><div class="kpi-value" style="font-size:22px">${fmtNum(data.thresholds.stuckDays)} / ${fmtNum(data.thresholds.silentDays)}</div>
        <div class="kpi-foot"><span>дней на стадии / без активности</span></div></div>
    </div>

    <div class="panel"><div class="panel-head"><h2 class="panel-title">Правила</h2>
      <span class="panel-note">правила пересекаются: одна сделка может нарушать несколько</span></div>
      <div class="signals">
        ${(data.rules ?? [])
          .map(
            (rule) => `<button class="signal" type="button" data-rule="${esc(rule.key)}" data-zero="${rule.count === 0}" ${rule.available ? "" : "disabled"}>
              <div class="signal-count">${rule.available ? fmtNum(rule.count) : "—"}</div>
              <div class="signal-title">${esc(rule.title)}</div>
              <div class="signal-sum">${rule.available ? (rule.sum ? fmtMoney(rule.sum, currency) : esc(rule.hint)) : "нет данных для расчёта"}</div>
            </button>`,
          )
          .join("")}
      </div>
      <div class="muted-note" style="margin-top:10px">Пороги фиксированы в модели первой версии: 30 дней на стадии и 14 дней без активности. Праздники не учитываются.</div>
    </div>

    <div class="panel"><div class="panel-head"><h2 class="panel-title">По менеджерам</h2><span class="panel-note">у кого нарушения системны</span></div>
      <table class="table">
        <thead><tr><th>Менеджер</th><th class="num">Активных</th><th class="num">Нарушают</th><th>Какие правила</th><th class="num">Сумма</th></tr></thead>
        <tbody>
          ${(data.byManager ?? []).length
            ? data.byManager
                .map(
                  (row) => `<tr>
                    <td><button class="btn-ghost" type="button" style="padding:2px 0;font-weight:600" data-manager-card="${esc(row.managerId)}">${esc(row.manager || `Сотрудник ${row.managerId}`)}</button></td>
                    <td class="num">${fmtNum(row.activeCount)}</td>
                    <td class="num ${row.violatedDeals ? "neg" : ""}">${fmtNum(row.violatedDeals)}</td>
                    <td class="dim" style="font-size:12px">${Object.entries(row.byRule ?? {}).map(([key, value]) => `${esc(key)}: ${fmtNum(value)}`).join(" · ") || "—"}</td>
                    <td class="num">${fmtMoney(row.sum, currency)}</td>
                  </tr>`,
                )
                .join("")
            : '<tr><td colspan="5" class="dim">Активных сделок нет.</td></tr>'}
        </tbody>
      </table>
      ${!data.activitiesAvailable ? '<div class="muted-note" style="margin-top:10px">Дела недоступны: правила по активности не посчитаны и не считаются нулём.</div>' : ""}
    </div>`;
}

// ---------- экран 10 ----------
function screen10(data) {
  const currency = data.freshness?.quality?.detailCurrency ?? state.meta?.currency ?? "RUB";
  const maxSize = Math.max(...(data.bySize ?? []).map((row) => row.sum), 1);
  const maxCycle = Math.max(...(data.byCycle ?? []).map((row) => row.sum), 1);
  return `
    <div class="kpi-row">
      <div class="kpi"><div class="kpi-label">Потеряно</div><div class="kpi-value">${fmtMoney(data.kpi.lostSum, currency)}</div>
        <div class="kpi-foot">${deltaChip(data.kpi.lostDelta)}<span>к прошлому периоду</span></div></div>
      <div class="kpi"><div class="kpi-label">Отказов</div><div class="kpi-value">${fmtNum(data.kpi.lostCount)}</div>
        <div class="kpi-foot"><span>сделок за период</span></div></div>
      <div class="kpi"><div class="kpi-label">Доля отказов</div><div class="kpi-value">${fmtPct(data.kpi.lossRate)}</div>
        <div class="kpi-foot"><span>среди закрытых сделок</span></div></div>
      <div class="kpi"><div class="kpi-label">Средняя потеря</div><div class="kpi-value">${fmtMoney(data.kpi.avgLost, currency)}</div>
        <div class="kpi-foot"><span>медиана ${fmtMoney(data.kpi.medianLost, currency)}</span></div></div>
      <div class="kpi"><div class="kpi-label">Цикл до отказа</div><div class="kpi-value">${fmtDays(data.kpi.medianCycleDays)}</div>
        <div class="kpi-foot"><span>медиана от входа в работу</span></div></div>
    </div>

    <div class="panel"><div class="muted-note">Причина отказа в данных не читается: экран не подписывает потери выдуманными причинами. Разбор идёт по месту, сумме, менеджеру и длительности цикла.</div></div>

    <div class="panel"><div class="panel-head"><h2 class="panel-title">Где теряем</h2><span class="panel-note">последняя рабочая стадия перед отказом</span></div>
      <table class="table">
        <thead><tr><th>Стадия</th><th class="num">Сделок</th><th class="num">Сумма</th><th class="num">Доля</th><th class="num">Дней на стадии</th></tr></thead>
        <tbody>
          ${(data.byStage ?? []).length
            ? data.byStage
                .map(
                  (row) => `<tr class="clickable" data-loss-stage="${esc(row.code)}">
                    <td class="strong">${esc(row.name)}</td>
                    <td class="num">${fmtNum(row.count)}</td>
                    <td class="num">${fmtMoney(row.sum, currency)}</td>
                    <td class="num">${fmtPct(row.share, 0)}</td>
                    <td class="num">${fmtDays(row.medianDaysOnStage)}</td>
                  </tr>`,
                )
                .join("")
            : '<tr><td colspan="5" class="dim">Отказов за период нет.</td></tr>'}
        </tbody>
      </table>
      ${data.stageUnknown?.count ? `<div class="muted-note" style="margin-top:10px">Без истории стадий осталось ${fmtNum(data.stageUnknown.count)} отказов на ${fmtMoney(data.stageUnknown.sum, currency)} — их место потери неизвестно, а не «нулевое».</div>` : ""}
    </div>

    <div class="grid-2">
      <div class="panel"><div class="panel-head"><h2 class="panel-title">По менеджерам</h2><span class="panel-note">сумма и доля отказов</span></div>
        <table class="table">
          <thead><tr><th>Менеджер</th><th class="num">Сделок</th><th class="num">Сумма</th><th class="num">Доля отказов</th><th></th></tr></thead>
          <tbody>
            ${(data.byManager ?? []).length
              ? data.byManager
                  .map(
                    (row) => `<tr>
                      <td><button class="btn-ghost" type="button" style="padding:2px 0;font-weight:600" data-manager-card="${esc(row.managerId)}">${esc(row.manager || `Сотрудник ${row.managerId}`)}</button></td>
                      <td class="num">${fmtNum(row.count)}</td>
                      <td class="num">${fmtMoney(row.sum, currency)}</td>
                      <td class="num">${fmtPct(row.lossRate, 0)}</td>
                      <td class="num"><button class="btn-ghost" type="button" style="padding:1px 6px" data-loss-manager="${esc(row.managerId)}">сделки</button></td>
                    </tr>`,
                  )
                  .join("")
              : '<tr><td colspan="5" class="dim">Потерь нет.</td></tr>'}
          </tbody>
        </table>
      </div>
      <div class="panel"><div class="panel-head"><h2 class="panel-title">По воронкам</h2><span class="panel-note">где отказы дороже</span></div>
        <table class="table">
          <thead><tr><th>Воронка</th><th class="num">Сделок</th><th class="num">Сумма</th><th class="num">Доля</th></tr></thead>
          <tbody>
            ${(data.byFunnel ?? []).length
              ? data.byFunnel
                  .map(
                    (row) => `<tr><td class="strong">${esc(row.category ?? `Воронка ${row.categoryId}`)}</td><td class="num">${fmtNum(row.count)}</td><td class="num">${fmtMoney(row.sum, currency)}</td><td class="num">${fmtPct(row.share, 0)}</td></tr>`,
                  )
                  .join("")
              : '<tr><td colspan="4" class="dim">Потерь нет.</td></tr>'}
          </tbody>
        </table>
      </div>
    </div>

    <div class="grid-2">
      <div class="panel"><div class="panel-head"><h2 class="panel-title">По размеру сделки</h2><span class="panel-note">мелкие пачкой или крупные по одной</span></div>
        <div class="funnel-list">${(data.bySize ?? []).map((row) => barRow(row.label, row.sum, maxSize, `${fmtNum(row.count)} · ${fmtMoney(row.sum, currency)}`)).join("")}</div></div>
      <div class="panel"><div class="panel-head"><h2 class="panel-title">По длительности цикла</h2><span class="panel-note">быстро отказываем или держим до финала</span></div>
        <div class="funnel-list">${(data.byCycle ?? []).map((row) => barRow(row.label, row.sum, maxCycle, `${fmtNum(row.count)} · ${fmtMoney(row.sum, currency)}`)).join("")}</div></div>
    </div>

    <div class="panel"><div class="panel-head"><h2 class="panel-title">Крупнейшие потери</h2><span class="panel-note">нажмите на сделку</span></div>
      ${data.topLost.length
        ? `<table class="table"><tbody>${data.topLost
            .map((deal) => `<tr class="clickable" data-deal="${esc(deal.id)}"><td><div class="strong">${esc(deal.title)}</div><div class="dim" style="font-size:11px">${esc(deal.company || "без компании")} · ${esc(deal.manager)} · ${esc(deal.stage)}</div></td><td class="num strong">${fmtMoney(deal.amount, deal.currency)}</td></tr>`)
            .join("")}</tbody></table>`
        : '<div class="muted-note">Отказов за период нет.</div>'}
    </div>`;
}

// ---------- экран 11 ----------
function screen11(data) {
  const currency = data.freshness?.quality?.detailCurrency ?? state.meta?.currency ?? "RUB";
  const forecast = data.forecast;
  const plan = data.plan;
  const planCard = plan?.hasPlan
    ? `<div class="kpi accent"><div class="kpi-label">План и прогноз</div><div class="kpi-value">${fmtPct(plan.pct)}</div>
       <div class="kpi-foot"><span class="status-chip" data-status="${esc(plan.status)}">${statusText(plan.status)}</span><span>${fmtMoney(plan.plan, currency)}</span></div></div>`
    : `<div class="kpi"><div class="kpi-label">План периода</div><div class="kpi-value" style="font-size:20px;color:var(--muted)">не задан</div>
       <div class="kpi-foot"><span>прогноз показан без плана</span></div></div>`;
  return `
    <div class="kpi-row">
      <div class="kpi"><div class="kpi-label">Взвешенный прогноз</div><div class="kpi-value">${fmtMoney(forecast.weighted, currency)}</div>
        <div class="kpi-foot"><span>из ${fmtMoney(forecast.sum, currency)} активных</span></div></div>
      <div class="kpi"><div class="kpi-label">Сделок в прогнозе</div><div class="kpi-value">${fmtNum(forecast.deals)}</div>
        <div class="kpi-foot"><span>ожидаемо ${nf1.format(forecast.expectedCount)} успешных</span></div></div>
      <div class="kpi"><div class="kpi-label">Осторожный сценарий</div><div class="kpi-value">${fmtMoney(forecast.pessimistic, currency)}</div>
        <div class="kpi-foot"><span>вероятности −20%</span></div></div>
      <div class="kpi"><div class="kpi-label">Оптимистичный</div><div class="kpi-value">${fmtMoney(forecast.optimistic, currency)}</div>
        <div class="kpi-foot"><span>вероятности +20%</span></div></div>
      ${planCard}
    </div>

    <div class="panel">
      <div class="panel-head"><h2 class="panel-title">Вероятности стадий</h2>
        <span class="panel-note">${data.probabilitySource === "history" ? "историческая конверсия закрытых сделок" : "история недоступна — линейная шкала по порядку стадий"}</span></div>
      <table class="table">
        <thead><tr><th>Стадия</th><th class="num">Вероятность</th><th>Источник</th><th class="num">Сделок</th><th class="num">Сумма</th><th class="num">Вклад в прогноз</th></tr></thead>
        <tbody>
          ${(data.byStage ?? []).length
            ? data.byStage
                .map(
                  (row) => `<tr>
                    <td class="strong">${esc(row.name)}</td>
                    <td class="num">${fmtPct(row.probability, 0)}</td>
                    <td class="dim" style="font-size:12px">${row.source === "history" ? "история" : "линейная"}</td>
                    <td class="num">${fmtNum(row.count)}</td>
                    <td class="num">${fmtMoney(row.sum, currency)}</td>
                    <td class="num strong">${fmtMoney(row.weighted, currency)}</td>
                  </tr>`,
                )
                .join("")
            : '<tr><td colspan="6" class="dim">Активных сделок для прогноза нет.</td></tr>'}
        </tbody>
      </table>
      <div class="muted-note" style="margin-top:10px">Вероятность стадии — доля успехов среди закрытых сделок, проходивших через неё. Сценарии — это коридор ±20% к вероятностям, а не обещание.</div>
    </div>

    <div class="grid-2">
      <div class="panel"><div class="panel-head"><h2 class="panel-title">Прогноз по менеджерам</h2><span class="panel-note">вклад в ожидаемый результат</span></div>
        <table class="table">
          <thead><tr><th>Менеджер</th><th class="num">Сделок</th><th class="num">Сумма</th><th class="num">Вклад</th></tr></thead>
          <tbody>
            ${(data.byManager ?? []).length
              ? data.byManager
                  .map(
                    (row) => `<tr>
                      <td><button class="btn-ghost" type="button" style="padding:2px 0;font-weight:600" data-manager-card="${esc(row.managerId)}">${esc(row.manager)}</button></td>
                      <td class="num">${fmtNum(row.count)}</td>
                      <td class="num">${fmtMoney(row.sum, currency)}</td>
                      <td class="num strong">${fmtMoney(row.weighted, currency)}</td>
                    </tr>`,
                  )
                  .join("")
              : '<tr><td colspan="4" class="dim">Нет активных сделок.</td></tr>'}
          </tbody>
        </table>
      </div>
      <div class="panel"><div class="panel-head"><h2 class="panel-title">Крупнейший вклад</h2><span class="panel-note">сумма × вероятность стадии</span></div>
        ${(data.topDeals ?? []).length
          ? `<table class="table"><tbody>${data.topDeals
              .slice(0, 10)
              .map((deal) => `<tr class="clickable" data-deal="${esc(deal.id)}">
                <td><div class="strong">${esc(deal.title)}</div><div class="dim" style="font-size:11px">${esc(deal.stage)} · ${fmtPct(deal.probability, 0)} · ${esc(deal.manager)}</div></td>
                <td class="num strong">${fmtMoney(deal.weighted, currency)}</td>
              </tr>`)
              .join("")}</tbody></table>`
          : '<div class="muted-note">Нет активных сделок для прогноза.</div>'}
      </div>
    </div>`;
}

// ---------- экран 12 ----------
function screen12(data) {
  const currency = data.freshness?.quality?.detailCurrency ?? state.meta?.currency ?? "RUB";
  const kpi = data.kpi;
  return `
    <div class="kpi-row">
      <div class="kpi"><div class="kpi-label">Выручка клиентов</div><div class="kpi-value">${fmtMoney(kpi.revenue, currency)}</div>
        <div class="kpi-foot"><span>${fmtNum(kpi.clients)} компаний в периоде</span></div></div>
      <div class="kpi"><div class="kpi-label">Повторные клиенты</div><div class="kpi-value">${fmtNum(kpi.repeatClients)}</div>
        <div class="kpi-foot"><span>${fmtPct(kpi.repeatRevenueShare, 0)} выручки</span></div></div>
      <div class="kpi"><div class="kpi-label">Новые</div><div class="kpi-value">${fmtNum(kpi.newClients)}</div>
        <div class="kpi-foot"><span>первая покупка в доступном окне</span></div></div>
      <div class="kpi"><div class="kpi-label">Вернувшиеся</div><div class="kpi-value">${fmtNum(kpi.returningClients)}</div>
        <div class="kpi-foot"><span>покупали раньше в окне</span></div></div>
      <div class="kpi"><div class="kpi-label">Средний чек клиента</div><div class="kpi-value">${fmtMoney(kpi.avgPerClient, currency)}</div>
        <div class="kpi-foot"><span>${kpi.concentrated ? "высокая концентрация" : "умеренная концентрация"}</span></div></div>
    </div>

    <div class="grid-2">
      <div class="panel"><div class="panel-head"><h2 class="panel-title">Крупнейшие клиенты</h2><span class="panel-note">клик открывает продажи компании</span></div>
        <table class="table">
          <thead><tr><th>Компания</th><th class="num">Выручка</th><th class="num">Продажи</th><th class="num">Доля</th><th>Тип</th></tr></thead>
          <tbody>
            ${(data.topClients ?? []).length
              ? data.topClients
                  .map(
                    (row) => `<tr class="clickable" data-client="${esc(row.companyId)}">
                      <td class="strong">${esc(row.company)}</td>
                      <td class="num">${fmtMoney(row.revenue, currency)}</td>
                      <td class="num">${fmtNum(row.count)}</td>
                      <td class="num">${fmtPct(row.share, 0)}</td>
                      <td class="dim" style="font-size:12px">${row.repeat ? "повторный" : "один раз"}</td>
                    </tr>`,
                  )
                  .join("")
              : '<tr><td colspan="5" class="dim">Продаж с указанной компанией за период нет.</td></tr>'}
          </tbody>
        </table>
      </div>
      <div class="panel"><div class="panel-head"><h2 class="panel-title">Концентрация</h2><span class="panel-note">доля выручки в компаниях</span></div>
        <div class="funnel-list">
          ${barRow("Топ-1", kpi.topShare.top1, 100, fmtPct(kpi.topShare.top1, 0))}
          ${barRow("Топ-3", kpi.topShare.top3, 100, fmtPct(kpi.topShare.top3, 0))}
          ${barRow("Топ-5", kpi.topShare.top5, 100, fmtPct(kpi.topShare.top5, 0))}
        </div>
        <div class="muted-note" style="margin-top:10px">Высокая концентрация — топ-3 дают 70%+ или один клиент 45%+. Это риск зависимости от одного клиента.</div>
        <div class="muted-note" style="margin-top:8px">Повторный клиент — две и более успешные продажи в окне снимка (18 месяцев).</div>
      </div>
    </div>

    <div class="panel"><div class="panel-head"><h2 class="panel-title">Все клиенты периода</h2><span class="panel-note">${fmtNum(data.clients)} компаний · сделки без компании не входят</span></div>
      <table class="table">
        <thead><tr><th>Компания</th><th class="num">Выручка</th><th class="num">Продажи</th><th class="num">Средний чек</th><th class="num">Продаж в окне</th><th>Первая в окне</th><th>Последняя</th></tr></thead>
        <tbody>
          ${(data.byCompany ?? []).length
            ? data.byCompany
                .map(
                  (row) => `<tr class="clickable" data-client="${esc(row.companyId)}">
                    <td class="strong">${esc(row.company)}${row.repeat ? ' <span class="status-chip" data-status="done">повторный</span>' : ""}</td>
                    <td class="num">${fmtMoney(row.revenue, currency)}</td>
                    <td class="num">${fmtNum(row.count)}</td>
                    <td class="num">${fmtMoney(row.avg, currency)}</td>
                    <td class="num">${fmtNum(row.lifetimeCount)}</td>
                    <td class="dim">${fmtDate(row.firstSale)}</td>
                    <td class="dim">${fmtDate(row.lastSale)}</td>
                  </tr>`,
                )
                .join("")
            : '<tr><td colspan="7" class="dim">Нет продаж с компаниями за период.</td></tr>'}
        </tbody>
      </table>
      ${kpi.withoutCompany?.count ? `<div class="muted-note" style="margin-top:10px">Сделок без компании: ${fmtNum(kpi.withoutCompany.count)} на ${fmtMoney(kpi.withoutCompany.sum, currency)} — они не входят в выручку клиентов и это не потеря.</div>` : ""}
    </div>`;
}

// ---------- рендер ----------
function renderAggregatePending(data) {
  const currency = state.meta?.currency ?? "RUB";
  const money = data.moneyByCurrency ?? {};
  const stages = data.funnel ?? data.stages ?? [];
  const card = (label, value) => `<div class="kpi"><div class="kpi-label">${label}</div><div class="kpi-value">${value}</div></div>`;
  let cards;
  if (data.screen === "01") {
    cards = card("Выручка", fmtAggregateMoney(data.kpi?.revenue, money.won, currency)) +
      card("Успешных закрытий", fmtNum(data.kpi?.salesCount)) +
      card("Активных сделок", fmtNum(data.active?.count)) +
      card("Сумма активных", fmtAggregateMoney(data.active?.sum, money.active, currency));
  } else if (data.screen === "02") {
    cards = card("Выручка", fmtAggregateMoney(data.kpi?.revenue, money.won, currency)) +
      card("Успешных закрытий", fmtNum(data.kpi?.count)) +
      card("Средний чек", fmtAggregateMoney(data.kpi?.avg, money.won, currency));
  } else if (data.screen === "03") {
    cards = card("Факт выручки", fmtAggregateMoney(data.revenue?.fact, money.won, currency)) +
      card("Факт продаж", fmtNum(data.count?.fact));
  } else {
    cards = card("Выручка", fmtAggregateMoney(data.totals?.successSum, money.won, currency)) +
      card("Успешных закрытий", fmtNum(data.totals?.success)) +
      card("Активных сделок", fmtNum(data.totals?.activeCount)) +
      card("Сумма активных", fmtAggregateMoney(data.totals?.activeSum, money.active, currency));
  }
  return `<div class="kpi-row">${cards}</div>
    ${stages.length ? `<div class="panel"><div class="panel-head"><h2 class="panel-title">Рабочие стадии</h2></div>
      <div class="funnel-list">${stages.map(stage => barRow(stage.name, stage.count ?? 0,
        Math.max(1,...stages.map(s => s.count ?? 0)), `${fmtNum(stage.count)} · ${fmtAggregateMoney(stage.sum, stage.currencies, currency)}`)).join("")}</div>
    </div>` : ""}`;
}

function qualityNotice(data) {
  const messages = [];
  if (data.aggregateQuality) {
    messages.push(data.aggregateQuality.complete
      ? "KPI и текущие остатки: агрегаты CRM по текущей семантике и дате закрытия. История, динамика и списки: отдельная детализация."
      : "Часть агрегатов CRM недоступна или усечена. Н/д означает неизвестное значение, а не ноль; подстановки из выборки сделок нет.");
    if (Object.values(data.moneyByCurrency ?? {}).some(v => Object.keys(v).length > 1)) {
      messages.push("Суммы по разным валютам показаны отдельно, без пересчёта и сложения.");
    }
  }
  if(data.freshness?.quality?.detailsUnavailable&&data.aggregateQuality)messages.push("Детализация недоступна; показаны только подтверждённые агрегаты.");
  if(data.freshness?.quality?.moneyDetailsUnavailable)messages.push("Суммы подробной выборки несопоставимы. Сводная денежная аналитика из неё не отображается.");
  if (data.freshness?.quality?.detailsPending) messages.push("Детализация ещё собирается. Показатели агрегатов уже доступны; таблицы и сигналы ниже пока не заполнены.");
  else if (data.freshness?.quality?.detailsComplete === false) {
    messages.push("Неполная детализация: суммы, количества, рейтинги и списки из снимка относятся только к загруженным строкам. Ноль в детализации не подтверждает отсутствие записей.");
  }
  for(const note of data.freshness?.quality?.notes??[])if(!messages.includes(note))messages.push(note);
  return messages.length ? `<div class="panel" role="status"><div class="muted-note">${messages.map(esc).join(" ")}</div></div>` : "";
}

function renderScreen() {
  if (state.sessionLost) return;
  const data = state.data;
  if (!data) return;
  updateChip(data.freshness);
  const renderers = {
    "01": screen01,
    "02": screen02,
    "03": screen03,
    "04": screen04,
    "05": screen05,
    "06": screen06,
    "07": screen07,
    "08": screen08,
    "09": screen09,
    "10": screen10,
    "11": screen11,
    "12": screen12,
  };
  const render = renderers[data.screen];
  view.innerHTML = render ? qualityNotice(data) + (data.aggregateQuality && (data.freshness?.quality?.detailsPending || data.freshness?.quality?.detailsUnavailable || data.freshness?.quality?.moneyDetailsUnavailable) ? renderAggregatePending(data) : data.detailMoneyUnavailable ? `<div class="panel"><div class="muted-note">Для денежной аналитики проверьте суммы и валюты или сузьте фильтр. Отдельные сделки доступны в детализации.</div></div>` : render(data)) : `<div class="panel"><div class="empty-block"><h3>Экран в разработке</h3></div></div>`;
  bindView();
}

function bindView() {
  view.querySelectorAll("[data-signal]").forEach((el) =>
    el.addEventListener("click", () => openDeals({ mode: "attention", signal: el.dataset.signal }, el.querySelector(".signal-title")?.textContent)),
  );
  view.querySelectorAll("[data-stage]").forEach((el) =>
    el.addEventListener("click", () => openDeals({ mode: "stage", stageId: el.dataset.stage }, el.querySelector(".stage-name")?.textContent)),
  );
  view.querySelectorAll("[data-manager]").forEach((el) =>
    el.addEventListener("click", () => openDeals({ mode: "manager", managerId: el.dataset.manager }, "Продажи менеджера")),
  );
  view.querySelectorAll("[data-deal]").forEach((el) =>
    el.addEventListener("click", (event) => {
      event.stopPropagation();
      openDealDetail(el.dataset.deal);
    }),
  );
  view.querySelectorAll("[data-open-plan]").forEach((el) => el.addEventListener("click", openPlanModal));
  view.querySelectorAll("[data-all-potential]").forEach((el) =>
    el.addEventListener("click", () => openDeals({ mode: "potential" }, "Активные сделки")),
  );
  view.querySelectorAll("[data-no-movement]").forEach((el) =>
    el.addEventListener("click", () => openDeals({ mode: "no-movement" }, "Без движения за период")),
  );
  view.querySelectorAll("[data-metric]").forEach((el) =>
    el.addEventListener("click", () => {
      state.chartMetric = el.dataset.metric;
      renderScreen();
    }),
  );
  view.querySelectorAll("[data-plan-toggle]").forEach((el) =>
    el.addEventListener("click", async () => {
      await api(`/api/plans/${el.dataset.planToggle}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: el.dataset.next }),
      });
      loadScreen();
    }),
  );
  view.querySelectorAll("[data-plan-delete]").forEach((el) =>
    el.addEventListener("click", async () => {
      if (!confirm("Удалить план?")) return;
      await api(`/api/plans/${el.dataset.planDelete}`, { method: "DELETE" });
      loadScreen();
    }),
  );
  view.querySelectorAll("[data-cohort]").forEach((el) =>
    el.addEventListener("click", () =>
      openDeals(
        { mode: "cohort", stageCode: el.dataset.cohort, reached: el.dataset.reached === "1" },
        el.dataset.reached === "1" ? "Дошли до следующей точки" : "Не дошли до следующей точки",
      ),
    ),
  );
  view.querySelectorAll("[data-activity-type]").forEach((el) =>
    el.addEventListener("click", () =>
      openDeals(
        { mode: "activity", typeId: Number(el.dataset.activityType), state: el.dataset.activityState },
        "Сделки с делами",
      ),
    ),
  );
  view.querySelectorAll("[data-rule]").forEach((el) =>
    el.addEventListener("click", () => {
      if (el.disabled) return;
      const key = el.dataset.rule;
      if (key === "no-movement") openDeals({ mode: "no-movement" }, "Без движения за период");
      else openDeals({ mode: "attention", signal: key }, el.querySelector(".signal-title")?.textContent);
    }),
  );
  view.querySelectorAll("[data-loss-stage]").forEach((el) =>
    el.addEventListener("click", () =>
      openDeals({ mode: "losses", stageId: el.dataset.lossStage }, "Потери на стадии"),
    ),
  );
  view.querySelectorAll("[data-loss-manager]").forEach((el) =>
    el.addEventListener("click", (event) => {
      event.stopPropagation();
      openDeals({ mode: "losses", managerId: Number(el.dataset.lossManager) }, "Потери менеджера");
    }),
  );
  view.querySelectorAll("[data-manager-card]").forEach((el) =>
    el.addEventListener("click", (event) => {
      event.stopPropagation();
      openManagerCard(el.dataset.managerCard);
    }),
  );
  view.querySelectorAll("[data-card-back]").forEach((el) =>
    el.addEventListener("click", () => setScreen("06")),
  );
  view.querySelectorAll("[data-client]").forEach((el) =>
    el.addEventListener("click", (event) => {
      event.stopPropagation();
      openDeals({ mode: "client", companyId: Number(el.dataset.client) }, "Продажи клиента");
    }),
  );
}

// ---------- drawer ----------
function filterBody() {
  return {
    preset: state.filters.preset,
    from: state.filters.from,
    to: state.filters.to,
    categoryId: state.filters.categoryId,
    managerId: state.filters.managerId === "all" ? null : state.filters.managerId,
    departmentId: state.filters.departmentId === "all" ? null : state.filters.departmentId,
  };
}

let drawerRequestId = 0;

async function requestDrawerData(payload, requestId) {
  const deadline = Date.now() + 180000;

  const current = () =>
    !state.sessionLost &&
    !drawer.hidden &&
    drawerRequestId === requestId;

  while (current() && Date.now() < deadline) {
    const result = await api("/api/deals", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
    });

    if (!current()) return null;

    if (result.res.status !== 202) return result;

    const delay = Math.min(
      10000,
      Math.max(1000, Number(result.json?.retryAfterMs) || 3000)
    );

    await new Promise(resolve => setTimeout(resolve, delay));
  }

  if (!current()) return null;

  return {
    res: { ok:false, status:504 },
    json: { error: "Данные ещё готовятся." }
  };
}

async function openDeals(body, title) {
  if (state.sessionLost) return;
  drawer.hidden = false;
  $("#drawerKicker").textContent = "Drill-down";
  $("#drawerTitle").textContent = title || "Сделки";
  $("#drawerSum").textContent = "";
  $("#drawerBody").innerHTML = `<div class="deal-detail"><div class="muted-note">Загружаем сделки…</div></div>`;
  const requestId = ++drawerRequestId;
  const payload = JSON.stringify({ ...filterBody(), ...body });
  const result = await requestDrawerData(payload, requestId);

  if (!result || state.sessionLost || requestId !== drawerRequestId) return;

  const { res, json } = result;
  if (!res.ok) {
    $("#drawerBody").innerHTML = `<div class="deal-detail"><div class="muted-note">${esc(json?.error || "Не удалось получить сделки")}</div></div>`;
    return;
  }
  $("#drawerTitle").textContent = json.label || title || "Сделки";
  $("#drawerSum").textContent = `${fmtNum(json.total)} сделок · ${fmtMoney(json.sum, json.quality?.detailCurrency ?? state.meta?.currency ?? "RUB")}${
    (json.truncated ? " · показаны первые 300" : "") + (json.quality?.detailsComplete === false ? " · неполная выборка" : "")
  }`;
  $("#drawerBody").innerHTML = json.rows.length
    ? json.rows
        .map(
          (d) => `<div class="deal-row" data-drawer-deal="${esc(d.id)}">
            <div>
              <div class="deal-title">${esc(d.title)}</div>
              <div class="deal-sub">${esc(d.company || "без компании")} · ${esc(d.stage)} · ${esc(d.manager)}</div>
            </div>
            <div class="deal-amount">${fmtMoney(d.amount, d.currency)}</div>
            <div class="deal-flags">
              ${d.stageAge !== null ? `<span class="flag">на стадии ${fmtDays(d.stageAge)}</span>` : ""}
              <span class="flag" data-tone="${d.nextAt ? "ok" : "bad"}">${
                d.nextAt ? `следующее ${fmtDate(d.nextAt)}` : d.activityKnown ? "нет следующего действия" : "действия не подтверждены"
              }</span>
              ${d.lastDoneAt ? `<span class="flag">было ${fmtDate(d.lastDoneAt)}</span>` : ""}
            </div>
          </div>`,
        )
        .join("")
    : `<div class="deal-detail"><div class="muted-note">${json.quality?.detailsComplete === false ? "В загруженной выборке сделок нет; полнота не подтверждена." : "Под этот фильтр сделок нет."}</div></div>`;
  $("#drawerBody").querySelectorAll("[data-drawer-deal]").forEach((el) =>
    el.addEventListener("click", () => openDealDetail(el.dataset.drawerDeal)),
  );
}

async function openDealDetail(id) {
  if (state.sessionLost) return;
  drawer.hidden = false;

  const requestId = ++drawerRequestId;
  const payload = JSON.stringify({
    ...filterBody(), mode: "ids", ids: [Number(id)]
  });

  $("#drawerSum").textContent = "";
  $("#drawerBody").textContent = "Данные ещё готовятся.";

  const result = await requestDrawerData(payload, requestId);

  if (!result || state.sessionLost || requestId !== drawerRequestId) return;

  const { res, json } = result;

  if (!res.ok) {
    $("#drawerBody").textContent =
      json?.error || ("HTTP " + res.status);
    return;
  }
  const deal = json?.rows?.[0];
  drawer.hidden = false;
  $("#drawerKicker").textContent = "Сделка";
  $("#drawerTitle").textContent = deal?.title || `Сделка ${id}`;
  $("#drawerSum").textContent = deal ? fmtMoneyFull(deal.amount, deal.currency) : "";
  if (!deal) {
    $("#drawerBody").innerHTML = `<div class="deal-detail"><div class="muted-note">Сделка не найдена в текущем снимке.</div></div>`;
    return;
  }
  $("#drawerBody").innerHTML = `
    <div class="deal-detail">
      <dl class="kv">
        <dt>Сумма</dt><dd>${fmtMoneyFull(deal.amount, deal.currency)}</dd>
        <dt>Воронка</dt><dd>${esc(deal.category)}</dd>
        <dt>Стадия</dt><dd>${esc(deal.stage)}</dd>
        <dt>Возраст стадии</dt><dd>${fmtDays(deal.stageAge)}</dd>
        <dt>Компания</dt><dd>${esc(deal.company || "не указана")}</dd>
        <dt>Менеджер</dt><dd>${esc(deal.manager)}</dd>
        <dt>Создана</dt><dd>${fmtDate(deal.createdAt)}</dd>
        <dt>Закрыта</dt><dd>${fmtDate(deal.closedAt)}</dd>
        <dt>Последнее дело</dt><dd>${deal.lastDoneAt ? `${fmtDate(deal.lastDoneAt)} · ${esc(deal.lastSubject)}` : "нет данных"}</dd>
        <dt>Следующее дело</dt><dd>${deal.nextAt ? `${fmtDate(deal.nextAt)} · ${esc(deal.nextSubject)}` : "не запланировано"}</dd>
      </dl>
      ${
        deal.url
          ? `<a class="link-out" href="${esc(deal.url)}" target="_blank" rel="noopener">Открыть в Bitrix24</a>`
          : `<div class="muted-note">Ссылка на портал недоступна: домен портала не передан приложению.</div>`
      }
    </div>`;
}

function closeDrawer() {
  drawerRequestId++;
  drawer.hidden = true;
}

// ---------- менеджер настроек (только ADMIN) ----------
function openModal(html) {
  const root = $("#modalRoot");
  root.innerHTML = `<div class="modal"><div class="modal-backdrop" data-close-modal></div>${html}</div>`;
  root.querySelectorAll("[data-close-modal]").forEach((el) =>
    el.addEventListener("click", () => {
      root.innerHTML = "";
    }),
  );
  return root;
}

function showAdminOnly(message) {
  openModal(`<div class="modal-card" role="dialog" aria-modal="true">
    <h2>Настройки</h2>
    <p class="muted-note">${esc(message || "Режим доступен только администратору")}.</p>
    <div class="modal-actions"><button class="btn-primary" type="button" data-close-modal>Понятно</button></div>
  </div>`);
}

async function openSettingsManager() {
  if (state.sessionLost) return;
  if (!state.me?.user?.isAdmin) {
    showAdminOnly("Режим доступен только администратору");
    return;
  }
  const { res, json } = await api("/api/settings");
  if (state.sessionLost) return;
  if (res.status === 202) {
    // Справочники воронок, отделов и сотрудников появляются вместе с первым снимком.
    // Не гоним человека прочь: ждём готовность прямо в окне настроек.
    renderSettingsWaiting();
    return;
  }
  if (res.status === 403) {
    showAdminOnly(json?.error);
    return;
  }
  if (!res.ok) {
    showAdminOnly(json?.error || "Настройки сейчас недоступны");
    return;
  }
  state.settings = {
    ...json,
    original: (json.bindings ?? []).map((b) => ({ ...b })),
    draft: (json.bindings ?? []).map((b) => ({ ...b })),
  };
  renderSettingsModal();
}

function settingsKey(binding) {
  return `${binding.categoryId}|${binding.targetType}|${binding.targetId}`;
}

// Сравниваем наборы привязок, а не порядок: перестановка тегов — не изменение.
function settingsDirty() {
  const s = state.settings;
  if (!s) return false;
  const before = s.original.map(settingsKey).sort().join(",");
  const after = s.draft.map(settingsKey).sort().join(",");
  return before !== after;
}

function renderSettingsWaiting() {
  const root = openModal(`<div class="modal-card" role="dialog" aria-modal="true">
    <h2>Менеджер настроек</h2>
    <p class="muted-note">Собираем справочники портала: воронки, отделы, сотрудники. Это первый снимок, окно откроется само.</p>
    <div class="loader-bar" style="margin:14px 0 10px"><i style="width:8%"></i></div>
    <div class="settings-note" id="settingsWaitStep">ждём первый снимок…</div>
    <div class="modal-actions" style="margin-top:16px">
      <button class="btn-ghost" type="button" data-close-modal>Закрыть</button>
    </div>
  </div>`);

  const timer = setInterval(async () => {
    if (!root.querySelector(".modal-card")) {
      clearInterval(timer);
      return;
    }
    const { json } = await api("/api/progress");
    const stepLine = root.querySelector("#settingsWaitStep");
    if (stepLine && json?.progress) {
      const current = json.progress.steps?.find((step) => step.status === "running");
      stepLine.textContent = current ? `сейчас: ${current.label}` : "завершаем сборку…";
    }
    if (json?.ready) {
      clearInterval(timer);
      await openSettingsManager();
    }
  }, 1500);
}

function renderSettingsModal() {
  const s = state.settings;
  if (!s) return;
  // Выбор вкладки, воронки и поиски переживают перерисовку окна.
  if (!s.ui) s.ui = {};
  const ui = s.ui;
  ui.tab ??= "access";
  ui.funnelId ??= null;
  ui.funnelFilter ??= "";
  ui.deptSearch ??= "";
  ui.userSearch ??= "";
  ui.adding ??= "";

  const deptName = (id) => s.departments.find((d) => String(d.id) === String(id))?.name || `Отдел ${id}`;
  const userName = (id) => s.users.find((u) => Number(u.id) === Number(id))?.name || `Сотрудник ${id}`;
  const targetName = (b) => (b.targetType === "USER" ? userName(b.targetId) : deptName(b.targetId));

  // Группируем по воронке: у одной воронки может быть много отделов и людей.
  const groups = new Map();
  for (const b of s.draft) {
    const key = String(b.categoryId);
    if (!groups.has(key)) groups.set(key, { categoryId: b.categoryId, dept: [], user: [] });
    (b.targetType === "USER" ? groups.get(key).user : groups.get(key).dept).push(b);
  }

  // Сколько человек реально получат воронку: сотрудники привязанных отделов
  // плюс личные привязки, каждый считается один раз.
  const statsFor = (categoryId) => {
    const rows = s.draft.filter((b) => Number(b.categoryId) === Number(categoryId));
    const deptIds = new Set(
      rows.filter((b) => b.targetType === "DEPARTMENT").map((b) => Number(b.targetId)),
    );
    const userIds = new Set(
      rows.filter((b) => b.targetType === "USER").map((b) => Number(b.targetId)),
    );
    const people = new Set();
    for (const user of s.users) {
      const id = Number(user.id);
      if (userIds.has(id)) people.add(id);
      else if ((user.departmentIds ?? []).some((d) => deptIds.has(Number(d)))) people.add(id);
    }
    return { departments: deptIds.size, users: userIds.size, people: people.size, total: rows.length };
  };

  const funnelQuery = ui.funnelFilter.trim().toLowerCase();
  const visibleFunnels = s.funnels.filter(
    (f) => !funnelQuery || String(f.name).toLowerCase().includes(funnelQuery),
  );
  const selectedId =
    visibleFunnels.find((f) => Number(f.id) === Number(ui.funnelId))?.id ??
    visibleFunnels.find((f) => statsFor(f.id).total)?.id ??
    visibleFunnels[0]?.id ??
    null;
  ui.funnelId = selectedId;
  const selectedFunnel = s.funnels.find((f) => Number(f.id) === Number(selectedId)) ?? null;
  const selectedGroup = groups.get(String(selectedId)) ?? { dept: [], user: [] };
  const selectedStats = statsFor(selectedId);

  const tagOf = (b) =>
    `<span class="tag" data-type="${esc(b.targetType)}">${esc(targetName(b))}<button type="button" data-remove-binding="${s.draft.indexOf(b)}" title="Убрать привязку">✕</button><button type="button" class="tag-all" data-remove-target="${esc(b.targetType)}:${esc(b.targetId)}" title="Снять получателя со всех воронок">все</button></span>`;

  const railHtml = visibleFunnels.length
    ? visibleFunnels
        .map((f) => {
          const stats = statsFor(f.id);
          const meta = stats.total
            ? `${stats.departments} отд. · ${stats.users} сотр.`
            : "нет привязок";
          return `<button type="button" class="funnel-item${
            Number(f.id) === Number(selectedId) ? " is-active" : ""
          }" data-funnel="${esc(f.id)}">
            <span class="funnel-item-name">${esc(f.name)}</span>
            <span class="funnel-item-meta${stats.total ? "" : " is-empty"}">${meta}</span>
          </button>`;
        })
        .join("")
    : `<div class="muted-note" style="padding:10px">Ничего не найдено</div>`;

  // Инлайн-добавление: поиск и чекбоксы прямо в блоке выбранной воронки.
  const pickerFor = (type) => {
    const bound = new Set(
      s.draft
        .filter((b) => Number(b.categoryId) === Number(selectedId) && b.targetType === type)
        .map((b) => String(b.targetId)),
    );
    const query = (type === "USER" ? ui.userSearch : ui.deptSearch).trim().toLowerCase();
    const source = type === "USER" ? s.users : s.departments;
    const items = source
      .filter((item) => !bound.has(String(item.id)))
      .filter((item) => !query || String(item.name).toLowerCase().includes(query))
      .map(
        (item) => `<label class="picker-row" data-name="${esc(String(item.name).toLowerCase())}">
          <input type="checkbox" value="${esc(item.id)}" />
          <span>${esc(item.name)}</span>
          <small>${type === "USER" ? `${item.departmentIds?.length ?? 0} отд.` : `${item.users} чел.`}</small>
        </label>`,
      )
      .join("");
    return `<div class="inline-add">
      <input type="search" class="inline-search" data-add-search="${type}" value="${esc(
        type === "USER" ? ui.userSearch : ui.deptSearch,
      )}" placeholder="поиск" />
      <div class="picker inline-picker" data-add-list="${type}">${
        items ||
        `<div class="picker-empty">${bound.size ? "Все уже привязаны" : "Ничего не найдено"}</div>`
      }</div>
      <div class="inline-actions">
        <button type="button" class="btn-ghost" data-add-cancel>Отмена</button>
        <button type="button" class="btn-primary" data-add-apply="${type}">Добавить</button>
      </div>
    </div>`;
  };

  const detailHtml = selectedFunnel
    ? `<div class="detail-head">
        <div>
          <h3>${esc(selectedFunnel.name)}</h3>
          <div class="audience">${
            selectedStats.total
              ? `Доступ получат <strong>${selectedStats.people}</strong> чел. · ${selectedStats.departments} отд. · ${selectedStats.users} сотр.`
              : "Привязок нет — сотрудники не увидят эту воронку."
          }</div>
        </div>
        <button type="button" class="link-btn" data-clear-funnel="${esc(selectedFunnel.id)}" ${
          selectedStats.total ? "" : "disabled"
        }>очистить воронку</button>
      </div>
      <div class="binding-block">
        <div class="block-head">
          <h4>Отделы <span class="count">${selectedGroup.dept.length}</span></h4>
          <button type="button" class="link-btn" data-add="DEPARTMENT">+ добавить</button>
        </div>
        <div class="tags">${
          selectedGroup.dept.map(tagOf).join("") ||
          `<span class="muted-note">Пока ни одного отдела</span>`
        }</div>
        ${ui.adding === "DEPARTMENT" ? pickerFor("DEPARTMENT") : ""}
      </div>
      <div class="binding-block">
        <div class="block-head">
          <h4>Сотрудники <span class="count">${selectedGroup.user.length}</span></h4>
          <button type="button" class="link-btn" data-add="USER">+ добавить</button>
        </div>
        <div class="tags">${
          selectedGroup.user.map(tagOf).join("") ||
          `<span class="muted-note">Пока ни одного сотрудника</span>`
        }</div>
        ${ui.adding === "USER" ? pickerFor("USER") : ""}
      </div>
      <div class="settings-note">Личная привязка сотрудника перекрывает привязку его отдела. Администратор видит все воронки.</div>`
    : `<div class="muted-note">Выберите воронку слева.</div>`;
  const fmtWhen = (iso) => {
    const date = new Date(iso);
    return Number.isNaN(date.getTime())
      ? "—"
      : date.toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  };
  const logHtml = (s.log ?? []).length
    ? s.log
        .map(
          (entry) =>
            `<div class="log-row"><span class="log-time">${fmtWhen(entry.at)}</span><span class="log-by">${esc(entry.by ?? "—")}</span><span class="log-delta">${
              entry.added?.length ? `+${entry.added.length}` : ""
            }${entry.added?.length && entry.removed?.length ? " / " : ""}${
              entry.removed?.length ? `−${entry.removed.length}` : ""
            }</span></div>`,
        )
        .join("")
    : `<span class="muted-note">Изменений пока не было.</span>`;

  const dirty = settingsDirty();
  const headHtml = `<div class="settings-head">
    <div>
      <h2>Доступ к воронкам</h2>
      <div class="muted-note">Кто какие воронки видит в Пульте. Изменения применяются сразу после сохранения.</div>
    </div>
    <div class="settings-head-side">
      <span class="settings-version">v${esc(s.version ?? 1)} · ${s.draft.length}${
        s.limits?.bindings ? ` / ${s.limits.bindings}` : ""
      }</span>
      ${dirty ? '<span class="dirty-badge">не сохранено</span>' : ""}
      <button class="btn-icon" type="button" data-close-modal aria-label="Закрыть">✕</button>
    </div>
  </div>`;
  const tabsHtml = `<nav class="settings-tabs" role="tablist">
    <button type="button" role="tab" data-tab="access" class="${ui.tab === "access" ? "is-active" : ""}">Доступ к воронкам</button>
    <button type="button" role="tab" data-tab="preview" class="${ui.tab === "preview" ? "is-active" : ""}">Проверить сотрудника</button>
    <button type="button" role="tab" data-tab="log" class="${ui.tab === "log" ? "is-active" : ""}">Журнал</button>
  </nav>`;
  const accessHtml = `<div class="settings-split">
    <aside class="funnel-rail">
      <input type="search" id="funnelFilter" class="rail-search" value="${esc(ui.funnelFilter)}" placeholder="поиск воронки" />
      <div class="funnel-list">${railHtml}</div>
    </aside>
    <section class="funnel-detail">${detailHtml}</section>
  </div>`;
  const previewHtml = `<section class="settings-panel settings-full">
    <h3>Проверить сотрудника</h3>
    <div class="settings-form">
      <label>Сотрудник
        <select id="previewUser">
          ${s.users.map((u) => `<option value="${esc(u.id)}">${esc(u.name)}</option>`).join("")}
        </select>
      </label>
      <button type="button" class="btn-ghost" id="previewRun">Показать доступ</button>
      <div class="preview-result" id="previewResult"><span class="muted-note">Выберите сотрудника и нажмите «Показать доступ».</span></div>
    </div>
  </section>`;
  const logHtmlBlock = `<section class="settings-panel settings-full">
    <h3>Журнал изменений</h3>
    <div class="settings-log" id="settingsLog">${logHtml}</div>
  </section>`;
  const bodyHtml = ui.tab === "preview" ? previewHtml : ui.tab === "log" ? logHtmlBlock : accessHtml;

  const root = openModal(`<div class="modal-card settings-modal" role="dialog" aria-modal="true">
    ${headHtml}
    ${tabsHtml}
    <div class="settings-body">${bodyHtml}</div>
    <div class="modal-actions settings-footer">
      <span class="form-error" id="settingsError"></span>
      <button class="btn-ghost" type="button" data-close-modal>Отмена</button>
      <button class="btn-primary" type="button" id="saveSettings">Сохранить</button>
    </div>
  </div>`);

  // Вкладки: доступ, проверка сотрудника, журнал.
  root.querySelectorAll("[data-tab]").forEach((el) => {
    el.addEventListener("click", () => {
      state.settings.ui.tab = el.dataset.tab;
      renderSettingsModal();
    });
  });

  // Поиск по воронкам скрывает строки без перерисовки — фокус не теряется.
  root.querySelector("#funnelFilter")?.addEventListener("input", (event) => {
    const query = event.target.value.trim().toLowerCase();
    state.settings.ui.funnelFilter = event.target.value;
    root.querySelectorAll(".funnel-item").forEach((item) => {
      item.hidden = Boolean(query) && !item.textContent.toLowerCase().includes(query);
    });
  });

  // Выбор воронки в рейле.
  root.querySelectorAll("[data-funnel]").forEach((el) => {
    el.addEventListener("click", () => {
      state.settings.ui.funnelId = Number(el.dataset.funnel);
      state.settings.ui.adding = "";
      renderSettingsModal();
    });
  });

  // Открыть и закрыть инлайн-добавление в блоке.
  root.querySelectorAll("[data-add]").forEach((el) => {
    el.addEventListener("click", () => {
      state.settings.ui.adding = el.dataset.add;
      renderSettingsModal();
    });
  });
  root.querySelector("[data-add-cancel]")?.addEventListener("click", () => {
    state.settings.ui.adding = "";
    renderSettingsModal();
  });

  // Поиск в инлайн-списке — без перерисовки.
  root.querySelectorAll("[data-add-search]").forEach((input) => {
    input.addEventListener("input", (event) => {
      const type = input.dataset.addSearch;
      const query = event.target.value.trim().toLowerCase();
      if (type === "USER") state.settings.ui.userSearch = event.target.value;
      else state.settings.ui.deptSearch = event.target.value;
      root.querySelectorAll(`[data-add-list="${type}"] .picker-row`).forEach((row) => {
        row.hidden = Boolean(query) && !row.dataset.name.includes(query);
      });
    });
  });

  // Добавить отмеченных в выбранную воронку.
  root.querySelectorAll("[data-add-apply]").forEach((el) => {
    el.addEventListener("click", () => {
      const type = el.dataset.addApply;
      const categoryId = Number(state.settings.ui.funnelId);
      const list = root.querySelector(`[data-add-list="${type}"]`);
      const ids = [...(list?.querySelectorAll('input[type="checkbox"]:checked') ?? [])].map((box) => box.value);
      if (!ids.length) return;
      for (const id of ids) {
        const exists = state.settings.draft.some(
          (b) => Number(b.categoryId) === categoryId && b.targetType === type && String(b.targetId) === id,
        );
        if (!exists) state.settings.draft.push({ categoryId, targetType: type, targetId: id });
      }
      state.settings.ui.adding = "";
      if (type === "USER") state.settings.ui.userSearch = "";
      else state.settings.ui.deptSearch = "";
      renderSettingsModal();
    });
  });

  // «Очистить» у воронки: снять все её привязки разом.
  root.querySelectorAll("[data-clear-funnel]").forEach((el) => {
    el.addEventListener("click", () => {
      const categoryId = Number(el.dataset.clearFunnel);
      state.settings.draft = state.settings.draft.filter((b) => Number(b.categoryId) !== categoryId);
      renderSettingsModal();
    });
  });

  // «все» у тега: снять этого получателя со всех воронок.
  root.querySelectorAll("[data-remove-target]").forEach((el) => {
    el.addEventListener("click", () => {
      const [targetType, targetId] = String(el.dataset.removeTarget).split(":");
      state.settings.draft = state.settings.draft.filter(
        (b) => !(b.targetType === targetType && String(b.targetId) === targetId),
      );
      renderSettingsModal();
    });
  });

  // Что реально увидит сотрудник с уже сохранёнными привязками.
  root.querySelector("#previewRun")?.addEventListener("click", async () => {
    const select = root.querySelector("#previewUser");
    const box = root.querySelector("#previewResult");
    const userId = select?.value;
    if (!box || !userId) return;
    box.textContent = "Считаем доступ…";
    const { res, json } = await api(`/api/settings/preview?userId=${encodeURIComponent(userId)}`);
    if (!res.ok) {
      box.textContent = json?.error || "Не удалось проверить доступ";
      return;
    }
    const modeText =
      {
        ADMIN: "видит все воронки",
        PERSONAL: "доступ по личной привязке",
        DEPARTMENT: "доступ по отделам",
        NONE: "нет доступа",
      }[json.mode] ?? json.mode;
    const funnelsHtml = json.funnels?.length
      ? json.funnels.map((f) => `<span class="tag">${esc(f.name)}</span>`).join("")
      : `<span class="muted-note">Воронок нет — сотрудник увидит «Нет доступа к воронкам».</span>`;
    box.innerHTML = `<div class="preview-mode">${esc(json.user?.name ?? "")}: <strong>${esc(modeText)}</strong>${
      json.user?.departments?.length ? ` · ${esc(json.user.departments.join(", "))}` : ""
    }</div><div class="tags">${funnelsHtml}</div>${
      json.overlap?.length
        ? `<div class="settings-note">Личная привязка перекрывает отдельскую в ${json.overlap.length} воронке(ах).</div>`
        : ""
    }`;
  });

  // Закрытие с несохранёнными правками — только после подтверждения.
  root.addEventListener(
    "click",
    (event) => {
      if (!event.target.closest("[data-close-modal]")) return;
      if (!settingsDirty()) return;
      if (!window.confirm("Есть несохранённые изменения. Закрыть без сохранения?")) {
        event.stopPropagation();
        event.preventDefault();
      }
    },
    true,
  );

  root.querySelectorAll("[data-remove-binding]").forEach((el) =>
    el.addEventListener("click", () => {
      state.settings.draft.splice(Number(el.dataset.removeBinding), 1);
      renderSettingsModal();
    }),
  );

  root.querySelector("#saveSettings")?.addEventListener("click", async () => {
    const button = root.querySelector("#saveSettings");
    button.disabled = true;
    button.textContent = "Сохраняю…";
    const { res, json } = await api("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bindings: state.settings.draft, version: state.settings.version }),
    });
    if (state.sessionLost) return;
    if (!res.ok) {
      button.disabled = false;
      button.textContent = "Сохранить";
      const errorBox = root.querySelector("#settingsError");
      errorBox.textContent = json?.error || "Не удалось сохранить";
      // Конфликт версий: кто-то сохранил раньше. Предлагаем перезагрузить, а не затирать.
      if (json?.kind === "stale_settings") {
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "btn-ghost";
        retry.style.marginLeft = "8px";
        retry.textContent = "Перезагрузить настройки";
        retry.addEventListener("click", () => openSettingsManager());
        errorBox.appendChild(retry);
      }
      return;
    }
    $("#modalRoot").innerHTML = "";
    if (await loadMeta()) await loadScreen({ silent: true });
  });
}

// ---------- модал плана ----------
function openPlanModal() {
  if (state.sessionLost) return;
  const currency = state.meta?.currency ?? "RUB";
  const today = new Date();
  const first = new Date(today.getFullYear(), today.getMonth(), 1);
  const last = new Date(today.getFullYear(), today.getMonth() + 1, 0);
  const funnelId = state.filters.categoryId === "auto" ? (state.meta?.funnels?.[0]?.id ?? 0) : state.filters.categoryId;
  const modal = document.createElement("div");
  modal.className = "modal";
  modal.innerHTML = `
    <div class="modal-backdrop" data-close-modal></div>
    <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="planModalTitle">
      <h2 id="planModalTitle">Новый план</h2>
      <div class="muted-note">План хранится в Пульте, в Bitrix24 он не записывается. Факт считается по успешным сделкам воронки.</div>
      <form id="planForm">
        <div class="form-grid">
          <label>Метрика
            <select name="metric">
              <option value="REVENUE">Выручка</option>
              <option value="SUCCESS_DEALS_COUNT">Количество продаж</option>
            </select>
          </label>
          <label>Воронка
            <select name="scopeId">
              <option value="ALL">Все воронки</option>
              ${(state.meta?.funnels ?? [])
                .map((f) => `<option value="${esc(f.id)}" ${String(f.id) === String(funnelId) ? "selected" : ""}>${esc(f.name)}</option>`)
                .join("")}
            </select>
          </label>
          <label>Целевое значение
            <input name="target" type="number" min="1" step="1" required placeholder="например 5000000" />
          </label>
          <label>Тип периода
            <select name="periodType">
              <option value="MONTH">Месяц</option>
              <option value="QUARTER">Квартал</option>
              <option value="YEAR">Год</option>
            </select>
          </label>
          <label>С
            <input name="periodFrom" type="date" value="${first.toISOString().slice(0, 10)}" required />
          </label>
          <label>По
            <input name="periodTo" type="date" value="${last.toISOString().slice(0, 10)}" required />
          </label>
          <label>Статус
            <select name="status">
              <option value="ACTIVE">ACTIVE — рабочий</option>
              <option value="DRAFT">DRAFT — черновик</option>
            </select>
          </label>
          <label class="full">Единица
            <input value="${esc(currency)}${" / сделки"}" disabled />
          </label>
        </div>
        <div class="form-error" id="planError"></div>
        <div class="modal-actions">
          <button class="btn-ghost" type="button" data-close-modal>Отмена</button>
          <button class="btn-primary" type="submit">Сохранить план</button>
        </div>
      </form>
    </div>`;
  document.body.appendChild(modal);
  const close = () => modal.remove();
  modal.querySelectorAll("[data-close-modal]").forEach((el) => el.addEventListener("click", close));
  modal.querySelector("#planForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.target);
    const payload = {
      metric: form.get("metric"),
      scopeType: "FUNNEL",
      scopeId: form.get("scopeId"),
      target: Number(form.get("target")),
      periodType: form.get("periodType"),
      periodFrom: form.get("periodFrom"),
      periodTo: form.get("periodTo"),
      status: form.get("status"),
    };
    const { res, json } = await api("/api/plans", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      modal.querySelector("#planError").textContent = json?.error || "Не удалось сохранить план";
      return;
    }
    close();
    loadScreen();
  });
}

// ---------- фильтры ----------
// Те же правила периодов, что и на сервере: считаются от сегодняшнего дня,
// поэтому «последние 7 дней» работают в любой день без ручной правки.
const PRESET_LABELS = {
  today: "Сегодня",
  week: "Неделя",
  last7: "Последние 7 дней",
  last14: "Последние 14 дней",
  last30: "Последние 30 дней",
  "prev-month": "Прошлый месяц",
  month: "Текущий месяц",
  quarter: "Квартал",
  year: "Год",
  last3: "Последние 3 месяца",
  last6: "Последние 6 месяцев",
  last12: "Последние 12 месяцев",
  all: "Всё время",
  custom: "Свой диапазон",
};

function computeRange(preset, customFrom, customTo) {
  const now = new Date();
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const dayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
  const shift = (days) => new Date(dayStart.getTime() + days * 86_400_000);
  const parse = (value, fallback) => {
    if (!value) return fallback;
    const d = new Date(`${value}T00:00:00`);
    return Number.isNaN(d.getTime()) ? fallback : d;
  };
  let from;
  let to;
  switch (preset) {
    case "today":
      from = dayStart;
      to = dayEnd;
      break;
    case "week": {
      const dow = (dayStart.getDay() + 6) % 7;
      from = shift(-dow);
      to = dayEnd;
      break;
    }
    case "last7":
      from = shift(-6);
      to = dayEnd;
      break;
    case "last14":
      from = shift(-13);
      to = dayEnd;
      break;
    case "last30":
      from = shift(-29);
      to = dayEnd;
      break;
    case "prev-month":
      from = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      to = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
      break;
    case "quarter": {
      const q = Math.floor(now.getMonth() / 3);
      from = new Date(now.getFullYear(), q * 3, 1);
      to = dayEnd;
      break;
    }
    case "year":
      from = new Date(now.getFullYear(), 0, 1);
      to = dayEnd;
      break;
    case "last3":
      from = new Date(now.getFullYear(), now.getMonth() - 2, 1);
      to = dayEnd;
      break;
    case "last6":
      from = new Date(now.getFullYear(), now.getMonth() - 5, 1);
      to = dayEnd;
      break;
    case "last12":
      from = new Date(now.getFullYear(), now.getMonth() - 11, 1);
      to = dayEnd;
      break;
    case "all":
      from = windowStart(now, 18);
      to = dayEnd;
      break;
    case "custom": {
      const f = parse(customFrom, dayStart);
      const t = parse(customTo, dayEnd);
      from = new Date(f.getFullYear(), f.getMonth(), f.getDate());
      to = new Date(t.getFullYear(), t.getMonth(), t.getDate(), 23, 59, 59, 999);
      if (to < from) [from, to] = [new Date(t.getFullYear(), t.getMonth(), t.getDate()), new Date(f.getFullYear(), f.getMonth(), f.getDate(), 23, 59, 59, 999)];
      break;
    }
    default:
      from = new Date(now.getFullYear(), now.getMonth(), 1);
      to = dayEnd;
  }
  return { from, to };
}

const fmtShortDay = (d) => d.toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" });
const fmtFullDay = (d) => d.toLocaleDateString("ru-RU");

const PERIOD_CHIPS = ["today", "week", "last7", "last30", "month", "prev-month", "quarter", "year", "all"];
const PERIOD_STORAGE = "pult.period";
const periodDraft = { preset: "prev-month", from: null, to: null };
let calMonth = startOfMonth(new Date());
let periodOpen = false;

const periodMin = () => windowStart(new Date(), 18);
const periodMax = () => endOfDay(new Date());

function periodDates() {
  return state.filters.preset === "custom"
    ? computeRange("custom", state.filters.from, state.filters.to)
    : computeRange(state.filters.preset);
}

// Кнопка в шапке: короткое название периода и точные даты под ним.
function updatePeriodTrigger() {
  const label = $("#periodBtnLabel");
  const hint = $("#periodHint");
  if (!label || !hint) return;
  const range = periodDates();
  label.textContent = PRESET_LABELS[state.filters.preset] ?? state.filters.preset;
  hint.textContent = `${fmtShortDay(range.from)}—${fmtShortDay(range.to)} · ${daysBetween(range.from, range.to)} дн.`;
  hint.title = `${fmtFullDay(range.from)} — ${fmtFullDay(range.to)}: этот диапазон уходит в запрос к снимку`;
}

function savePeriod() {
  try {
    localStorage.setItem(
      PERIOD_STORAGE,
      JSON.stringify({ preset: state.filters.preset, from: state.filters.from, to: state.filters.to }),
    );
  } catch {
    // Приватный режим браузера — период просто не запомнится.
  }
}

function restorePeriod() {
  try {
    const saved = JSON.parse(localStorage.getItem(PERIOD_STORAGE) || "null");
    if (!saved || !Object.hasOwn(PRESET_LABELS, saved.preset)) return;
    if (saved.preset === "custom") {
      const from = parseDayKey(saved.from);
      const to = parseDayKey(saved.to);
      if (!from || !to) return;
      state.filters.from = saved.from;
      state.filters.to = saved.to;
    }
    state.filters.preset = saved.preset;
  } catch {
    // Повреждённое значение не мешает работать.
  }
}

// Диапазон черновика: выбранные дни или вычисленный по чипу.
function draftDates() {
  if (periodDraft.preset === "custom") {
    if (periodDraft.from && periodDraft.to) return normalizeRange(periodDraft.from, periodDraft.to);
    if (periodDraft.from) return normalizeRange(periodDraft.from, periodDraft.from);
    return null;
  }
  const range = computeRange(periodDraft.preset);
  return normalizeRange(range.from, range.to);
}

function renderChips() {
  const box = $("#periodChips");
  if (!box) return;
  box.innerHTML = PERIOD_CHIPS.map(
    (key) =>
      `<button type="button" class="period-chip" data-chip="${key}" data-active="${periodDraft.preset === key ? 1 : 0}">${PRESET_LABELS[key]}</button>`,
  ).join("");
}

function renderCalendar() {
  const title = $("#calTitle");
  const weekdays = $("#calWeekdays");
  const grid = $("#calGrid");
  if (!title || !weekdays || !grid) return;
  title.textContent = calMonth.toLocaleDateString("ru-RU", { month: "long", year: "numeric" });
  if (!weekdays.dataset.filled) {
    weekdays.innerHTML = WEEKDAYS.map((day) => `<span>${day}</span>`).join("");
    weekdays.dataset.filled = "1";
  }
  const min = startOfDay(periodMin());
  const max = startOfDay(periodMax());
  const today = new Date();
  const draft = draftDates();
  grid.innerHTML = monthGrid(calMonth.getFullYear(), calMonth.getMonth())
    .flat()
    .map((day) => {
      const outside = day.getMonth() !== calMonth.getMonth();
      const disabled = day < min || day > max;
      const edge = draft && (isSameDay(day, draft[0]) || isSameDay(day, draft[1]));
      const inside = draft && day > draft[0] && day < draft[1];
      return `<button type="button" class="period-day"
        data-day="${dayKey(day)}"
        data-out="${outside ? 1 : 0}"
        data-in="${inside ? 1 : 0}"
        data-edge="${edge ? 1 : 0}"
        data-today="${isSameDay(day, today) ? 1 : 0}"
        ${disabled ? "disabled" : ""}>${day.getDate()}</button>`;
    })
    .join("");
}

function renderPeriodFoot() {
  const text = $("#periodFootText");
  const note = $("#periodNote");
  if (!text || !note) return;
  const draft = draftDates();
  text.textContent = draft
    ? `${fmtFullDay(draft[0])} — ${fmtFullDay(draft[1])} · ${daysBetween(draft[0], draft[1])} дн.`
    : "Выберите начало и конец диапазона";
  note.textContent = `Данные портала доступны с ${fmtFullDay(periodMin())}`;
}

function renderPeriodPop() {
  renderChips();
  renderCalendar();
  renderPeriodFoot();
}

function openPeriodPop() {
  const pop = $("#periodPop");
  if (!pop) return;
  periodDraft.preset = state.filters.preset;
  if (state.filters.preset === "custom") {
    periodDraft.from = parseDayKey(state.filters.from);
    periodDraft.to = parseDayKey(state.filters.to);
  } else {
    periodDraft.from = null;
    periodDraft.to = null;
  }
  const preview = draftDates();
  calMonth = startOfMonth(preview ? preview[1] : new Date());
  periodOpen = true;
  pop.hidden = false;
  $("#periodBtn").setAttribute("aria-expanded", "true");
  renderPeriodPop();
}

function closePeriodPop() {
  const pop = $("#periodPop");
  periodOpen = false;
  if (pop) pop.hidden = true;
  $("#periodBtn")?.setAttribute("aria-expanded", "false");
}

// Один запрос на применение: диапазон приводится к окну данных и порядку.
function applyPeriod() {
  const draft = draftDates();
  if (!draft) return;
  const [from, to] = normalizeRange(
    clampDay(draft[0], periodMin(), periodMax()),
    clampDay(draft[1], periodMin(), periodMax()),
  );
  if (periodDraft.preset === "custom") {
    state.filters.preset = "custom";
    state.filters.from = dayKey(from);
    state.filters.to = dayKey(to);
  } else {
    state.filters.preset = periodDraft.preset;
    state.filters.from = "";
    state.filters.to = "";
  }
  updatePeriodTrigger();
  savePeriod();
  closePeriodPop();
  loadScreen();
}

function bindPeriod() {
  const button = $("#periodBtn");
  const pop = $("#periodPop");
  if (!button || !pop) return;
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    if (periodOpen) closePeriodPop();
    else openPeriodPop();
  });
  pop.addEventListener("click", (event) => {
    event.stopPropagation();
    if (event.target.closest("[data-cal-prev]")) {
      calMonth = addMonths(calMonth, -1);
      renderCalendar();
      return;
    }
    if (event.target.closest("[data-cal-next]")) {
      calMonth = addMonths(calMonth, 1);
      renderCalendar();
      return;
    }
    if (event.target.closest("[data-period-reset]")) {
      periodDraft.preset = "prev-month";
      periodDraft.from = null;
      periodDraft.to = null;
      calMonth = startOfMonth(computeRange("prev-month").to);
      renderPeriodPop();
      return;
    }
    if (event.target.closest("[data-period-apply]")) {
      applyPeriod();
      return;
    }
    const chip = event.target.closest("[data-chip]");
    if (chip) {
      periodDraft.preset = chip.dataset.chip;
      periodDraft.from = null;
      periodDraft.to = null;
      calMonth = startOfMonth(computeRange(periodDraft.preset).to);
      renderPeriodPop();
      return;
    }
    const dayButton = event.target.closest("[data-day]");
    if (dayButton && !dayButton.disabled) {
      const day = parseDayKey(dayButton.dataset.day);
      if (!day) return;
      if (!periodDraft.from || periodDraft.to) {
        periodDraft.from = day;
        periodDraft.to = null;
      } else {
        periodDraft.to = day;
      }
      periodDraft.preset = "custom";
      renderPeriodPop();
    }
  });
  document.addEventListener("click", () => {
    if (periodOpen) closePeriodPop();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && periodOpen) closePeriodPop();
  });
}

function bindFilters() {
  bindPeriod();
  $("#fFunnel").addEventListener("change", (event) => {
    state.filters.categoryId = event.target.value;
    loadScreen();
  });
  $("#fDept").addEventListener("change", (event) => {
    state.filters.departmentId = event.target.value;
    loadScreen();
  });
  $("#fManager").addEventListener("change", (event) => {
    state.filters.managerId = event.target.value;
    loadScreen();
  });
  $("#fRefresh").addEventListener("click", refreshNow);
  $("#freshChip").addEventListener("click", refreshNow);
  $("#fSettings").addEventListener("click", openSettingsManager);
  nav.addEventListener("click", (event) => {
    const button = event.target.closest("[data-screen]");
    if (button && !button.disabled) setScreen(button.dataset.screen);
  });
  document.querySelectorAll("[data-close-drawer]").forEach((el) => el.addEventListener("click", closeDrawer));
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeDrawer();
  });
}

async function init() {
  const id = (location.hash.match(/^#\/(\d{2})$/)?.[1] ?? "01").padStart(2, "0");
  const screen = SCREENS.find((s) => s.id === id && s.ready) ?? SCREENS[0];
  state.screen = screen.id;
  $("#screenNum").textContent = screen.id;
  $("#screenTitle").textContent = screen.title;
  $("#screenSub").textContent = screen.sub;
  renderNav();
  restorePeriod();
  bindFilters();
  setFiltersLocked(true);
  syncOpenTabLink();
  updatePeriodTrigger();
  const { json } = await api("/api/progress");
  if (state.sessionLost) return;
  state.lastProgress = json?.progress ?? null;
  const me = await loadMe();
  if (state.sessionLost) return;
  if (me?.snapshotReady && me.scope?.mode === "NONE") {
    renderNoAccess(me.user, me.scope);
    return;
  }
  updateChip({
    builtAt: json?.builtAt,
    ageMs: json?.builtAt ? Date.now() - new Date(json.builtAt).getTime() : null,
    building: json?.building,
    progress: json?.progress ?? null,
  });
  if (json?.ready || (json?.referenceReady && ["01","02","03","04"].includes(state.screen))) {
    setFiltersLocked(false);
    if (await loadMeta()) {
      await loadScreen();
      startAutoSync();
    }
    return;
  }
  renderLoader(json?.progress ?? null, json?.warning ?? null, json?.kind ?? null);
  if (json?.building || !json?.warning) {
    void pollProgress();
  }
}

window.addEventListener("pageshow", event => { if (event.persisted) location.reload(); });
void init();
