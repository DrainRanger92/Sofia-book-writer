import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Outlet } from "react-router-dom";
import { useTelegram } from "../telegram/context";
import { BindingDrawer } from "./BindingDrawer";
import { Icon } from "./Icon";
import { TmaHeader } from "./TmaHeader";
import { TmaLayoutContext, type TmaLayoutControls } from "./TmaLayoutContext";

export interface AppLayoutProps {
  /** Название активной книги из `GET /api/session`; пусто → «София». */
  bookTitle?: string | null | undefined;
  /** Активная глава из `GET /api/session`; от неё зависит раздел «Глава». */
  activeChapterId?: string | null | undefined;
  /** Счётчик черновиков из `GET /api/dictation/texts`. */
  draftsCount?: number | null | undefined;
  /** Уведомляет оболочку-маршрут об открытии меню (для запроса счётчика). */
  onMenuOpenChange?: ((open: boolean) => void) | undefined;
}

/**
 * Оболочка всех экранов TMA (T-009): `TmaHeader` с лампой, кнопка-«корешок»
 * слева, выдвижное меню `BindingDrawer` и вложенный экран через `<Outlet/>`.
 *
 * Пока меню открыто, фоновый контент скрыт от скринридеров (`aria-hidden`),
 * а фокус удерживается внутри диалога и возвращается на кнопку меню после
 * закрытия. Telegram BackButton один: открытое меню закрывается первым, иначе
 * вызывается возврат текущего экрана; после размонтирования подписка снята.
 */
export function AppLayout({
  bookTitle,
  activeChapterId,
  draftsCount,
  onMenuOpenChange,
}: AppLayoutProps): ReactNode {
  const telegram = useTelegram();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuOpenRef = useRef(false);
  const menuButtonRef = useRef<HTMLButtonElement | null>(null);
  const screenBackRef = useRef<(() => void) | null>(null);
  const screenBackVisibleRef = useRef(false);

  const syncBackButton = useCallback(() => {
    telegram.showBackButton(
      menuOpenRef.current || screenBackVisibleRef.current,
    );
  }, [telegram]);

  const openMenu = useCallback(() => {
    menuOpenRef.current = true;
    setMenuOpen(true);
  }, []);

  const closeMenu = useCallback(() => {
    menuOpenRef.current = false;
    setMenuOpen(false);
  }, []);

  useEffect(() => {
    const unsubscribe = telegram.onBackButton(() => {
      if (menuOpenRef.current) {
        closeMenu();
        return;
      }
      screenBackRef.current?.();
    });
    return () => {
      unsubscribe();
      screenBackRef.current = null;
    };
  }, [telegram, closeMenu]);

  useEffect(() => {
    syncBackButton();
    return () => {
      telegram.showBackButton(false);
    };
  }, [telegram, syncBackButton]);

  useEffect(() => {
    menuOpenRef.current = menuOpen;
    syncBackButton();
    onMenuOpenChange?.(menuOpen);
  }, [menuOpen, syncBackButton, onMenuOpenChange]);

  const controls = useMemo<TmaLayoutControls>(
    () => ({
      isMenuOpen: () => menuOpenRef.current,
      openMenu,
      registerScreenBack: (handler) => {
        screenBackRef.current = handler;
        return () => {
          if (screenBackRef.current === handler) {
            screenBackRef.current = null;
          }
        };
      },
      setScreenBackVisible: (visible) => {
        screenBackVisibleRef.current = visible;
        syncBackButton();
      },
    }),
    [openMenu, syncBackButton],
  );

  return (
    <TmaLayoutContext.Provider value={controls}>
      <div className="app-layout">
        <div
          className="app-layout__content"
          aria-hidden={menuOpen ? "true" : undefined}
        >
          <button
            type="button"
            className="app-layout__spine"
            aria-label="Раскрыть переплёт"
            onClick={openMenu}
          >
            <Icon name="book" />
          </button>
          <TmaHeader
            bookTitle={bookTitle}
            menuOpen={menuOpen}
            onOpenMenu={openMenu}
            menuButtonRef={menuButtonRef}
          />
          <Outlet />
        </div>
        <BindingDrawer
          open={menuOpen}
          onClose={closeMenu}
          activeChapterId={activeChapterId}
          draftsCount={draftsCount}
          returnFocusRef={menuButtonRef}
        />
      </div>
    </TmaLayoutContext.Provider>
  );
}
