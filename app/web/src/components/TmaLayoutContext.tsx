import { createContext, useContext } from "react";

/**
 * Связь экранных `Header` с общей оболочкой `AppLayout` (T-009).
 *
 * В оболочке Telegram BackButton один на приложение: `AppLayout` сначала
 * закрывает открытое меню, а иначе вызывает обработчик возврата текущего
 * экрана. Вне оболочки (компонентные тесты `Header`) контекст равен `null`, и
 * `Header` работает напрямую с `TelegramContext`, как раньше.
 */
export interface TmaLayoutControls {
  /** Открыто ли меню-переплёт: по BackButton оно закрывается первым. */
  isMenuOpen(): boolean;
  /** Открыть меню (кнопка-«корешок»). */
  openMenu(): void;
  /**
   * Регистрирует возврат текущего экрана. Возвращает функцию отписки; после
   * размонтирования экрана обработчик не вызывается.
   */
  registerScreenBack(handler: (() => void) | null): () => void;
  /** Показывает/скрывает Telegram BackButton для текущего экрана. */
  setScreenBackVisible(visible: boolean): void;
}

export const TmaLayoutContext = createContext<TmaLayoutControls | null>(null);

export function useTmaLayout(): TmaLayoutControls | null {
  return useContext(TmaLayoutContext);
}
