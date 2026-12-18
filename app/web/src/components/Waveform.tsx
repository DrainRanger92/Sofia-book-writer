import type { ReactNode } from "react";

export interface WaveformProps {
  /** Количество декоративных полос (1…16), по умолчанию 7. */
  bars?: number | undefined;
  /** Статичная волна без пульсации (например, запись остановлена). */
  active?: boolean | undefined;
  className?: string | undefined;
}

/**
 * Декоративная волна записи: только CSS-анимация `wavePulse` из токена
 * `--motion-wave`, скрыта от скринридеров и статична при reduced motion.
 */
export function Waveform({
  bars = 7,
  active = true,
  className,
}: WaveformProps): ReactNode {
  const count = Math.max(1, Math.min(16, Math.floor(bars)));
  const classes = [
    "waveform",
    active ? "" : "waveform--static",
    className ?? "",
  ]
    .filter((value) => value !== "")
    .join(" ");
  return (
    <div className={classes} aria-hidden="true">
      {Array.from({ length: count }, (_, index) => (
        <span key={index} className="waveform__bar" />
      ))}
    </div>
  );
}
