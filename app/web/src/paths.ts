/**
 * Пути экранов мини-приложения (specs/003-tma/plan.md §5.1).
 *
 * Отдельный модуль без React и экранов: и `routes.tsx`, и экраны берут пути
 * отсюда, поэтому ссылка «Главы» не создаёт циклический импорт
 * `screens → routes → screens`.
 */
export const PATHS = {
  /** Основной экран «Глава» для активной главы из сессии (T-010). */
  home: "/",
  books: "/books",
  chapters: (bookId: string) => `/books/${bookId}/chapters`,
  chapter: (chapterId: string) => `/chapters/${chapterId}`,
  dictate: (chapterId: string) => `/chapters/${chapterId}/dictate`,
  edit: (chapterId: string) => `/chapters/${chapterId}/edit`,
  /** Правка выбранного абзаца: 0-основанный индекс, как у сервера (T-010). */
  editParagraph: (chapterId: string, paragraphIndex: number) =>
    `/chapters/${chapterId}/edit?paragraph=${paragraphIndex}`,
  editPreview: (editId: string) => `/edits/${editId}`,
  export: "/export",
  drafts: "/drafts",
} as const;

/**
 * Ссылка на экран экспорта с предвыбором книги и главы (T-016):
 * `/export?bookId=…&chapterId=…`. Экран «Глава» передаёт оба id, поэтому
 * открытие из главы сразу выбирает книгу, главу и вариант «глава»; без
 * параметров экран берёт активную книгу или ждёт выбора.
 */
export function exportFromChapter(bookId: string, chapterId: string): string {
  const params = new URLSearchParams({ bookId, chapterId });
  return `${PATHS.export}?${params.toString()}`;
}

/** Родительский экран для невалидного id — ближайший объявленный маршрут. */
export const FALLBACK_PATH = PATHS.books;
