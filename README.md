# Финансовый трекер (Finance Tracker)

Веб-приложение для учёта личных доходов и расходов на **Node.js + Express + SQLite (`node:sqlite`)** и чистом фронтенде (HTML/CSS/JS + SVG-графики).

- **Production (Vercel):** https://salary-tracker-1930.vercel.app
- **Репозиторий (GitHub):** https://github.com/abdullayakubov1500/test-salary

## Локальный запуск

```bash
npm install
npm start
```

Приложение будет доступно по адресу `http://localhost:3000`.

## Тесты

```bash
npm test
```

> Примечание: на Vercel Serverless база SQLite размещается в `/tmp/finance.db` и является эфемерной (сбрасывается при холодном старте инстанса). Для постоянного облачного хранения рекомендуется подключить внешний сервис базы данных.
