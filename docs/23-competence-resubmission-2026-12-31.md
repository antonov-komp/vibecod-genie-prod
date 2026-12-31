# Повторная сдача компетенции — состояние на 31.12.2026

Ветка: `fix/competence-review`. Коммиты исправлений: `230f774` (KPI экранов 02/03 через агрегаты), `243224e` (рендер KPI на экранах 02/03, пока детализация ещё собирается).
Замечания комиссии были составлены по старому baseline-коммиту `33760ca`.

## 1. Соответствие замечаниям

| Пункт | Реализация в коде | Автотесты |
|---|---|---|
| 1. Чтение CRM с правами сотрудника | `lib/portal-auth.js`: обязательны `X-Vibe-Authorization: Bearer vibe_session_…` и числовой `X-Vibe-User-Id`, без сессии — 401 `SESSION_REQUIRED`; `createUserPortalClient` передаёт `X-Api-Key` (OAuth app key) и `Authorization: Bearer` сессии; `/me` проверяет `type=oauth_app`, `accessMode=READONLY`, права `crm`, `user`, `department` и совпадение сотрудника с сессией; `/users/me` подтверждает активность. `lib/session-cache.js`: кэш отдельный на портал + сотрудника + SHA-256 сессии. Привязки воронок остались дополнительным ограничением. | `portal-auth.test.js`, `session-runtime.test.js` |
| 2. Основные показатели через `POST /deals/aggregate` | `lib/snapshot.js`: первичный снимок только справочники (воронки, стадии, сотрудники, отделы), широкой периодической выгрузки сделок/истории/компаний нет. Экраны 01–04 считают основные KPI (выручка, продажи, стадии, план/факт) через `/deals/aggregate` с фильтрами периода и доступа. Детализация грузится по требованию с лимитами; `lib/portal.js` возвращает `quality.complete/reason`, UI показывает неполноту. | `aggregate-quality.test.js`, `outcome-selection.test.js`, `outcome-aggregate.test.js`, `outcome-summary.test.js`, `detail-profiles.test.js`, `session-runtime.test.js` |
| 3. Очистка при отказе 401/403 | `lib/session-cache.js`: `deny`/`failed` очищают снимок, детали и задания при 401/403; `server.js` перепроверяет `entry.invalid` в `sendJson` и отдаёт `accessRevoked/dataUnavailable`; `public/app.js` очищает экран и показывает причину. Прежние данные допустимы только при временных сбоях. | `session-runtime.test.js`, `session-ui.test.js` |
| Рекомендация: планы в «План/факт» | `planVisibleInScope` применяется во всех местах чтения планов (экраны 01–05 и `GET /api/plans`); не-администратор видит только планы доступных воронок и ALL, планы менеджеров/отделов — только администратор. | `access.test.js`, `session-runtime.test.js` |

## 2. Подтверждено на опубликованном приложении 31.12.2026

- `GET /api/health`: `keyPresent=true`, `keyPolicy={"type":"oauth_app","accessMode":"READONLY","requiredScopesConfirmed":true}`.
- Автотесты: `npm test` — 172/172 passed, 0 failed.
- Живая проверка API после публикации `230f774`: экраны 01–04 отвечают 200, `aggregateQuality.complete=true`, KPI совпадают между экранами (воронка 64: 2 продажи, 23 880 ₽, активные 2 003 573,80 ₽; winRate 10%).
- Живые проверки: KPI экранов 01/04 по авто-воронке, воронкам 64, 66 и «все воронки» считаются; экран 05 и остальные основные экраны получают полную детализацию для воронки 98; после истечения TTL экран отдаёт данные сразу, обновление идёт в фоне.
- Личный ключ разработчика (baseline `docs/19-verification-report.md`, раздел 4, `personal/READWRITE`, 40 скоупов) в рантайме приложения не используется: приложение читает `VIBE_APP_KEY` и проверяет политику ключа до CRM-запросов.
- Интерфейс после публикации `243224e`: экран 02 (воронка 64 «ЛИЦЕНЗИЯ ПЕРВАЯ») показывает из агрегатов выручку 24 тыс. ₽ и 1 продажу; экран 03 — факт 24 тыс. ₽ и 1 продажу; экран 03 «все воронки» при ещё не собранной детализации показывает «ФАКТ ВЫРУЧКИ 1,3 млн ₽», «ФАКТ ПРОДАЖ 41» без ошибок консоли; экран 02 «все воронки» — выручка 1,3 млн ₽, 41 продажа.

## 3. Что нужно приложить к повторной заявке (вне кода)

- [ ] Запушить ветку `fix/competence-review` (коммит `230f774` и документация) в репозиторий.
- [ ] Обезличенный ответ `GET /v1/me` ключа опубликованного приложения: поля `type`, `accessMode`, `scopes` (без ключа и токена). В репозитории не хранится.
- [ ] `accessPolicy` опубликованного приложения — из карточки приложения на платформе (в `/me` не возвращается).
- [ ] Два скриншота интерфейса под двумя сотрудниками с разными правами на сделки одной воронки.
- [ ] Сверить полный список `scopes` из `/v1/me`: код требует `crm`, `user`, `department`; полный перечень ключа приложения ещё не выгружался.

## 4. Обезличенный ответ GET /v1/me ключа опубликованного приложения (31.12.2026)

Получено сервером приложения при проверке политики ключа (`verifyPortalIdentity` в `lib/portal-auth.js`): тот же ответ `GET /v1/me` с ключом `VIBE_APP_KEY`, без ключа, Bearer-сессии и домена портала. Администратор видит эти поля в `GET /api/health` → `keyPolicy` (коммит `38d495c`).

```json
{
  "type": "oauth_app",
  "accessMode": "READONLY",
  "scopes": ["ai_admin","biconnector","bizproc","bizprocdesigner","booking","calendar","call","catalog","contact_center","crm","delivery","department","disk","documentgenerator","entity","humanresources","im","imbot","imconnector","imopenlines","landing","lists","log","mail","main","note","pay_system","placement","sale","sign.b2e","sonet_group","task","tasks","telephony","timeman","user","user.userfield","user_basic","user_brief","userfieldconfig","vibe:ai","vibe:infra","vibe:search","vote"]
}
```

Код приложения использует только `crm`, `user`, `department`; `placement` нужен только при встраивании в меню (приложение открывается по прямой ссылке). Список `scopes` у ключа шире рекомендованного комиссией минимума — это права, выданные ключу на платформе; сужение выполняется в настройках ключа/приложения на платформе, не в коде. `accessPolicy` в `/v1/me` не возвращается — берётся из карточки приложения на платформе.
