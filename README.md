# Пульт РОПа

Управленческий дашборд продаж поверх живых данных Bitrix24. Приложение читает
сделки, стадии, историю и дела через REST-прокси VibeCode, собирает снимок
в памяти и считает 12 экранов: Главная, Продажи, План/Факт, Воронка, Конверсии,
Менеджеры, Карточка менеджера, Активность, Контроль, Потери, Прогноз, Клиенты.

## Стек

- Node.js 20, ESM, **без внешних зависимостей**.
- Сервер — `node:http`, статика из `public/`, SPA на ванильном JS.
- Ключ портала живёт только на сервере; браузер ходит в `/api/*`.
- Состояние: снимок портала в памяти + `/data/settings.json` и `/data/plans.json`.

## Запуск

```bash
npm start        # node server.js, порт process.env.PORT || 3000
npm test         # node --test (84 теста, портал и сеть не нужны)
```

Ключ и адрес прокси приходят из окружения (`BITRIX_API_KEY`,
`BITRIX_API_BASE_URL`, `BITRIX_PORTAL_DOMAIN`). Без ключа сервер стартует и
честно отвечает ошибкой на `/api/*`. Локальный администратор без шлюза —
`PULT_LOCAL_ADMIN=1`.

## Структура

```
server.js        HTTP-сервер, маршруты, сборка ответов экранов
lib/             portal, snapshot, analytics, access, plans, settings, env
public/          index.html, app.js, styles.css
test/            analytics, access, screens, portal, snapshot
docs/            документация: архитектура, API, экраны, данные, runbook
```

## Документация

Начните с [docs/README.md](docs/README.md) — карта документов. Если что-то
не работает, смотрите [docs/15-runbook.md](docs/15-runbook.md): симптом →
причина → действие.

Материалы тестового задания (ссылка, сценарии, скоупы, ограничения,
инструкция проверяющему) — [docs/16-test-assignment.md](docs/16-test-assignment.md).

## Публикация

Приложение публикуется из Code-сессии VibeCode (`*.vibecode.bitrix24.tech`).
Переживает публикацию только каталог `/data`.
