# twitch-collector
Next.js (App Router) + TS + Drizzle + Supabase Postgres; веб на Vercel, воркер в GitHub Actions. Спека: plan-mvp.md, задачи: Plan.md.
- Базовая ветка: `main`. Push в `main` = деплой на Vercel, поэтому только по просьбе.
- На VPS: ветка `agent/<слаг>`, автопуш каждого проверенного шага, вливание по просьбе. На ПК владельца: коммит в текущую ветку, push по просьбе.
- На VPS: `export PATH=/opt/node26/bin:$PATH` (системный node 18 не подходит). test/typecheck/lint/build идут нативно, qnode не нужен.
- Проверка: `npm test && npm run typecheck && npm run lint`; миграции: `npm run db:generate`. Новую миграцию применять к прод-базе до пуша в `main`: воркер читает `select *` и падает без колонки.
- Токены Twitch только в шифрованном виде (src/lib/crypto.ts), не логировать. Неизвестный прогресс = `unknown`, никогда не `claimed`.
- `npm run worker` трогает реальные Twitch-аккаунты: без просьбы не запускать.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
