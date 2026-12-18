import {
  createContext,
  useContext,
  useId,
  useRef,
  type KeyboardEvent,
  type ReactNode,
} from "react";

export interface TabItem {
  id: string;
  label: string;
  disabled?: boolean | undefined;
}

export interface TabsProps {
  items: ReadonlyArray<TabItem>;
  value: string;
  onChange: (id: string) => void;
  ariaLabel?: string | undefined;
  ariaLabelledBy?: string | undefined;
  /** `segmented` — компактный переключатель-сегмент (SegmentedTabs). */
  variant?: "default" | "segmented" | undefined;
  className?: string | undefined;
  /** Панели вкладок (`TabsPanel`); неактивные остаются в DOM с `hidden`. */
  children?: ReactNode;
}

interface TabsContextValue {
  baseId: string;
  value: string;
}

const TabsContext = createContext<TabsContextValue | null>(null);

/**
 * Доступные вкладки: `role="tablist"/"tab"/"tabpanel"`, связи
 * `aria-selected`/`aria-controls`/`aria-labelledby`, клавиши стрелок/Home/End.
 * Компонент управляемый и презентационный: активную вкладку хранит экран.
 */
export function Tabs({
  items,
  value,
  onChange,
  ariaLabel,
  ariaLabelledBy,
  variant = "default",
  className,
  children,
}: TabsProps): ReactNode {
  const baseId = useId();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const classes = [
    "tabs",
    variant === "segmented" ? "tabs--segmented" : "",
    className ?? "",
  ]
    .filter((item) => item !== "")
    .join(" ");

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (items.length === 0) {
      return;
    }
    const currentIndex = items.findIndex((item) => item.id === value);
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") {
      nextIndex = (Math.max(currentIndex, -1) + 1) % items.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex =
        (Math.max(currentIndex, 0) - 1 + items.length) % items.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = items.length - 1;
    }
    if (nextIndex === null) {
      return;
    }
    const step = event.key === "ArrowLeft" ? -1 : 1;
    let candidate = nextIndex;
    for (let attempt = 0; attempt < items.length; attempt += 1) {
      const item = items[candidate];
      if (item && !item.disabled) {
        event.preventDefault();
        if (item.id !== value) {
          onChange(item.id);
        }
        tabRefs.current[candidate]?.focus();
        return;
      }
      candidate = (candidate + step + items.length) % items.length;
    }
  };

  return (
    <TabsContext.Provider value={{ baseId, value }}>
      <div className={classes}>
        <div
          className="tabs__list"
          role="tablist"
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          onKeyDown={handleKeyDown}
        >
          {items.map((item, index) => {
            const selected = item.id === value;
            return (
              <button
                key={item.id}
                ref={(element) => {
                  tabRefs.current[index] = element;
                }}
                type="button"
                role="tab"
                id={`${baseId}-tab-${item.id}`}
                className="tabs__tab"
                aria-selected={selected}
                aria-controls={`${baseId}-panel-${item.id}`}
                tabIndex={selected ? 0 : -1}
                disabled={item.disabled}
                onClick={() => {
                  if (!item.disabled && !selected) {
                    onChange(item.id);
                  }
                }}
              >
                {item.label}
              </button>
            );
          })}
        </div>
        {children ? <div className="tabs__panels">{children}</div> : null}
      </div>
    </TabsContext.Provider>
  );
}

/** Сегментированный вариант вкладок для коротких переключателей. */
export function SegmentedTabs(props: TabsProps): ReactNode {
  return <Tabs {...props} variant="segmented" />;
}

export interface TabsPanelProps {
  tabId: string;
  children: ReactNode;
  className?: string | undefined;
}

/**
 * Панель вкладки. Неактивная панель остаётся в DOM с атрибутом `hidden`
 * (CSS `.tabs__panel[hidden] { display: none; }`), поэтому состояние формы
 * не теряется при переключении.
 */
export function TabsPanel({
  tabId,
  children,
  className,
}: TabsPanelProps): ReactNode {
  const context = useContext(TabsContext);
  const classes = ["tabs__panel", className ?? ""]
    .filter((item) => item !== "")
    .join(" ");
  if (!context) {
    return (
      <div className={classes} role="tabpanel">
        {children}
      </div>
    );
  }
  const selected = context.value === tabId;
  return (
    <div
      id={`${context.baseId}-panel-${tabId}`}
      className={classes}
      role="tabpanel"
      aria-labelledby={`${context.baseId}-tab-${tabId}`}
      hidden={!selected}
      tabIndex={0}
    >
      {children}
    </div>
  );
}
