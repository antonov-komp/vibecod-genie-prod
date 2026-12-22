# HTTP API

Все ответы — JSON (`application/json; charset=utf-8`, `Cache-Control: no-store`).
Статика отдаётся отдельно из `public/`; всё, что не `/api/*` и не файл, получает
`404` «Страница не найдена».

Кто и когда вызывает маршруты, описано в [11-request-flows.md](11-request-flows.md).

Общие коды:

| Код | Когда |
|---|---|
| `200` | успех |
| `201` | создан план |
| `202` | снимок ещё собирается (или ручное обновление ограничено троттлингом) |
| `400` | некорректный JSON/поля (`PlanError`, `AccessError`) |
| `403` | нет доступа к воронке или режим только для администратора |
| `404` | неизвестный маршрут/экран/план |
| `413` | тело запроса больше 128 КБ |
| `415` | тело не `application/json` |
| `502` | ошибка портала (`PortalError`) |
| `503` | снимка нет и собрать его пока нельзя (нет ключа, упала сборка) |

## Диагностика и состояние

### `GET /api/health`

Состояние ключа и снимка. Полный ответ (путь к `.env`, права ключа, ошибка сборки)
получает только администратор.

```
{ keyPresent, keySource, keyCard: { scopes, portal, checkedAt, error },
  baseUrlPresent, portalDomain, portalTimeoutMs,
  snapshot: { builtAt, building, lastError, deals, history, lastDurationMs, progress } }
```

Остальным —

```
{ keyPresent, baseUrlPresent, portalDomain,
  snapshot: { builtAt, building, deals, progress } }
```

### `GET /api/progress`

Лёгкий маршрут для экрана загрузки и автосинка.

```
{ ok: true, ready, building, progress, builtAt, refreshMs, warning, kind }
```

### `GET /api/me`

Кто я и что мне разрешено. Работает до готовности снимка (тогда `scope: null`).

```
{ user: { id, name, isAdmin, role, adminSource, gateway },
  departments: [{ id, name }],
  scope: { mode, allowed, funnels, reason } | null,
  snapshotReady }
```

### `GET /api/meta`

Справочники для фильтров: воронки (только разрешённые), стадии, сотрудники, отделы,
валюта, счётчики. Требует готовый снимок — иначе `202`/`503`.

## Снимок

### `POST /api/refresh`

Запускает пересборку в фоне. Не чаще раза в 60 секунд.

```
202 { ok: true, throttled: false, freshness }
```

При частом вызове `throttled: true` и сборка не запускается.

## Экраны

### `GET /api/screen/{01…12}`

Query-параметры:

| Параметр | Значения |
|---|---|
| `preset` | `today…custom` (по умолчанию `month`) |
| `from`, `to` | ISO-даты для `custom` |
| `categoryId` | `auto` (воронка с наибольшим числом активных сделок), `all`, число |
| `managerId` | число или отсутствует |
| `departmentId` | id отдела или отсутствует |

Ответ всегда содержит контекст:

```
{ screen: "01", range: { preset, from, to, prevFrom, prevTo, label },
  filters: { categoryId, managerId, departmentId },
  freshness: { builtAt, ageMs, building, refreshMs, progress, warning, errorKind, quality },
  …данные экрана }
```

Ошибки:

- `202` — снимок ещё собирается (`kind: "loading"`);
- `503` — снимка нет (`no_key`, `timeout`, `denied`, …);
- `403` — `scope.mode === "NONE"` или запрошена чужая воронка;
- `404` — неизвестный номер экрана.

## Drill-down сделок

### `POST /api/deals`

Тело — фильтры как у экрана плюс режим:

| `mode` | Что вернёт |
|---|---|
| `sales` | успешные продажи периода |
| `stage` | сделки на стадии `stageId` |
| `attention` | сделки сигнала `signal` (`no-next`, `overdue`, `silent`, `stuck`, `no-owner`) |
| `potential` | активные сделки, ранжированные для закрытия разрыва |
| `no-movement` | активные сделки без переходов за период |
| `manager` | продажи менеджера `managerId` |
| `cohort` | сделки когорты `stageCode`; `reached: true` — дошедшие до следующей точки |
| `activity` | сделки с делами типа `typeId` в состоянии `completed` / `planned` / `overdue` |
| `losses` | сделки в отказе за период; фильтры `stageId` (стадия потери) и `managerId` |
| `client` | продажи компании `companyId` за период |
| `ids` | сделки по списку `ids` (до 500) |

Ответ:

```
{ label, total, sum, rows: [dealCard…], truncated }
```

`rows` ограничены 300 записями; `truncated: true` говорит, что показаны не все.
Все режимы, кроме `ids`, сортируются по сумме убыванием — включая `potential`,
который на экране 03 до этого ранжировался по приоритету. В панели порядок
будет другим.

`ids` ищет только внутри текущих фильтров и окна снимка: сделка вне фильтра
или старше окна вернёт «не найдена».

Карточка сделки (`dealCard`) содержит название, сумму, компанию, менеджера,
воронку, стадию, семантику, даты, возраст стадии, последнее/следующее дело
и ссылку на портал (если передан `BITRIX_PORTAL_DOMAIN`).

## Настройки доступа (только администратор)

### `GET /api/settings`

```
{ version, updatedAt, updatedBy, bindings,
  log: [{ at, by, added: [...], removed: [...] }],
  limits: { bindings: 200 },
  funnels, departments: [{id,name,users}], users: [{id,name,departmentIds}] }
```

`log` — последние 20 изменений, новые записи первыми.

Для не-администратора — `403 { error, kind: "admin_only" }`.

### `PUT /api/settings`

Тело: `{ bindings: [{ categoryId, targetType: "DEPARTMENT"|"USER", targetId }], version }`.

Полная замена списка привязок. Валидация: воронка существует, тип допустим,
`targetId` — число, дубликаты отбрасываются, максимум 200 записей (иначе `409`).
`version` — версия из `GET`; если её уже изменил другой администратор, сервер
отвечает `409 { error, kind: "stale_settings", version, updatedAt, updatedBy }`
и ничего не пишет. Ответ: `{ bindings, version }`; изменения попадают в журнал
`/data/settings-log.json`.

### `GET /api/settings/preview?userId=N`

Только администратор: что увидит сотрудник с уже сохранёнными привязками.

```
{ user: { id, name, departments },
  mode: "ADMIN" | "PERSONAL" | "DEPARTMENT" | "NONE",
  reason, funnels: [{ id, name }],
  personal: [categoryId], department: [categoryId], overlap: [categoryId] }
```

`overlap` — воронки, где личная привязка перекрывает привязку отдела.

## Планы

| Метод | Путь | Что делает |
|---|---|---|
| `GET` | `/api/plans` | `{ plans }`: администратор — все, остальным — планы доступных воронок и общий `ALL` |
| `POST` | `/api/plans` | создать план, `201 { plan }` |
| `POST` | `/api/plans/:id/copy` | копия в `DRAFT`, тело может задать новый период |
| `PATCH` | `/api/plans/:id` | частичное обновление |
| `DELETE` | `/api/plans/:id` | удалить |

Тело плана и правила валидации — в [07-plans.md](07-plans.md).
При создании плана по воронке проверяется доступ к этой воронке.

Права: `PATCH`, `DELETE` и копирование плана требуют роли администратора.
Не-администратор может создать только план по доступной воронке; планы по
менеджерам и отделам создаёт только администратор. `GET /api/plans` без
готового снимка отвечает `202`/`503` — без снимка нельзя определить доступные
воронки (кроме администратора).

## Безопасность транспорта

На каждый ответ сервер ставит:

```
X-Content-Type-Options: nosniff
Referrer-Policy: same-origin
Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline';
  img-src 'self' data:; connect-src 'self';
  frame-ancestors 'self' https://vibecode.bitrix24.tech https://<BITRIX_PORTAL_DOMAIN>;
  base-uri 'none'; form-action 'self'
```

`frame-ancestors` перечисляет конкретные origin'ы: сам портал (из
`BITRIX_PORTAL_DOMAIN`) и обёртку платформы `https://vibecode.bitrix24.tech`.
Широкий `*` отключал бы защиту от clickjacking; чужие origin'ы по-прежнему запрещены.
Статика защищена от выхода за `public/` и от dot-файлов.
