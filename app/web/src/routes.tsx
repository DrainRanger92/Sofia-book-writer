import { useState, type ReactNode } from "react";
import { Navigate, useParams, type RouteObject } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { useDictationTextsApi, useSessionApi } from "./api/context";
import { dictationTextsQueryKey } from "./api/dictation-texts";
import { queryKeys } from "./api/query";
import { AppLayout } from "./components";
import { isUuid } from "./lib/uuid";
import { FALLBACK_PATH, PATHS } from "./paths";
import { BooksScreen } from "./screens/BooksScreen";
import { ChapterScreen } from "./screens/ChapterScreen";
import { ChaptersScreen } from "./screens/ChaptersScreen";
import { DictationScreen } from "./screens/DictationScreen";
import { DraftsScreen } from "./screens/DraftsScreen";
import { EditPreviewScreen } from "./screens/EditPreviewScreen";
import { EditScreen } from "./screens/EditScreen";
import { ExportScreen } from "./screens/ExportScreen";

/**
 * Маршруты мини-приложения (specs/003-tma/plan.md §5.1).
 *
 * - неизвестный маршрут ведёт на `/books`;
 * - id из URL проверяется до запроса: невалидный или отсутствующий id
 *   отправляет на ближайший родительский экран, а не показывает пустоту;
 * - у каждого экрана есть возврат к родителю.
 */
export { FALLBACK_PATH, PATHS } from "./paths";

interface GuardProps {
  children: ReactNode;
}

function RequireUuid({
  value,
  fallback,
  children,
}: GuardProps & { value: string | undefined; fallback: string }): ReactNode {
  if (!isUuid(value)) {
    return <Navigate to={fallback} replace />;
  }
  return children;
}

function RequireBookId({ children }: GuardProps): ReactNode {
  const { bookId } = useParams<{ bookId: string }>();
  return (
    <RequireUuid value={bookId} fallback={PATHS.books}>
      {children}
    </RequireUuid>
  );
}

function RequireChapterId({ children }: GuardProps): ReactNode {
  const { chapterId } = useParams<{ chapterId: string }>();
  return (
    <RequireUuid value={chapterId} fallback={PATHS.books}>
      {children}
    </RequireUuid>
  );
}

function RequireEditId({ children }: GuardProps): ReactNode {
  const { editId } = useParams<{ editId: string }>();
  return (
    <RequireUuid value={editId} fallback={PATHS.books}>
      {children}
    </RequireUuid>
  );
}

/**
 * Оболочка TMA вокруг всех экранов (T-009): читает сессию для названия
 * активной книги и id активной главы, а счётчик черновиков запрашивает при
 * открытии меню (общий кэш с экраном «Черновики»).
 */
function TmaLayoutRoute(): ReactNode {
  const sessionApi = useSessionApi();
  const dictationTextsApi = useDictationTextsApi();
  const [menuOpen, setMenuOpen] = useState(false);
  const sessionQuery = useQuery({
    queryKey: queryKeys.session,
    queryFn: ({ signal }) => sessionApi.info({ signal }),
  });
  const draftsQuery = useQuery({
    queryKey: dictationTextsQueryKey,
    queryFn: ({ signal }) => dictationTextsApi.list({ signal }),
    enabled: menuOpen,
  });
  return (
    <AppLayout
      bookTitle={sessionQuery.data?.activeBook?.title ?? null}
      activeChapterId={sessionQuery.data?.activeChapter?.id ?? null}
      draftsCount={draftsQuery.data?.items.length ?? null}
      onMenuOpenChange={setMenuOpen}
    />
  );
}

export const routes: RouteObject[] = [
  {
    element: <TmaLayoutRoute />,
    children: [
      { path: "/", element: <Navigate to={PATHS.books} replace /> },
      { path: PATHS.books, element: <BooksScreen /> },
      // Без экрана у самой книги — возврат к списку книг, а не пустая страница.
      {
        path: "/books/:bookId",
        element: <Navigate to={PATHS.books} replace />,
      },
      {
        path: "/books/:bookId/chapters",
        element: (
          <RequireBookId>
            <ChaptersScreen />
          </RequireBookId>
        ),
      },
      { path: "/chapters", element: <Navigate to={PATHS.books} replace /> },
      {
        path: "/chapters/:chapterId",
        element: (
          <RequireChapterId>
            <ChapterScreen />
          </RequireChapterId>
        ),
      },
      {
        path: "/chapters/:chapterId/dictate",
        element: (
          <RequireChapterId>
            <DictationScreen />
          </RequireChapterId>
        ),
      },
      {
        path: "/chapters/:chapterId/edit",
        element: (
          <RequireChapterId>
            <EditScreen />
          </RequireChapterId>
        ),
      },
      { path: "/edits", element: <Navigate to={PATHS.books} replace /> },
      {
        path: "/edits/:editId",
        element: (
          <RequireEditId>
            <EditPreviewScreen />
          </RequireEditId>
        ),
      },
      { path: PATHS.export, element: <ExportScreen /> },
      { path: PATHS.drafts, element: <DraftsScreen /> },
      { path: "*", element: <Navigate to={PATHS.books} replace /> },
    ],
  },
];
