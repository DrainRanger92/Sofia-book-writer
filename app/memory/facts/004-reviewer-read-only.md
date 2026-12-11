# В read-only песочнице ревьюер не видит рабочую копию: bash не читает /workspace

**Что происходит.** Reviewer запускается с `reviewer_permission_mode = read-only`
(`aidevteam.toml`); в его DSH-сессии `sandbox/mode = read-only`. В этом режиме
bash-инструмент не имеет доступа к рабочей копии:

- `ls /workspace` → `Permission denied [sandbox: file access denied under read-only mode]`;
- `git status` → `fatal: not a git repository`;
- `head specs/product.md` → ошибка чтения.

Инструменты `read`/`glob`/`grep` при этом работают и видят файлы.

**Следствие.** Ревьюер не может независимо проверить diff и состав изменений;
его вердикт опирается на полный текст файлов через `read` и на diffstat, который
передал оркестратор в промпте. В цикле #1 `VERDICT: APPROVE` сопровождался явной
оговоркой, что `git diff` получить не удалось.

**Что всё-таки защищает scope.** Детерминированные гейты: `changed_since`,
`check_protected` (VERIFY) и проверка неизменности рабочей копии после ревью
(`_worktree_snapshot`). Они, а не ревьюер, доказывают «изменён только
разрешённый файл» и «защищённые пути не задеты».

**Практика.** В read-only сессии не пытаться обойти песочницу (`ls`, `stat`,
`find`, `git`) — это стоило 40% токенов ревью (fact 002). Сразу читать файлы
через `read`/`grep`, брать масштаб изменений из diffstat и указывать ограничение
в отчёте. См. ADR-003.
