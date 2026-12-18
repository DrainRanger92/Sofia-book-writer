import type { ReactNode } from "react";

export type BadgeTone =
  | "neutral"
  | "active"
  | "success"
  | "warning"
  | "danger"
  | "busy";

export interface BadgeProps {
  children: ReactNode;
  tone?: BadgeTone | undefined;
  className?: string | undefined;
}

/** Пилюля-бейдж с тоном из дизайн-системы; счётчики выравниваются по цифрам. */
export function Badge({
  children,
  tone = "neutral",
  className,
}: BadgeProps): ReactNode {
  const classes = ["badge", `badge--${tone}`, className ?? ""]
    .filter((value) => value !== "")
    .join(" ");
  return <span className={classes}>{children}</span>;
}

export interface StatusBadgeProps extends BadgeProps {
  /** Декоративная точка перед статусом; по умолчанию включена. */
  dot?: boolean | undefined;
}

/** Статусный бейдж: тон, подпись и декоративная точка (`aria-hidden`). */
export function StatusBadge({
  children,
  tone = "neutral",
  className,
  dot = true,
}: StatusBadgeProps): ReactNode {
  const classes = ["badge", "status-badge", `badge--${tone}`, className ?? ""]
    .filter((value) => value !== "")
    .join(" ");
  return (
    <span className={classes}>
      {dot ? <span className="status-badge__dot" aria-hidden="true" /> : null}
      {children}
    </span>
  );
}
