/**
 * Экран «Черновики» (specs/007-dictation-drafts/plan.md §7.3, 007/T-006;
 * specs/009-tma-prototype-redesign/plan.md §7.4, 009/T-013).
 *
 * Открывается по `/drafts`: счётчик, `SearchField` с серверным поиском
 * `GET /api/dictation/texts?q=…` (debounce ≤300 мс, устаревшие ответы
 * игнорируются ключом запроса и отменяются `AbortSignal`, пустой/пробельный
 * запрос возвращает весь список, клиентской фильтрации нет) и карточки
 * черновиков. Карточка показывает `StatusBadge` состояния/форматирования,
 * название или «Без названия», цель или «Цель не выбрана», время, превью и
 * действия «Записать»/«Открыть».
 *
 * «Открыть» открывает нижнюю шторку `DraftSheet`; «Записать» на карточке
 * выполняет явное подтверждение с целью карточки и вариантом `formatted`
 * (если готов) иначе `raw`, а при отсутствии/удалении цели открывает шторку с
 * выбором главы. Ошибки показываются на экране/в шторке и не теряют данные и
 * превью. Пока в списке есть `queued`/`running`, TanStack Query опрашивает
 * список (`refetchInterval`) без полной перезагрузки; открытая шторка
 * обновляется из того же кэша и деталей.
 *
 * Кэши списков имеют ключ `["dictation-texts", q]`, а обновление/инвалидация
 * идут по префиксу `["dictation-texts"]` (общий счётчик в меню). Мутирующие
 * POST идут под `Idempotency-Key` на логическую попытку; `DELETE` и `PATCH`
 * идемпотентны без ключа. Тексты выводятся только текстом React-узлов, без
 * небезопасной вставки разметки.
 */
import {
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import type { DictationTextListItem } from "@contracts";
import { useDictationTextsApi } from "../api/context";
import { dictationTextsListQueryKey } from "../api/dictation-texts";
import {
  Button,
  EmptyState,
  ErrorState,
  Header,
  Loading,
  Screen,
  SearchField,
  Toast,
} from "../components";
import {
  CONFIRM_FAILED_MESSAGE,
  DRAFTS_POLL_INTERVAL_MS,
  DraftSheet,
  DraftStatusBadges,
  LOAD_FAILED_MESSAGE,
  NOT_FOUND_MESSAGE,
  applyDraftUpdate,
  describeDraftActionError,
  draftTargetLabel,
  draftTitleLabel,
  formatDraftMoment,
  invalidateDraftLists,
  putConfirmedDraftChapter,
  removeDraftFromCaches,
} from "./DraftSheet";
import { describeError, isNotFound } from "../lib/errors";
import { newIdempotencyKey } from "../lib/uuid";
import { PATHS } from "../paths";

export { DRAFTS_POLL_INTERVAL_MS };

/** Задержка серверного поиска после ввода; не больше 300 мс. */
export const DRAFTS_SEARCH_DEBOUNCE_MS = 250;

type DraftCardAction = "confirm";

/** Склонение счётчика черновиков по-русски. */
export function draftsCountLabel(count: number): string {
  const abs = Math.abs(count);
  const mod10 = abs % 10;
  const mod100 = abs % 100;
  if (mod10 === 1 && mod100 !== 11) {
    return `${count} черновик`;
  }
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) {
    return `${count} черновика`;
  }
  return `${count} черновиков`;
}

function hasActiveFormatting(
  items: readonly DictationTextListItem[],
): boolean {
  return items.some(
    (item) => item.formatStatus === "queued" || item.formatStatus === "running",
  );
}

interface SheetState {
  readonly id: string;
  readonly snapshot: DictationTextListItem;
}

export function DraftsScreen(): ReactNode {
  const api = useDictationTextsApi();
  const [notice, setNotice] = useState<string | null>(null);
  const [searchInput, setSearchInput] = useState("");
  const [debouncedInput, setDebouncedInput] = useState("");
  const [sheet, setSheet] = useState<SheetState | null>(null);
  const [lastItems, setLastItems] = useState<DictationTextListItem[]>([]);

  useEffect(() => {
    if (searchInput.trim() === debouncedInput.trim()) {
      return;
    }
    const handle = setTimeout(() => {
      setDebouncedInput(searchInput);
    }, DRAFTS_SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(handle);
    };
  }, [searchInput, debouncedInput]);

  const query = debouncedInput.trim();

  const listQuery = useQuery({
    queryKey: dictationTextsListQueryKey(query),
    queryFn: ({ signal }) =>
      api.list({ q: query === "" ? undefined : query, signal }),
    staleTime: 0,
    // Пока новый поиск в пути, остаётся прежний список: экран не мигает
    // полной загрузкой и не блокируется.
    placeholderData: (previousData) => previousData,
    refetchInterval: (state) => {
      if (state.state.status === "error") {
        return false;
      }
      const items = state.state.data?.items;
      return items !== undefined && hasActiveFormatting(items)
        ? DRAFTS_POLL_INTERVAL_MS
        : false;
    },
  });

  const items = listQuery.data?.items ?? [];
  useEffect(() => {
    if (listQuery.isSuccess) {
      setLastItems(listQuery.data?.items ?? []);
    }
  }, [listQuery.isSuccess, listQuery.data]);

  const notFound = listQuery.isError && isNotFound(listQuery.error);
  const displayItems = listQuery.isSuccess ? items : lastItems;
  const counterCount =
    listQuery.data !== undefined || lastItems.length > 0
      ? displayItems.length
      : null;
  const showEmpty =
    listQuery.isSuccess && !listQuery.isPlaceholderData && items.length === 0;
  const showList = !notFound && displayItems.length > 0;
  const selectedLive =
    sheet === null
      ? null
      : items.find((item) => item.id === sheet.id) ??
        lastItems.find((item) => item.id === sheet.id) ??
        null;
  useEffect(() => {
    if (sheet !== null && selectedLive !== null && selectedLive !== sheet.snapshot) {
      setSheet({ id: sheet.id, snapshot: selectedLive });
    }
  }, [sheet, selectedLive]);
  const selectedItem = sheet === null ? null : selectedLive ?? sheet.snapshot;

  return (
    <Screen labelledBy="drafts-title">
      <Header
        title="Черновики"
        titleId="drafts-title"
        backTo={PATHS.books}
        backLabel="Назад к книгам"
      />

      <div className="drafts">
        <div className="drafts__heading">
          <h2 className="drafts__subtitle">Ваши записи</h2>
          {counterCount !== null ? (
            <p
              className="drafts__count"
              data-count={counterCount}
              aria-live="polite"
            >
              {draftsCountLabel(counterCount)}
            </p>
          ) : null}
        </div>

        <div className="drafts__search">
          <SearchField
            label="Поиск по черновикам"
            hideLabel
            value={searchInput}
            onChange={setSearchInput}
            placeholder="Поиск по названию или тексту…"
            clearLabel="Очистить поиск"
          />
          {listQuery.isPlaceholderData ? (
            <p className="drafts__searching" role="status">
              Ищем…
            </p>
          ) : null}
        </div>

        {listQuery.isPending ? <Loading label="Загрузка черновиков…" /> : null}

        {notFound ? (
          <ErrorState title="Не найдено." message={NOT_FOUND_MESSAGE} />
        ) : null}

        {listQuery.isError && !notFound ? (
          <ErrorState
            message={describeError(listQuery.error, LOAD_FAILED_MESSAGE)}
            onRetry={() => {
              void listQuery.refetch();
            }}
          />
        ) : null}

        {showEmpty ? (
          query !== "" ? (
            <EmptyState
              title="Ничего не найдено"
              description="Попробуйте изменить запрос или очистите поиск."
              action={
                <Button
                  variant="secondary"
                  onClick={() => {
                    setSearchInput("");
                  }}
                >
                  Очистить
                </Button>
              }
            />
          ) : (
            <EmptyState
              title="Черновиков пока нет"
              description="Здесь появятся не подтверждённые тексты и черновики."
              action={
                <Link className="button button--secondary" to={PATHS.books}>
                  К книгам
                </Link>
              }
            />
          )
        ) : null}

        {showList ? (
          <section className="drafts__list-section" aria-label="Черновики">
            <ul className="drafts__list">
              {displayItems.map((item) => (
                <li key={item.id} className="drafts__item">
                  <DraftCard
                    item={item}
                    onOpen={(selected) => {
                      setSheet({ id: selected.id, snapshot: selected });
                      setNotice(null);
                    }}
                    onNotice={setNotice}
                  />
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>

      {selectedItem !== null ? (
        <DraftSheet
          key={selectedItem.id}
          item={selectedItem}
          onClose={() => {
            setSheet(null);
          }}
          onNotice={setNotice}
        />
      ) : null}

      <Toast message={notice ?? undefined} onClose={() => setNotice(null)} />
    </Screen>
  );
}

interface DraftCardProps {
  item: DictationTextListItem;
  onOpen: (item: DictationTextListItem) => void;
  onNotice: (message: string | null) => void;
}

/**
 * Карточка одной записи: статус, название, цель, время, превью и кнопки
 * «Записать»/«Открыть». Подтверждение без цели открывает шторку с выбором
 * главы; ошибка остаётся на карточке и не теряет данные и превью.
 */
function DraftCard({ item, onOpen, onNotice }: DraftCardProps): ReactNode {
  const api = useDictationTextsApi();
  const queryClient = useQueryClient();
  const titleId = useId();
  const [pendingAction, setPendingAction] = useState<DraftCardAction | null>(
    null,
  );
  const [actionError, setActionError] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);

  const pendingRef = useRef(false);
  const actionKeyRef = useRef<{ action: string; key: string } | null>(null);

  const actionKeyFor = (action: string): string => {
    if (actionKeyRef.current?.action === action) {
      return actionKeyRef.current.key;
    }
    const key = newIdempotencyKey();
    actionKeyRef.current = { action, key };
    return key;
  };

  const runConfirm = async (): Promise<void> => {
    if (item.target === null) {
      onOpen(item);
      return;
    }
    if (pendingRef.current) {
      return;
    }
    pendingRef.current = true;
    setPendingAction("confirm");
    setActionError(null);
    onNotice(null);

    const target = item.target;
    const variant =
      item.formatStatus === "ready" && item.hasFormatted ? "formatted" : "raw";
    const key = actionKeyFor(
      `confirm:${item.id}:${variant}:${target.chapterId}`,
    );
    try {
      const response = await api.confirm(item.id, { variant }, key);
      actionKeyRef.current = null;
      if (response.kind === "appended") {
        removeDraftFromCaches(queryClient, item.id);
        putConfirmedDraftChapter(
          queryClient,
          response.chapter,
          target.bookId,
          response.addedWords,
        );
        invalidateDraftLists(queryClient);
        onNotice(`Текст записан в главу «${response.chapter.title}».`);
      } else {
        applyDraftUpdate(queryClient, response.text);
        invalidateDraftLists(queryClient);
        onNotice(response.message);
      }
    } catch (failure) {
      if (isNotFound(failure)) {
        setMissing(true);
        invalidateDraftLists(queryClient);
      } else {
        setActionError(
          describeDraftActionError(failure, CONFIRM_FAILED_MESSAGE),
        );
      }
    } finally {
      pendingRef.current = false;
      setPendingAction(null);
    }
  };

  if (missing) {
    return (
      <article className="drafts__card">
        <ErrorState title="Не найдено." message={NOT_FOUND_MESSAGE} />
      </article>
    );
  }

  const pending = pendingAction !== null;

  return (
    <article className="drafts__card" aria-labelledby={titleId}>
      <div className="drafts__head">
        <DraftStatusBadges
          state={item.state}
          formatStatus={item.formatStatus}
        />
        <time className="drafts__time" dateTime={item.updatedAt}>
          {formatDraftMoment(item.updatedAt)}
        </time>
      </div>
      <h2 className="drafts__title" id={titleId}>
        {draftTitleLabel(item.title)}
      </h2>
      <p className="drafts__target">{draftTargetLabel(item.target)}</p>
      <p className="drafts__preview">{item.preview}</p>
      <div className="drafts__actions">
        <Button
          loading={pendingAction === "confirm"}
          disabled={pending && pendingAction !== "confirm"}
          onClick={() => {
            void runConfirm();
          }}
        >
          Записать
        </Button>
        <Button
          variant="secondary"
          disabled={pending}
          onClick={() => {
            onOpen(item);
          }}
        >
          Открыть
        </Button>
      </div>
      {actionError !== null ? (
        <p className="field__error" role="alert">
          {actionError}
        </p>
      ) : null}
    </article>
  );
}
