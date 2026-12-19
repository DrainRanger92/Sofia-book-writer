import { useEffect, useId, useRef, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Link, useLocation } from "react-router-dom";
import { PATHS } from "../paths";
import { Icon, type IconName } from "./Icon";

export type TmaSection = "chapter" | "drafts" | "toc" | "export";

export interface BindingDrawerProps {
  open: boolean;
  onClose: () => void;
  /** Активная глава из сессии: на неё ведёт раздел «Глава». */
  activeChapterId?: string | null | undefined;
  /** Счётчик черновиков из `GET /api/dictation/texts`; `null` — ещё не загружен. */
  draftsCount?: number | null | undefined;
  /** Кнопка меню, на которую возвращается фокус после закрытия. */
  returnFocusRef?: RefObject<HTMLElement | null> | undefined;
}

const DRAWER_ID = "binding-drawer";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function focusableWithin(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  ).filter((element) => element.closest("[hidden]") === null);
}

/** Раздел меню, соответствующий текущему маршруту. */
export function activeSectionForPath(pathname: string): TmaSection {
  if (pathname === PATHS.drafts || pathname.startsWith(`${PATHS.drafts}/`)) {
    return "drafts";
  }
  if (pathname === PATHS.export || pathname.startsWith(`${PATHS.export}/`)) {
    return "export";
  }
  if (
    pathname.startsWith("/chapters") ||
    pathname.startsWith("/edits") ||
    pathname.startsWith("/dictate")
  ) {
    return "chapter";
  }
  return "toc";
}

interface DrawerLink {
  section: TmaSection;
  label: string;
  href: string;
  icon: IconName;
}

/**
 * Выдвижное меню-переплёт (T-009): `role="dialog"`, `aria-modal="true"`,
 * `aria-label="Навигация по блокноту"`.
 *
 * Содержит разделы «Глава» (активная глава или `/toc`), «Черновики» со
 * счётчиком, «Оглавление» и «Экспорт». Закрывается выбором раздела, кликом по
 * фону, кнопкой закрытия и Escape; удерживает фокус внутри, возвращает его на
 * кнопку меню и в закрытом состоянии не попадает в дерево доступности.
 */
export function BindingDrawer({
  open,
  onClose,
  activeChapterId,
  draftsCount,
  returnFocusRef,
}: BindingDrawerProps): ReactNode {
  const location = useLocation();
  const countId = useId();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const previousFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const panel = panelRef.current;
    if (panel) {
      const initial = focusableWithin(panel)[0] ?? panel;
      initial.focus();
    }
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const handleKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") {
        return;
      }
      const currentPanel = panelRef.current;
      if (!currentPanel) {
        return;
      }
      const focusable = focusableWithin(currentPanel);
      if (focusable.length === 0) {
        event.preventDefault();
        currentPanel.focus();
        return;
      }
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !currentPanel.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !currentPanel.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.body.style.overflow = previousOverflow;
      const target = returnFocusRef?.current ?? previousFocus;
      if (target?.isConnected) {
        target.focus();
      }
    };
  }, [open, returnFocusRef]);

  if (!open) {
    return null;
  }

  const activeSection = activeSectionForPath(location.pathname);
  const chapterHref =
    typeof activeChapterId === "string" && activeChapterId.trim() !== ""
      ? PATHS.chapter(activeChapterId)
      : PATHS.toc;
  const links: DrawerLink[] = [
    { section: "chapter", label: "Глава", href: chapterHref, icon: "book" },
    { section: "drafts", label: "Черновики", href: PATHS.drafts, icon: "drafts" },
    { section: "toc", label: "Оглавление", href: PATHS.toc, icon: "toc" },
    { section: "export", label: "Экспорт", href: PATHS.export, icon: "export" },
  ];
  const hasCount = typeof draftsCount === "number" && Number.isFinite(draftsCount);

  return createPortal(
    <div className="binding-drawer">
      <div
        className="binding-drawer__backdrop"
        aria-hidden="true"
        onClick={() => {
          onCloseRef.current();
        }}
      />
      <div
        ref={panelRef}
        id={DRAWER_ID}
        className="binding-drawer__panel"
        role="dialog"
        aria-modal="true"
        aria-label="Навигация по блокноту"
        tabIndex={-1}
      >
        <div className="binding-drawer__header">
          <span className="binding-drawer__title">Блокнот</span>
          <button
            type="button"
            className="binding-drawer__close"
            aria-label="Закрыть меню"
            onClick={() => {
              onCloseRef.current();
            }}
          >
            <Icon name="close" />
          </button>
        </div>
        <nav className="binding-drawer__nav" aria-label="Разделы блокнота">
          <ul className="binding-drawer__list">
            {links.map((link) => {
              const active = link.section === activeSection;
              const isDrafts = link.section === "drafts";
              return (
                <li key={link.section} className="binding-drawer__item">
                  <Link
                    className={
                      active
                        ? "binding-drawer__link binding-drawer__link--active"
                        : "binding-drawer__link"
                    }
                    to={link.href}
                    aria-current={active ? "page" : undefined}
                    aria-label={link.label}
                    aria-describedby={
                      isDrafts && hasCount ? countId : undefined
                    }
                    onClick={() => {
                      onCloseRef.current();
                    }}
                  >
                    <Icon name={link.icon} className="binding-drawer__icon" />
                    <span className="binding-drawer__label">{link.label}</span>
                    {isDrafts && hasCount ? (
                      <span
                        id={countId}
                        className="binding-drawer__count"
                        data-count={draftsCount}
                      >
                        {draftsCount}
                      </span>
                    ) : null}
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>
      </div>
    </div>,
    document.body,
  );
}
