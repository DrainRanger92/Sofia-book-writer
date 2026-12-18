import type { ButtonHTMLAttributes, ReactNode } from "react";

export type ButtonVariant = "primary" | "secondary" | "danger" | "ghost";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  fullWidth?: boolean;
  /** Блокирует кнопку и показывает состояние ожидания. */
  loading?: boolean;
}

/** Кнопка с зоной нажатия не меньше 44×44 px (--tap-min). */
export function Button({
  variant = "primary",
  fullWidth = false,
  loading = false,
  disabled,
  type = "button",
  className,
  children,
  ...rest
}: ButtonProps): ReactNode {
  const classes = [
    "button",
    `button--${variant}`,
    fullWidth ? "button--full" : "",
    loading ? "button--loading" : "",
    className ?? "",
  ]
    .filter((value) => value !== "")
    .join(" ");

  return (
    <button
      className={classes}
      type={type}
      disabled={disabled === true || loading}
      aria-busy={loading ? true : undefined}
      {...rest}
    >
      {loading ? (
        <span className="button__spinner" aria-hidden="true" />
      ) : null}
      {children}
    </button>
  );
}
