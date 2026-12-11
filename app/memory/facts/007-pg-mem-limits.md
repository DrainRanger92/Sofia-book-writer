# pg-mem не знает `btrim`/`char_length` и ложно падает на повторном `create table`

**Симптомы (T-002, схема Postgres).** Тесты на pg-mem падали на реальной
миграции `001_init.sql`:

- `function btrim(text) does not exist` и `function char_length(text) does not
  exist` — pg-mem реализует лишь малую часть встроенных функций, а в CHECK
  стоит `char_length(btrim(title)) between 1 and 200`;
- `cannot cast type text to integer` — следствие попытки упростить CHECK до
  `btrim(title) between 1 and 200`;
- `Not supported: ... columns[0].constraints[0].type ("primary key") ...` на
  повторном `create table if not exists`: тест применяет миграцию поверх уже
  созданной схемы, и pg-mem считает часть AST непрочитанной.

**Почему это дорого.** T-002 шёл 63 шага и стоил 4 558 384 токена (14,6x
M-задачи-документа): разработчик итеративно правил `/tmp/probe/schema.sql`,
запускал пробный скрипт, менял CHECK, снова запускал и только потом трогал
`test/helpers/pg-mem.ts`. Каждая итерация — отдельный шаг по 70k+ токенов.

**Решение, которое осталось в коде.** `app/test/helpers/pg-mem.ts`:

```ts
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

`noAstCoverageCheck` снимает ложное срабатывание на повторном
`create table if not exists`; `createPg()` даёт пул с интерфейсом node-postgres,
поэтому репозитории и мигратор тестируются без подмены SQL. Миграция при этом
читается без изменений — расхождение тестовой и боевой схемы не появляется.

**Правило.** Не подгонять `001_init.sql` под pg-mem и не заводить вторую схему:
регистрируй недостающие функции в helper, а не в SQL. Новый неподдерживаемый
синтаксис сначала проверяй одноразовым скриптом в `/tmp`, затем переноси вывод в
helper; в комментарии helper фиксируй, чем тестовая среда отличается от Postgres.
Пул закрывать в `afterEach`/`afterAll`, иначе Vitest не завершается.

**Как перепроверить.** `app/test/helpers/pg-mem.ts` (регистрация функций,
`noAstCoverageCheck`), `app/src/db/migrations/001_init.sql:19` (CHECK), тесты
`test/migrations.test.ts` и `test/books.test.ts`; прогон `npm test` без
`DATABASE_URL`. Разбор шагов T-002 — сессия `session-256946e5…`.
