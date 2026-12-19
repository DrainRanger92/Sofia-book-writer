import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { LampProvider } from "../theme/context";
import { TmaHeader } from "./TmaHeader";

const COMPONENTS_CSS = readFileSync(
  join(import.meta.dirname, "../styles/components.css"),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//gu, "");

const rule = (selector: string): string => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(
    COMPONENTS_CSS,
  );
  if (!match?.[1]) {
    throw new Error(`В components.css нет правила ${selector}`);
  }
  return match[1];
};

describe("TmaHeader: шапка TMA", () => {
  it("показывает название активной книги, кнопку меню с aria-expanded и лампу", () => {
    const onOpenMenu = vi.fn();
    const { rerender } = render(
      <LampProvider>
        <TmaHeader
          bookTitle="Роман о Софии"
          menuOpen={false}
          onOpenMenu={onOpenMenu}
        />
      </LampProvider>,
    );

    const menu = screen.getByRole("button", {
      name: "Открыть меню блокнота",
    });
    expect(menu).toHaveAttribute("aria-expanded", "false");
    expect(menu).toHaveAttribute("aria-controls", "binding-drawer");
    expect(screen.getByText("Роман о Софии")).toHaveClass("tma-header__book");
    expect(
      screen.getByRole("button", { name: "Переключить свет лампы" }),
    ).toHaveTextContent("Лампа");

    fireEvent.click(menu);
    expect(onOpenMenu).toHaveBeenCalledTimes(1);

    rerender(
      <LampProvider>
        <TmaHeader
          bookTitle="Роман о Софии"
          menuOpen
          onOpenMenu={onOpenMenu}
        />
      </LampProvider>,
    );
    expect(
      screen.getByRole("button", { name: "Открыть меню блокнота" }),
    ).toHaveAttribute("aria-expanded", "true");
  });

  it("при отсутствии книги показывает фолбэк «София»", () => {
    const { rerender } = render(
      <TmaHeader bookTitle={null} menuOpen={false} onOpenMenu={() => undefined} />,
    );
    expect(screen.getByText("София")).toHaveClass("tma-header__book");

    rerender(
      <TmaHeader bookTitle="   " menuOpen={false} onOpenMenu={() => undefined} />,
    );
    expect(screen.getByText("София")).toBeInTheDocument();

    rerender(
      <TmaHeader bookTitle={undefined} menuOpen={false} onOpenMenu={() => undefined} />,
    );
    expect(screen.getByText("София")).toBeInTheDocument();
  });

  it("держит кнопку меню и кнопку лампы в зонах ≥44×44 px", () => {
    const menu = rule(".tma-header__menu");
    expect(menu).toMatch(/min-width:\s*var\(--tap-min\)/u);
    expect(menu).toMatch(/min-height:\s*var\(--tap-min\)/u);
    expect(rule(".tma-header__menu:focus-visible")).toMatch(
      /outline:\s*var\(--focus-ring\)/u,
    );
    expect(rule(".tma-header")).toContain("var(--safe-top)");
    expect(rule(".tma-header__book")).toMatch(/min-width:\s*0/u);
    expect(rule(".tma-header__book")).toMatch(/overflow-wrap:\s*anywhere/u);
    expect(rule(".lamp-toggle")).toMatch(/min-width:\s*var\(--tap-min\)/u);
    expect(rule(".lamp-toggle")).toMatch(/min-height:\s*var\(--tap-min\)/u);
    expect(rule(".lamp-toggle:focus-visible")).toMatch(
      /outline:\s*var\(--focus-ring\)/u,
    );
    expect(rule(".lamp-toggle__label")).toMatch(
      /overflow-wrap:\s*anywhere/u,
    );
  });

  it("переносит длинное название книги, не обрезая его", () => {
    const longTitle =
      "Очень длинное название книги, которое должно переноситься на 320 px без обрезки";
    render(
      <LampProvider>
        <TmaHeader
          bookTitle={longTitle}
          menuOpen={false}
          onOpenMenu={() => undefined}
        />
      </LampProvider>,
    );
    const title = screen.getByText(longTitle);
    expect(title).toHaveClass("tma-header__book");
    expect(title).toHaveTextContent(longTitle);
    expect(rule(".tma-header")).not.toMatch(/overflow:\s*hidden/u);
  });
});
