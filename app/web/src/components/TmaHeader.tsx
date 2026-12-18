import type { ReactNode, RefObject } from "react";
import { Icon } from "./Icon";
import { LampToggle } from "./LampToggle";

export interface TmaHeaderProps {
  /** Название активной книги из сессии; пусто/ошибка → фолбэк «София». */
  bookTitle?: string | null | undefined;
  menuOpen: boolean;
  onOpenMenu: () => void;
  menuButtonRef?: RefObject<HTMLButtonElement | null> | undefined;
}

export const TMA_FALLBACK_TITLE = "София";

/**
 * Глобальная шапка TMA (T-009): кнопка меню блокнота, название активной книги
 * и переключатель «Лампа». Презентационная: данные и открытие меню приходят
 * пропсами из `AppLayout`.
 */
export function TmaHeader({
  bookTitle,
  menuOpen,
  onOpenMenu,
  menuButtonRef,
}: TmaHeaderProps): ReactNode {
  const title =
    typeof bookTitle === "string" && bookTitle.trim() !== ""
      ? bookTitle.trim()
      : TMA_FALLBACK_TITLE;
  return (
    <header className="tma-header">
      <button
        ref={menuButtonRef}
        type="button"
        className="tma-header__menu"
        aria-label="Открыть меню блокнота"
        aria-haspopup="dialog"
        aria-expanded={menuOpen}
        aria-controls="binding-drawer"
        onClick={onOpenMenu}
      >
        <Icon name="menu" />
      </button>
      <p className="tma-header__book" title={title}>
        {title}
      </p>
      <LampToggle />
    </header>
  );
}
