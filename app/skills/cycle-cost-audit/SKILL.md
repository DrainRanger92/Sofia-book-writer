---
name: cycle-cost-audit
description: Как посчитать фактический расход цикла по DSH-сессиям, когда journal хранит usage.tokens = 0, и сравнить его с размерами выполненных задач.
---

# Аудит расхода цикла по DSH-сессиям

## Когда применять

- LEARN/ретроспектива: нужно сравнить факт с оценками `S|M|L`.
- `.aidevteam/journal.jsonl` показывает `usage.tokens: 0` или в нём нет текущего
  инкремента (при бэкенде DSH это норма — факт `006`).
- Нужны шаги, вызовы инструментов и длительность по ролям, а не только «вызовов
  LLM: N».

## Шаги

1. Собери список сессий:

   ```sh
   ls -1 .aidevteam/dsh-home/sessions/--workspace--/session-*/session.v4.jsonl.zstd
   ```

2. Распакуй и просуммируй `usage` скриптом (Node 22+ с `zlib.zstdDecompressSync`,
   в этом проекте проверено на Node 24):

   ```js
   const fs = require("node:fs"), z = require("node:zlib"), path = require("node:path");
   const root = ".aidevteam/dsh-home/sessions/--workspace--";
   const iso = (t) => new Date(t).toISOString().replace("T", " ").slice(0, 19);
   for (const d of fs.readdirSync(root).sort()) {
     const p = path.join(root, d, "session.v4.jsonl.zstd");
     if (!fs.existsSync(p)) continue;
     const lines = z.zstdDecompressSync(fs.readFileSync(p)).toString().split("\n");
     let created = 0, last = 0, inTok = 0, outTok = 0, cache = 0, total = 0, steps = 0, tools = 0, inbox = "";
     for (const l of lines) {
       if (!l) continue;
       let e; try { e = JSON.parse(l); } catch { continue; }
       if (e.type === "session") created = e.createdAt;
       if (e.time) last = e.time;
       if (e.type === "agent/inbox/spliced" && !inbox) {
         try { inbox = e.data.inserted[0].content[0].text; } catch {}
       }
       if (e.type === "step/start") steps++;
       if (e.type === "tool/call") tools++;
       if (e.type === "assistant/message" && e.data?.usage) {
         const u = e.data.usage;
         inTok += u.inputTokens || 0; outTok += u.outputTokens || 0;
         cache += u.cacheReadTokens || 0; total += u.totalTokens || 0;
       }
     }
     console.log([d, iso(created), ((last - created) / 60000).toFixed(1) + "м",
       inTok, outTok, cache, total, steps, tools, inbox.split("\n")[0].slice(0, 90)]
       .join("\t"));
   }
   ```

   Если `require("node:zlib").zstdDecompressSync` недоступен, распакуй
   `zstd -dc` (если есть) или Python-модулем `zstandard` — важен только JSONL.

3. Определи роль и задачу по первому `agent/inbox/spliced`: developer — «Выполни
   задачу T-…», reviewer — «Проанализируй изменения…», planner — «создай plan.md
   и tasks.md», analyst — «Разбери контекст…», retro — «Ретроспектива цикла…».
4. Построй таблицу «этап/задача → размер → файлы → write/edit → шаги → токены →
   минуты → токены/шаг». Файлы и число правок бери из `tool/call` с `write`/`edit`
   (уникальные `file_path` и число вызовов), а не из диффа: новые файлы могут быть
   untracked (факт `008`). Число `edit` важнее числа файлов: T-005 менял 10 файлов,
   но сделал 35 `edit` и стоил 5,54M (факт `001`).
5. Считай не только задачи, но и полный цикл: ANALYZE + план + разработка + ревью
   + LEARN. После планирования оркестратор часто берёт из бэклога **одну** задачу
   на цикл, поэтому ревью (~2,6M) и ретро (2,1–8,7M) платятся на каждую (факт
   `010`). Если ретро ещё идёт, укажи «без ретро» и добавь его отдельной строкой.
6. Сравни с калибровкой в факте `001`: разброс внутри одного размера, отношение
   к прошлым `M`, доля планирования/ревью/LEARN. Систематический промах фиксируй
   отдельным фактом, а не только строкой в отчёте.
7. Учти ограничения: `totalTokens` включает cache-read (обычно 90%+); сумма — это
   «токеновый трафик», а не уникальные токены, поэтому отдельно показывай
   `inputTokens`/`outputTokens`. Длительность сессии может включать простой
   (intake с людьми), а число шагов — ретраи. Для ревью дополнительно считай
   долю шагов, где был только `bash`: это цена проб среды (факт `004`).

## Признаки успеха

- Таблица по ролям/задачам воспроизводится любой сессией из репозитория.
- Для каждой задачи видно шаги, токены и токены/шаг, а не только итог.
- Вывод сформулирован как бюджет для следующего планирования: шаги/файлы, а не
  «размер M».

## Антипаттерны

- Брать `usage.tokens` из journal: при DSH там структурно 0 (факт `006`).
- Считать cache-read уникальными токенами или складывать `totalTokens` с
  `inputTokens` повторно.
- Игнорировать plan/ревью-сессии, потому что у них нет размера: в инкременте MVP
  они дали 54% расхода.
- Игнорировать LEARN: ретро цикла 3 стоило 8,73M и не вошло в прошлый «полный
  день» (41,5M вместо 50,55M).
- Считать, что после планирования задачи идут пачкой: `pull_from_backlog` обычно
  даёт одну задачу на цикл, поэтому ревью и ретро умножаются на число задач.
- Делать вывод по одной задаче: размер `M` перестаёт что-либо предсказывать
  только на серии из 3–5 замеров.
