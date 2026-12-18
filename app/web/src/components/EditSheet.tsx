/**
 * Нижняя шторка «Правка главы» (спека 009, §7.2, T-011).
 *
 * Презентационная оболочка поверх `BottomSheet`: заголовок, закрытие и
 * удержание фокуса с пропуском потомков скрытых панелей вкладок. Содержимое
 * шагов (инструкция и предпросмотр) и работа с API живут на экране «Глава»,
 * поэтому компонент не импортирует API и не содержит бизнес-логики правок.
 */
import { useEffect, type ReactNode } from "react";
import { BottomSheet } from "./BottomSheet";

export interface EditSheetProps {
  /** Заголовок шторки: «Правка главы» или «Предпросмотр правки». */
  title?: string | undefined;
  /** Закрытие шторки: фон, Escape или кнопка «Закрыть». */
  onClose: () => void;
  /** Содержимое шага шторки. */
  children: ReactNode;
}

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

/**
 * Удерживает Tab внутри открытой шторки, пропуская потомков скрытых вкладок:
 * `BottomSheet` проверяет только собственный `hidden` элемента, а у кнопок
 * неактивной панели `hidden` стоит на родителе.
 */
function useSheetFocusTrap(): void {
  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== "Tab") {
        return;
      }
      const panel = document.querySelector<HTMLElement>(
        ".edit-sheet .sheet__panel",
      );
      if (!panel) {
        return;
      }
      const focusable = Array.from(
        panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
      ).filter((element) => element.closest("[hidden]") === null);
      event.stopPropagation();
      if (focusable.length === 0) {
        event.preventDefault();
        panel.focus();
        return;
      }
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const active = document.activeElement;
      if (event.shiftKey) {
        if (
          active === first ||
          active === panel ||
          !(active instanceof Node) ||
          !panel.contains(active)
        ) {
          event.preventDefault();
          last.focus();
        }
      } else if (
        active === last ||
        !(active instanceof Node) ||
        !panel.contains(active)
      ) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, []);
}

/** Шторка «Правка главы»: `BottomSheet` с единым заголовком и фокус-ловушкой. */
export function EditSheet({
  title = "Правка главы",
  onClose,
  children,
}: EditSheetProps): ReactNode {
  useSheetFocusTrap();
  return (
    <BottomSheet open title={title} onClose={onClose} className="edit-sheet">
      {children}
    </BottomSheet>
  );
}
