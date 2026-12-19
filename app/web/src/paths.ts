/**
 * Пути экранов мини-приложения (specs/003-tma/plan.md §5.1,
 * specs/009-tma-prototype-redesign/plan.md §7.3).
 *
 * Отдельный модуль без React и экранов: и `routes.tsx`, и экраны берут пути
 * отсюда, поэтому ссылки не создают циклический импорт
 * `screens → routes → screens`.
 */
export const PATHS = {
  /** Основной экран «Глава» для активной главы из сессии (T-010). */
  home: "/",
  /** Единое «Оглавление»: книги и главы, карточки и формы (009/T-012). */
  toc: "/toc",
  /**
   * Прежние имена путей оставлены как ссылки на «Оглавление»: экраны главы,
   * диктовки, черновиков, правки и экспорта ведут к списку книг и глав, а
   * старые адреса `/books` и `/books/:bookId/chapters` редиректят на `/toc`.
   */
  books: "/toc",
  chapters: (_bookId: string) => "/toc",
  chapter: (chapterId: string) => `/chapters/${chapterId}`,
  /** Экран «Диктовка»: активная глава из сессии, голос уходит в черновики. */
  dictation: "/dictation",
  /** Прежний глубокий путь диктовки: редиректит на `/dictation`. */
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
 * Прежние адреса экранов «Книги» и «Главы» (спека 003): маршруты `/books` и
 * `/books/:bookId/chapters` оставлены для совместимости и редиректят на `/toc`.
 */
export const LEGACY_PATHS = {
  books: "/books",
  chapters: (bookId: string) => `/books/${bookId}/chapters`,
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
export const FALLBACK_PATH = PATHS.toc;
