import type { ReactNode } from "react";
import { Button } from "./Button";

export interface InlineConfirmProps {
  /** Вопрос подтверждения; он же доступное имя группы, по умолчанию «Удалить?». */
  question?: string | undefined;
  confirmLabel?: string | undefined;
  cancelLabel?: string | undefined;
  onConfirm: () => void;
  onCancel: () => void;
  /** Идёт запрос: обе кнопки заблокированы, подтверждение показывает ожидание. */
  pending?: boolean | undefined;
  className?: string | undefined;
  ariaLabel?: string | undefined;
  /** Доп. класс вопроса: сохраняет прежние селекторы `book__confirm-text`/`chapter__confirm-text`. */
  questionClassName?: string | undefined;
}

/**
 * Инлайн-подтверждение действия («Удалить?»/«Да»/«Отмена») без модальных
 * окон. Бизнес-логики нет: запрос и блокировку передаёт экран через `pending`.
 */
export function InlineConfirm({
  question = "Удалить?",
  confirmLabel = "Да",
  cancelLabel = "Отмена",
  onConfirm,
  onCancel,
  pending = false,
  className,
  ariaLabel,
  questionClassName,
}: InlineConfirmProps): ReactNode {
  const classes = ["inline-confirm", className ?? ""]
    .filter((value) => value !== "")
    .join(" ");
  const questionClasses = ["inline-confirm__question", questionClassName ?? ""]
    .filter((value) => value !== "")
    .join(" ");
  return (
    <div className={classes} role="group" aria-label={ariaLabel ?? question}>
      <p className={questionClasses}>{question}</p>
      <div className="inline-confirm__actions">
        <Button variant="danger" onClick={onConfirm} loading={pending}>
          {confirmLabel}
        </Button>
        <Button variant="secondary" onClick={onCancel} disabled={pending}>
          {cancelLabel}
        </Button>
      </div>
    </div>
  );
}
