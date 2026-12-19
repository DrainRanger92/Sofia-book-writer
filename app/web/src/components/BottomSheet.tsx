import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./Icon";

export interface BottomSheetProps {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  titleId?: string | undefined;
  closeLabel?: string | undefined;
  className?: string | undefined;
  /** Поле/кнопка, на которое перевести фокус при открытии (например, поле формы). */
  initialFocusRef?: { readonly current: HTMLElement | null } | undefined;
}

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

/**
 * Нижняя шторка-диалог: `role="dialog"`, `aria-modal="true"`,
 * `aria-labelledby`, закрытие фоном/кнопкой «Закрыть»/Escape, блокировка
 * прокрутки фона, начальный фокус и возврат фокуса, прокрутка содержимого,
 * safe-area и появление около 220 ms (`--motion-surface`). Компонент
 * презентационный: открытое состояние и действие закрытия задаёт экран.
 */
export function BottomSheet({
  open,
  title,
  onClose,
  children,
  titleId,
  closeLabel = "Закрыть",
  className,
  initialFocusRef,
}: BottomSheetProps): ReactNode {
  const generatedId = useId();
  const headingId = titleId ?? `${generatedId}-title`;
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
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const panel = panelRef.current;
    if (panel) {
      const preferred = initialFocusRef?.current;
      const initial =
        preferred && panel.contains(preferred)
          ? preferred
          : (focusableWithin(panel)[0] ?? panel);
      initial.focus();
    }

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
      const insidePanel =
        active instanceof Node && currentPanel.contains(active);
      if (event.shiftKey) {
        if (
          active === first ||
          active === currentPanel ||
          !insidePanel
        ) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !insidePanel) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.body.style.overflow = previousOverflow;
      if (previousFocus && previousFocus.isConnected) {
        previousFocus.focus();
      }
    };
  }, [open]);

  if (!open) {
    return null;
  }

  const classes = ["sheet", className ?? ""]
    .filter((item) => item !== "")
    .join(" ");

  return createPortal(
    <div className={classes}>
      <div
        className="sheet__backdrop"
        aria-hidden="true"
        onClick={() => {
          onCloseRef.current();
        }}
      />
      <div
        ref={panelRef}
        className="sheet__panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        tabIndex={-1}
      >
        <div className="sheet__header">
          <h2 className="sheet__title" id={headingId}>
            {title}
          </h2>
          <button
            type="button"
            className="sheet__close"
            onClick={() => {
              onCloseRef.current();
            }}
            aria-label={closeLabel}
          >
            <Icon name="close" />
          </button>
        </div>
        <div className="sheet__content">{children}</div>
      </div>
    </div>,
    document.body,
  );
}
