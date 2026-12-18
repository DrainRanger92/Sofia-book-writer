import type { ReactNode } from "react";
import { Button } from "./Button";

export interface EmptyStateProps {
  title: string;
  description?: string;
  action?: ReactNode;
}

/** Пустое состояние: это валидный результат, а не ошибка. */
export function EmptyState({ title, description, action }: EmptyStateProps): ReactNode {
  return (
    <div className="state state--empty">
      <p className="state__title">{title}</p>
      {description ? <p className="state__text">{description}</p> : null}
      {action}
    </div>
  );
}

export interface ErrorStateProps {
  title?: string;
  message?: string;
  onRetry?: () => void;
  retryLabel?: string;
}

/** Ошибка с повтором; текст без технических кодов и данных. */
export function ErrorState({
  title = "Не удалось загрузить",
  message,
  onRetry,
  retryLabel = "Повторить",
}: ErrorStateProps): ReactNode {
  return (
    <div className="state state--error" role="alert">
      <p className="state__title">{title}</p>
      {message ? <p className="state__text">{message}</p> : null}
      {onRetry ? (
        <Button variant="secondary" onClick={onRetry}>
          {retryLabel}
        </Button>
      ) : null}
    </div>
  );
}

export interface LoadingProps {
  label?: string;
}

/** Состояние загрузки с озвучиванием для скринридера. */
export function Loading({ label = "Загрузка…" }: LoadingProps): ReactNode {
  return (
    <div className="loading" role="status" aria-live="polite">
      <span className="loading__skeleton" aria-hidden="true">
        <span className="loading__skeleton-line" />
        <span className="loading__skeleton-line" />
        <span className="loading__skeleton-line" />
      </span>
      <span className="loading__label">{label}</span>
    </div>
  );
}
