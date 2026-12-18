import { useId, type ReactNode, type Ref } from "react";
import { Icon } from "./Icon";

export interface SearchFieldProps {
  /** Доступная подпись поля; при `hideLabel` скрывается визуально. */
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string | undefined;
  hint?: string | undefined;
  hideLabel?: boolean | undefined;
  /** Доступное имя кнопки очистки, по умолчанию «Очистить поиск». */
  clearLabel?: string | undefined;
  disabled?: boolean | undefined;
  name?: string | undefined;
  inputRef?: Ref<HTMLInputElement> | undefined;
  className?: string | undefined;
}

/**
 * Поле поиска с подписью и кнопкой очистки (зона ≥44×44 px). Компонент
 * презентационный: не фильтрует данные и не знает о запросах — только
 * передаёт введённое значение и очистку через `onChange`.
 */
export function SearchField({
  label,
  value,
  onChange,
  placeholder,
  hint,
  hideLabel = false,
  clearLabel = "Очистить поиск",
  disabled = false,
  name,
  inputRef,
  className,
}: SearchFieldProps): ReactNode {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  const classes = ["search-field", className ?? ""]
    .filter((item) => item !== "")
    .join(" ");
  return (
    <div className={classes}>
      <label
        className={hideLabel ? "visually-hidden" : "search-field__label"}
        htmlFor={id}
      >
        {label}
      </label>
      <div className="search-field__control">
        <Icon name="search" className="search-field__icon" />
        <input
          id={id}
          name={name}
          type="search"
          className="search-field__input"
          value={value}
          placeholder={placeholder}
          disabled={disabled}
          aria-describedby={hintId}
          ref={inputRef}
          onChange={(event) => {
            onChange(event.target.value);
          }}
        />
        {value !== "" ? (
          <button
            type="button"
            className="search-field__clear"
            aria-label={clearLabel}
            disabled={disabled}
            onClick={() => {
              onChange("");
            }}
          >
            <Icon name="close" />
          </button>
        ) : null}
      </div>
      {hint ? (
        <p className="search-field__hint" id={hintId}>
          {hint}
        </p>
      ) : null}
    </div>
  );
}
