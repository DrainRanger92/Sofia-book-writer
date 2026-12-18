import type { ReactNode } from "react";

/**
 * Экран мини-приложения: mobile-first 320–430 px, отступы с учётом safe-area.
 * `labelledBy` связывает <main> с заголовком экрана для скринридеров.
 */
export interface ScreenProps {
  children: ReactNode;
  labelledBy?: string;
  className?: string | undefined;
}

export function Screen({ children, labelledBy, className }: ScreenProps): ReactNode {
  const classes = ["screen", className ?? ""]
    .filter((value) => value !== "")
    .join(" ");
  return (
    <main className={classes} aria-labelledby={labelledBy}>
      {children}
    </main>
  );
}
