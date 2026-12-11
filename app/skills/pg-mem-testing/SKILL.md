---
name: pg-mem-testing
description: Как тестировать SQL-миграции и репозитории на pg-mem без сети и живого Postgres, обходя неподдерживаемые функции и ложные ошибки покрытия AST.
---

# Тесты Postgres на pg-mem без сети

## Когда применять

- Нужно проверить SQL-миграции, репозитории или сервисы, которые ходят в
  Postgres, а живой базы/`DATABASE_URL` в гейтах нет.
- `npm test` должен проходить без сети, токенов и `.env` (правило `app/AGENTS.md`).
- pg-mem падает на `function … does not exist`, `cannot cast type …` или
  `Not supported: … AST …`.

## Шаги

1. Держи один общий helper (`app/test/helpers/pg-mem.ts`), а не `newDb()` в
   каждом тесте:

   ```ts
   import { DataType, newDb } from "pg-mem";
   import type { Pool } from "pg";

   const db = newDb({ noAstCoverageCheck: true });
   db.public.registerFunction({
     name: "char_length", args: [DataType.text], returns: DataType.integer,
     implementation: (value: string) => [...value].length,
   });
   db.public.registerFunction({
     name: "btrim", args: [DataType.text], returns: DataType.text,
     implementation: (value: string) => value.trim(),
   });
   const pool = new db.adapters.createPg().Pool() as Pool;
   ```

2. Применяй к тестовой базе настоящий файл миграции: `const db =
   createTestDatabase(); await runMigrations(db.pool);` — не копию SQL.
   Расхождение тестовой и боевой схемы — худший из возможных багов.
3. Если pg-mem не понимает функцию/синтаксис, сначала воспроизведи это
   одноразовым скриптом в `/tmp` на минимальном SQL, затем добавь
   `registerFunction` в helper или упрости SQL так, чтобы он работал и в
   Postgres. Не заводи вторую схему и не правь миграцию «под тест».
4. `noAstCoverageCheck: true` обязателен, если мигратор применяет
   `create table if not exists` повторно: иначе pg-mem валится на непрочитанных
   частях AST, хотя SQL корректен.
5. Пул закрывай в `afterEach`/`afterAll` (`await pool.end()`), иначе Vitest
   зависает или печатает open handles.
6. Для сервисов и роутера используй фейковый `MessagingPort` и `pg-mem`-пул;
   тесты с реальным Postgres (`TEST_DATABASE_URL`) держи opt-in и не включай в
   обычный `npm test`.
7. Транзакции и блокировки проверяй честно: `TransactionRunner` на `pg-mem`
   проходит `begin`/`commit`, условные `update ... where status = …` и
   compare-and-set по тексту, но **`rollback` и `select ... for update` там не
   настоящие**. Тестом на `pg-mem` можно доказать статусы, тексты и отсутствие
   изменений при ошибке, но не блокировку и не откат. Для этого — отдельный
   opt-in файл `test/*-live.test.ts` под `TEST_DATABASE_URL`, который без
   переменной скипается; ограничение `pg-mem` пиши в комментарии теста и в
   документации (T-011, ADR-011).
8. Проверяй изоляцию владельца: два автора, чужая книга/глава по UUID → `null`/
   `NotFound`; это дешевле сделать на pg-mem, чем на живой базе.

## Признаки успеха

- `npm test` зелёный без `DATABASE_URL`, токенов и сети.
- Тестовая схема создаётся тем же `001_init.sql`, что и боевая.
- Новый SQL проверен и на pg-mem, и (хотя бы глазами) на соответствие Postgres.
- Пулы закрыты, open handles нет.

## Антипаттерны

- `newDb()` без `noAstCoverageCheck` и без регистрации `char_length`/`btrim`:
  получишь ложные ошибки на валидной миграции (факт `007`).
- Утверждать, что тест на `pg-mem` доказал `for update` или rollback: он
  проверяет только условные `update`/CAS. Настоящие блокировки — opt-in live-тест
  (T-011, ADR-011), иначе конкурентный дефект остаётся незамеченным (факт `019`).
- Менять `CHECK (char_length(btrim(title)) …)` в миграции, чтобы угодить pg-mem.
- Открывать `pg.Pool` на реальную базу в обычных тестах.
- Оставлять пул незакрытым или гонять весь набор тестов после каждой правки
  helper'а — проверяй точечно, финальный прогон один (скил `code-gates`).
