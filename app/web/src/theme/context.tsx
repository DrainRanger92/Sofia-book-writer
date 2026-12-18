import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  applyLampMode,
  DEFAULT_LAMP_MODE,
  isLampMode,
  resolveLampMode,
  writeStoredLampMode,
  type LampMode,
} from "./lamp";

/**
 * Режим лампы для UI (specs/009-tma-prototype-redesign/plan.md §3, T-007).
 *
 * Состояние инициализируется сохранённым значением (`resolveLampMode`),
 * запись в `sessionStorage` идёт только при явном переключении. Если
 * хранилище недоступно, режим продолжает работать в памяти до конца жизни
 * провайдера. Вне `LampProvider` контекст даёт `evening` с no-op, чтобы
 * компоненты в изоляции не падали.
 */
export interface LampModeValue {
  readonly mode: LampMode;
  setMode(mode: LampMode): void;
  toggle(): void;
}

const noop = (): void => undefined;

const LampContext = createContext<LampModeValue>({
  mode: DEFAULT_LAMP_MODE,
  setMode: noop,
  toggle: noop,
});

export interface LampProviderProps {
  children: ReactNode;
}

export function LampProvider({ children }: LampProviderProps): ReactNode {
  const [mode, setModeState] = useState<LampMode>(() => resolveLampMode());

  useEffect(() => {
    applyLampMode(mode);
  }, [mode]);

  const setMode = useCallback((next: LampMode) => {
    if (!isLampMode(next)) {
      return;
    }
    setModeState(next);
    writeStoredLampMode(next);
  }, []);

  const toggle = useCallback(() => {
    setMode(mode === DEFAULT_LAMP_MODE ? "daylight" : "evening");
  }, [mode, setMode]);

  const value = useMemo(
    () => ({ mode, setMode, toggle }),
    [mode, setMode, toggle],
  );

  return <LampContext.Provider value={value}>{children}</LampContext.Provider>;
}

export function useLampMode(): LampModeValue {
  return useContext(LampContext);
}
