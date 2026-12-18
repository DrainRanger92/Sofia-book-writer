import type { ReactNode } from "react";
import { Icon } from "./Icon";

export type ToastTone = "info" | "error";

export interface ToastProps {
  message?: string | undefined;
  tone?: ToastTone;
  onClose?: () => void;
}

/** Короткое уведомление; ошибки озвучиваются как alert. */
export function Toast({ message, tone = "info", onClose }: ToastProps): ReactNode {
  if (!message) {
    return null;
  }
  return (
    <div
      className={tone === "error" ? "toast toast--error" : "toast toast--info"}
      role={tone === "error" ? "alert" : "status"}
    >
      <span className="toast__message">{message}</span>
      {onClose ? (
        <button
          type="button"
          className="button button--ghost toast__close"
          onClick={onClose}
          aria-label="Закрыть уведомление"
        >
          <Icon name="close" />
        </button>
      ) : null}
    </div>
  );
}
