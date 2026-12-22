# Происхождение данных: от поля портала до цифры на экране

Документ для случая «откуда взялось это число». Цепочка всегда:
**поле прокси → нормализация → производная карта → функция расчёта → поле ответа → экран**.

## Сделки

```
GET /deals/search (closedAt) + POST /deals/search (stageSemanticId=P)
  → normalizeDeal
      id, title, categoryId, stageId, stageSemanticId,
      amount, currency, assignedById, companyId, createdAt, closedAt, updatedAt
  → dealsById (дедупликация по id)
```

| Цифра на экране | Формула / источник |
|---|---|
| Выручка 01/02/03 | `salesInPeriod` → сумма `amount` |
| Количество продаж | то же, `count` |
| Средний чек | `revenue / count` |
| Медианный чек | `median(amounts)` |
| Концентрация | доли TOP-1/3/5 от выручки |
| Активные сделки и сумма | `stageSemanticId = "P"` |
| Воронка по стадиям | группировка активных по `stageId` |
| Возраст стадии | `now − stageEnteredAt` (фолбэк `updatedAt`) |
| Разрыв плана | `plan.target − revenue` |

## Стадии и семантика

```
POST /statuses/search (DEAL_STAGE, DEAL_STAGE_<categoryId>)
  → normalizeStage: { code, name, sort, semantic: P|S|F, categoryId }
```

Используется в:

- `workingStages` — какие стадии показывать в воронке;
- восстановление `stageSemanticId`, если прокси не прислал его у сделки;
- `stageMovement` — вперёд/назад по `sort`;
- `funnelSnapshot` — порядок и названия стадий.

## История стадий

```
GET /stage-history?entityType=deal&createdAfter=…
  → normalizeHistory: { ownerId, stageId, categoryId, semantic, at }
  → сортировка по времени
  → successEntryByDeal / failEntryByDeal / stageEnteredAt / firstWorkEntry
```

| Производная | Как строится | Где используется |
|---|---|---|
| `successEntryByDeal` | последний переход в `S` | дата продажи, исходы |
| `failEntryByDeal` | последний переход в `F` | отказы периода |
| `stageEnteredAt` | последний переход сделки | возраст стадии |
| `firstWorkEntry` | первый переход в `P` | цикл сделки, «начали в периоде» |

Если истории нет: успех — `closedAt`, возраст — `updatedAt`/`createdAt`,
цикл — `null`, движение — нули.

## Дела и активности

```
POST /activities/search (ownerTypeId = 2, createdAt desc, окно 120 дней)
  → normalizeActivity: { ownerId, completed, endTime, deadline, subject }
  → groupActivities
      lastDoneAt / lastSubject  — последнее завершённое
      nextAt / nextSubject      — ближайшее незавершённое по deadline
```

Используется в:

- сигналах «без следующего действия», «просрочено», «нет активности»;
- карточке сделки (последнее/следующее дело);
- скоре потенциальных сделок (косвенно — через сигналы и карточки).

Активность без `deadline` не создаёт «следующее действие».

## Сотрудники, отделы, права

```
GET /users → normalizeUser { id, name, departmentIds }
GET /departments → { id, name, sort }
  → departments: { id, name, sort, userIds[] }
```

| Что | Откуда |
|---|---|
| Имя менеджера в таблицах | `userById` |
| Фильтр по отделу | `department.userIds` ∩ `assignedById` |
| Область видимости | `identity.departmentIds` + привязки |
| «Нет доступа» | `resolveScope → NONE` |

Если сотрудник не найден в снимке, имя будет «Сотрудник N», а его отделы —
пустыми: доступ по отделу не сработает.

## Компании

```
POST /companies/search → { id, title } → companyById
```

Используется в названии компании в карточках и в разрезе «Компании» на экране 02.
Сделки без `companyId` в разрез не попадают.

## Планы

```
/data/plans.json
  → budgetFact (выбор активного плана по метрике/области/периоду)
  → planFact (pct, remaining, expectedPct, deviationPct, status)
  → gap.hasPlan (есть ли план по выручке) и gap.remaining (остаток)
     → блок «Что может закрыть разрыв» на экране 03
  → pfaTrajectory (factCum vs planCum)
```

Планы не читаются из портала и не пишутся в него. Источник — только файл
и действия пользователя.

## Настройки доступа

```
/data/settings.json → resolveScope → allowed[]
  → filterDeals (allowedCategories)
  → allowedFunnels (фильтр воронок)
  → checkCategoryAccess (запрошенная воронка)
```

## Сводная таблица «экран → источники»

| Экран | Сделки | История | Дела | Пользователи | Компании | Планы | Настройки |
|---|---|---|---|---|---|---|---|
| 01 Главная | да | да (возраст, продажи) | да (сигналы) | да | да (топ) | да (план выручки) | да |
| 02 Продажи | да | да (дата продажи) | нет | да | да | нет | да |
| 03 План/Факт | да | да (дата продажи) | да (флаг следующего) | да | да (карточки) | да | да |
| 04 Воронка | да | да (движение, цикл) | нет | да | да (карточки) | нет | да |

## Быстрая проверка конкретного числа

1. Найдите экран и поле по таблице выше.
2. Посмотрите формулу в [03-metrics-rules.md](03-metrics-rules.md).
3. Проверьте, какая карта снимка участвует (`successEntryByDeal`, `stageEnteredAt`…).
4. Если поле зависит от периода — сверьте `range.from/to` в ответе.
5. Если число кажется нулевым — проверьте `freshness.quality` и фильтры
   (воронка `auto`, отдел, менеджер, окно снимка).
