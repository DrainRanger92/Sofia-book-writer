import type { ReactNode } from "react";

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
      className={tone === "error" ? "toast toast--error" : "toast"}
      role={tone === "error" ? "alert" : "status"}
    >
      <span>{message}</span>
      {onClose ? (
        <button
          type="button"
          className="button button--ghost"
          onClick={onClose}
          aria-label="Закрыть уведомление"
        >
          <span aria-hidden="true">×</span>
        </button>
      ) : null}
    </div>
  );
}
