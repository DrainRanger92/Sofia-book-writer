import { useId, type ChangeEvent, type ReactNode, type Ref } from "react";

export interface FieldProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  hint?: string;
  error?: string | undefined;
  multiline?: boolean;
  rows?: number;
  maxLength?: number;
  disabled?: boolean;
  required?: boolean;
  name?: string;
  inputMode?: "text" | "numeric" | "tel" | "url";
  autoComplete?: string | undefined;
  /** Ссылка на поле ввода: экран может вернуть фокус, не теряя ввод. */
  inputRef?: Ref<HTMLInputElement | HTMLTextAreaElement>;
}

/**
 * Поле ввода с подписью, подсказкой и русской ошибкой. Зона ввода не меньше
 * 44 px; введённое значение остаётся в состоянии экрана, поэтому ошибка его
 * не теряет.
 */
export function Field({
  label,
  value,
  onChange,
  placeholder,
  hint,
  error,
  multiline = false,
  rows = 4,
  maxLength,
  disabled = false,
  required = false,
  name,
  inputMode,
  autoComplete,
  inputRef,
}: FieldProps): ReactNode {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [errorId, hintId].filter(Boolean).join(" ") || undefined;
  const shared = {
    id,
    name,
    value,
    placeholder,
    maxLength,
    disabled,
    required,
    autoComplete,
    "aria-invalid": error ? true : undefined,
    "aria-describedby": describedBy,
    className: "field__control",
    onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      onChange(event.target.value);
    },
  };

  return (
    <div className={error ? "field field--invalid" : "field"}>
      <label className="field__label" htmlFor={id}>
        {label}
      </label>
      {multiline ? (
        <textarea
          {...shared}
          ref={inputRef as Ref<HTMLTextAreaElement>}
          rows={rows}
        />
      ) : (
        <input
          {...shared}
          ref={inputRef as Ref<HTMLInputElement>}
          type="text"
          inputMode={inputMode}
        />
      )}
      {error ? (
        <p className="field__error" id={errorId} role="alert">
          {error}
        </p>
      ) : null}
      {hint ? (
        <p className="field__hint" id={hintId}>
          {hint}
        </p>
      ) : null}
    </div>
  );
}
