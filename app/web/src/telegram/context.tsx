import {
  createContext,
  useContext,
  useMemo,
  type ReactNode,
} from "react";
import { getTelegramContext, type TelegramContext } from "./adapter";

/**
 * React-контекст адаптера Telegram. Экраны и компоненты берут `initData`,
 * safe-area и back-кнопку только отсюда и не знают, Telegram это, нативная
 * оболочка или браузер (specs/003-tma/plan.md §3, §5.4).
 *
 * Режим оформления (Evening Lamp по умолчанию / Daylight) не зависит от
 * Telegram `colorScheme` и `themeParams`: провайдер не пишет `data-theme`,
 * `data-lamp` и `meta[name="theme-color"]`, а палитру задают токены и
 * атрибут `data-lamp` на <html> (specs/009-tma-prototype-redesign/plan.md §3.1).
 */
const TelegramContextValue = createContext<TelegramContext | null>(null);

export function useTelegram(): TelegramContext {
  return useContext(TelegramContextValue) ?? getTelegramContext();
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
  return (
    <TelegramContextValue.Provider value={value}>
      {children}
    </TelegramContextValue.Provider>
  );
}
