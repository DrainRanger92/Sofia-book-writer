import type { ReactNode } from "react";
import { useLampMode } from "../theme/context";
import { Icon } from "./Icon";

export interface LampToggleProps {
  className?: string | undefined;
}

/**
 * Переключатель «Лампа» (T-009): ручной режим Evening Lamp / Daylight.
 *
 * Кнопка показывает видимую подпись «Лампа», сообщает состояние через
 * `aria-pressed` (истина в `evening`), меняет режим только через
 * `useLampMode` (локальный `data-lamp` + `sessionStorage`) и не делает
 * сетевых запросов.
 */
export function LampToggle({ className }: LampToggleProps): ReactNode {
  const { mode, toggle } = useLampMode();
  const isEvening = mode === "evening";
  const classes = ["lamp-toggle", className ?? ""]
    .filter((value) => value !== "")
    .join(" ");
  return (
    <button
      type="button"
      className={classes}
      aria-label="Переключить свет лампы"
      aria-pressed={isEvening}
      onClick={toggle}
    >
      <Icon name="lamp" className="lamp-toggle__icon" />
      <span className="lamp-toggle__label">Лампа</span>
    </button>
  );
}
