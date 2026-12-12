import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  type ReactNode,
} from "react";
import { getTelegramContext, type TelegramContext } from "./adapter";

/**
 * React-контекст адаптера Telegram. Экраны и компоненты берут `initData`,
 * тему и back-кнопку только отсюда и не знают, Telegram это, нативная
 * оболочка или браузер (specs/003-tma/plan.md §3, §5.4).
 */
const TelegramContextValue = createContext<TelegramContext | null>(null);

export function useTelegram(): TelegramContext {
  return useContext(TelegramContextValue) ?? getTelegramContext();
}

/** Применяет тему Telegram и safe-area-палитру к документу. */
function useTelegramTheme(context: TelegramContext): void {
  useEffect(() => {
    if (typeof document === "undefined") {
      return;
    }
    document.documentElement.dataset["theme"] = context.colorScheme;
    const themeColor = context.themeParams["bg_color"];
    if (themeColor) {
      document
        .querySelector('meta[name="theme-color"]')
        ?.setAttribute("content", themeColor);
    }
  }, [context]);
}

export interface TelegramProviderProps {
  context?: TelegramContext;
  children: ReactNode;
}

export function TelegramProvider({
  context,
  children,
}: TelegramProviderProps): ReactNode {
  const value = useMemo(() => context ?? getTelegramContext(), [context]);
  useTelegramTheme(value);
  return (
    <TelegramContextValue.Provider value={value}>
      {children}
    </TelegramContextValue.Provider>
  );
}
