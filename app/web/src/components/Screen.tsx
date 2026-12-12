import type { ReactNode } from "react";

/**
 * Экран мини-приложения: mobile-first 320–430 px, отступы с учётом safe-area.
 * `labelledBy` связывает <main> с заголовком экрана для скринридеров.
 */
export interface ScreenProps {
  children: ReactNode;
  labelledBy?: string;
}

export function Screen({ children, labelledBy }: ScreenProps): ReactNode {
  return (
    <main className="screen" aria-labelledby={labelledBy}>
      {children}
    </main>
  );
}
