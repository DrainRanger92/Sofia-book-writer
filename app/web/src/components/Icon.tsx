import type { ReactNode } from "react";

/** Встроенные декоративные иконки дизайн-системы (без внешних шрифтов и URL). */
export type IconName =
  | "menu"
  | "lamp"
  | "mic"
  | "edit"
  | "export"
  | "close"
  | "back"
  | "search"
  | "delete"
  | "check"
  | "book"
  | "drafts"
  | "toc";

export interface IconProps {
  name: IconName;
  className?: string | undefined;
}

/**
 * Инлайновая SVG-иконка. Декоративная: скрыта от скринридеров
 * (`aria-hidden="true"`), не попадает в порядок табуляции (`focusable="false"`)
 * и наследует цвет и размер шрифта через `currentColor`/`1em`.
 */
export function Icon({ name, className }: IconProps): ReactNode {
  const classes = ["icon", className ?? ""].filter((value) => value !== "").join(" ");
  return (
    <svg
      className={classes}
      data-icon={name}
      viewBox="0 0 24 24"
      width="1em"
      height="1em"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {renderPaths(name)}
    </svg>
  );
}

function renderPaths(name: IconName): ReactNode {
  switch (name) {
    case "menu":
      return (
        <>
          <path d="M4 7h16" />
          <path d="M4 12h16" />
          <path d="M4 17h16" />
        </>
      );
    case "lamp":
      return (
        <>
          <path d="M12 3a6 6 0 0 0-4 10.5c.6.5 1 1.2 1 2V16h6v-.5c0-.8.4-1.5 1-2A6 6 0 0 0 12 3z" />
          <path d="M9 19h6" />
          <path d="M10 22h4" />
        </>
      );
    case "mic":
      return (
        <>
          <path d="M12 4a3 3 0 0 0-3 3v5a3 3 0 0 0 6 0V7a3 3 0 0 0-3-3z" />
          <path d="M5 11a7 7 0 0 0 14 0" />
          <path d="M12 18v3" />
          <path d="M9 21h6" />
        </>
      );
    case "edit":
      return (
        <>
          <path d="M4 20h4L19 9l-4-4L4 16v4z" />
          <path d="M13 7l4 4" />
        </>
      );
    case "export":
      return (
        <>
          <path d="M12 16V4" />
          <path d="M8 8l4-4 4 4" />
          <path d="M5 20h14" />
        </>
      );
    case "close":
      return (
        <>
          <path d="M6 6l12 12" />
          <path d="M18 6L6 18" />
        </>
      );
    case "back":
      return (
        <>
          <path d="M19 12H5" />
          <path d="M11 6l-6 6 6 6" />
        </>
      );
    case "search":
      return (
        <>
          <circle cx="11" cy="11" r="7" />
          <path d="M20 20l-4-4" />
        </>
      );
    case "delete":
      return (
        <>
          <path d="M4 7h16" />
          <path d="M9 7V4h6v3" />
          <path d="M6 7l1 13h10l1-13" />
          <path d="M10 11v6" />
          <path d="M14 11v6" />
        </>
      );
    case "check":
      return <path d="M5 12l5 5L20 7" />;
    case "book":
      return (
        <>
          <path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2V5z" />
          <path d="M6 19h13" />
          <path d="M8 7h7" />
        </>
      );
    case "drafts":
      return (
        <>
          <path d="M7 3h7l5 5v13H7z" />
          <path d="M14 3v5h5" />
          <path d="M9 13h7" />
          <path d="M9 17h5" />
        </>
      );
    case "toc":
      return (
        <>
          <path d="M4 6h2" />
          <path d="M9 6h11" />
          <path d="M4 12h2" />
          <path d="M9 12h11" />
          <path d="M4 18h2" />
          <path d="M9 18h11" />
        </>
      );
  }
}
