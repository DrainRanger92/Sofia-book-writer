import { useState, type ReactNode } from "react";
import { Navigate, useParams, type RouteObject } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { useDictationTextsApi, useSessionApi } from "./api/context";
import { dictationTextsQueryKey } from "./api/dictation-texts";
import { queryKeys } from "./api/query";
import { AppLayout } from "./components";
import { isUuid } from "./lib/uuid";
import { FALLBACK_PATH, LEGACY_PATHS, PATHS } from "./paths";
import { ChapterScreen } from "./screens/ChapterScreen";
import { DictationScreen } from "./screens/DictationScreen";
import { DraftsScreen } from "./screens/DraftsScreen";
import { ExportScreen } from "./screens/ExportScreen";
import { TocScreen } from "./screens/TocScreen";

/**
 * Маршруты мини-приложения (specs/003-tma/plan.md §5.1,
 * specs/009-tma-prototype-redesign/plan.md §7.3).
 *
 * - единое «Оглавление» живёт на `/toc`; прежние `/books`, `/books/:bookId`
 *   и `/books/:bookId/chapters` (с любым id, включая невалидный) редиректят
 *   на него;
 * - неизвестный маршрут ведёт в «Оглавление»;
 * - id из URL проверяется до запроса: невалидный или отсутствующий id
 *   отправляет на ближайший родительский экран, а не показывает пустоту.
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

function RequireChapterId({ children }: GuardProps): ReactNode {
  const { chapterId } = useParams<{ chapterId: string }>();
  return (
    <RequireUuid value={chapterId} fallback={PATHS.home}>
      {children}
    </RequireUuid>
  );
}

function RequireEditId({ children }: GuardProps): ReactNode {
  const { editId } = useParams<{ editId: string }>();
  return (
    <RequireUuid value={editId} fallback={PATHS.home}>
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
      { path: PATHS.home, element: <ChapterScreen /> },
      { path: PATHS.toc, element: <TocScreen /> },
      // Прежние экраны «Книги» и «Главы» объединены в «Оглавление»: старые
      // адреса, включая невалидные id, ведут на `/toc`.
      {
        path: LEGACY_PATHS.books,
        element: <Navigate to={PATHS.books} replace />,
      },
      {
        path: "/books/:bookId",
        element: <Navigate to={PATHS.books} replace />,
      },
      {
        path: "/books/:bookId/chapters",
        element: <Navigate to={PATHS.books} replace />,
      },
      { path: "/chapters", element: <Navigate to={PATHS.toc} replace /> },
      {
        path: "/chapters/:chapterId",
        element: (
          <RequireChapterId>
            <ChapterScreen />
          </RequireChapterId>
        ),
      },
      { path: PATHS.dictation, element: <DictationScreen /> },
      // Старый глубокий путь диктовки ведёт на экран активной главы из сессии.
      {
        path: "/chapters/:chapterId/dictate",
        element: <Navigate to={PATHS.dictation} replace />,
      },
      {
        path: "/chapters/:chapterId/edit",
        element: (
          <RequireChapterId>
            <ChapterScreen />
          </RequireChapterId>
        ),
      },
      { path: "/edits", element: <Navigate to={PATHS.toc} replace /> },
      {
        path: "/edits/:editId",
        element: (
          <RequireEditId>
            <ChapterScreen />
          </RequireEditId>
        ),
      },
      { path: PATHS.export, element: <ExportScreen /> },
      { path: PATHS.drafts, element: <DraftsScreen /> },
      { path: "*", element: <Navigate to={PATHS.toc} replace /> },
    ],
  },
];
