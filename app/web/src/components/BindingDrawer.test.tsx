import { readFileSync } from "node:fs";
import { join } from "node:path";
import { useRef, useState, type ReactNode } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { BindingDrawer, type BindingDrawerProps } from "./BindingDrawer";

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

const CHAPTER_ID = "22222222-2222-4222-8222-222222222222";

interface DrawerHarnessProps {
  initialOpen?: boolean;
  initialPath?: string;
  activeChapterId?: string | null;
  draftsCount?: number | null;
  withReturnFocus?: boolean;
}

function DrawerHarness({
  initialOpen = false,
  initialPath = "/books",
  activeChapterId = CHAPTER_ID,
  draftsCount = 2,
  withReturnFocus = true,
}: DrawerHarnessProps): ReactNode {
  const [open, setOpen] = useState(initialOpen);
  const menuRef = useRef<HTMLButtonElement | null>(null);
  return (
    <MemoryRouter initialEntries={[initialPath]}>
      <button
        ref={menuRef}
        type="button"
        onClick={() => {
          setOpen(true);
        }}
      >
        Меню
      </button>
      <span data-testid="path-probe" />
      <BindingDrawer
        open={open}
        onClose={() => {
          setOpen(false);
        }}
        activeChapterId={activeChapterId}
        draftsCount={draftsCount}
        returnFocusRef={withReturnFocus ? menuRef : undefined}
      />
    </MemoryRouter>
  );
}

const drawer = (): HTMLElement =>
  screen.getByRole("dialog", { name: "Навигация по блокноту" });

describe("BindingDrawer: меню-переплёт", () => {
  it("в закрытом состоянии не выводится в дерево доступности", () => {
    render(<DrawerHarness />);
    expect(
      screen.queryByRole("dialog", { name: "Навигация по блокноту" }),
    ).toBeNull();
    expect(screen.queryByRole("link", { name: "Глава" })).toBeNull();
    expect(document.querySelector(".binding-drawer")).toBeNull();
  });

  it("открывается диалогом с разделами, счётчиком и ссылкой на активную главу", async () => {
    const user = userEvent.setup();
    render(<DrawerHarness initialPath="/drafts" draftsCount={3} />);

    await user.click(screen.getByRole("button", { name: "Меню" }));
    const dialog = drawer();
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveAttribute("aria-label", "Навигация по блокноту");

    const chapter = within(dialog).getByRole("link", { name: "Глава" });
    expect(chapter).toHaveAttribute(
      "href",
      `/chapters/${CHAPTER_ID}`,
    );
    expect(chapter).not.toHaveAttribute("aria-current");
    expect(chapter).not.toHaveClass("binding-drawer__link--active");

    const drafts = within(dialog).getByRole("link", { name: "Черновики" });
    expect(drafts).toHaveAttribute("href", "/drafts");
    expect(drafts).toHaveAttribute("aria-current", "page");
    expect(drafts).toHaveClass("binding-drawer__link--active");
    expect(within(drafts).getByText("3")).toHaveClass("binding-drawer__count");

    const toc = within(dialog).getByRole("link", { name: "Оглавление" });
    expect(toc).toHaveAttribute("href", "/toc");
    expect(toc).not.toHaveAttribute("aria-current");
    const exportLink = within(dialog).getByRole("link", { name: "Экспорт" });
    expect(exportLink).toHaveAttribute("href", "/export");
    expect(exportLink).not.toHaveAttribute("aria-current");
  });

  it("без активной главы ведёт раздел «Глава» на /toc и подсвечивает «Оглавление»", async () => {
    const user = userEvent.setup();
    render(
      <DrawerHarness
        initialOpen
        activeChapterId={null}
        draftsCount={null}
        initialPath="/books"
      />,
    );

    const chapter = within(drawer()).getByRole("link", { name: "Глава" });
    expect(chapter).toHaveAttribute("href", "/toc");
    const toc = within(drawer()).getByRole("link", { name: "Оглавление" });
    expect(toc).toHaveAttribute("aria-current", "page");
    expect(toc).toHaveClass("binding-drawer__link--active");
    expect(
      within(drawer()).getByRole("link", { name: "Черновики" }),
    ).not.toHaveTextContent(/\d/u);
  });

  it("закрывается кнопкой, фоном, Escape и выбором раздела, возвращая фокус на кнопку меню", async () => {
    const user = userEvent.setup();
    render(<DrawerHarness initialPath="/books" />);
    const trigger = screen.getByRole("button", { name: "Меню" });

    await user.click(trigger);
    expect(drawer()).toBeInTheDocument();
    expect(drawer().contains(document.activeElement)).toBe(true);
    await user.click(
      within(drawer()).getByRole("button", { name: "Закрыть меню" }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(trigger).toHaveFocus();

    await user.click(trigger);
    fireEvent.click(document.querySelector(".binding-drawer__backdrop") as Element);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(trigger).toHaveFocus();

    await user.click(trigger);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(trigger).toHaveFocus();

    await user.click(trigger);
    await user.click(within(drawer()).getByRole("link", { name: "Черновики" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it("удерживает фокус внутри диалога по Tab и Shift+Tab", async () => {
    const user = userEvent.setup();
    render(<DrawerHarness initialOpen />);
    const dialog = drawer();
    const focusable = Array.from(
      dialog.querySelectorAll<HTMLElement>("a[href], button:not([disabled])"),
    );
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first || !last) {
      throw new Error("В диалоге нет фокусируемых элементов");
    }
    expect(document.activeElement).toBe(first);

    last.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(first);

    first.focus();
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it("возвращает фокус на элемент, открывший меню, даже без returnFocusRef", async () => {
    const user = userEvent.setup();
    render(<DrawerHarness withReturnFocus={false} />);
    const trigger = screen.getByRole("button", { name: "Меню" });
    await user.click(trigger);
    expect(drawer()).toBeInTheDocument();
    expect(drawer().contains(document.activeElement)).toBe(true);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it("задаёт зоны ≥44×44 px для «корешка», кнопки закрытия и разделов", () => {
    for (const selector of [
      ".app-layout__spine",
      ".binding-drawer__close",
      ".binding-drawer__link",
    ]) {
      const body = rule(selector);
      expect(body, selector).toMatch(/min-width:\s*var\(--tap-min\)/u);
      expect(body, selector).toMatch(/min-height:\s*var\(--tap-min\)/u);
    }
    expect(rule(".binding-drawer__link:focus-visible")).toMatch(
      /outline:\s*var\(--focus-ring\)/u,
    );
    expect(rule(".binding-drawer__link--active")).toMatch(
      /border-color:\s*var\(--lamp-border\)/u,
    );
    expect(rule(".binding-drawer__panel")).toContain("var(--safe-left)");
    expect(rule(".binding-drawer__panel")).toContain("var(--safe-top)");
    expect(rule(".binding-drawer__panel")).toMatch(
      /animation:\s*drawer-in var\(--motion-surface\)/u,
    );
    expect(rule(".binding-drawer__title")).toMatch(
      /overflow-wrap:\s*anywhere/u,
    );
    expect(rule(".binding-drawer__title")).toMatch(/min-width:\s*0/u);
    expect(rule(".binding-drawer__label")).toMatch(
      /overflow-wrap:\s*anywhere/u,
    );
    const reduced = COMPONENTS_CSS.slice(
      COMPONENTS_CSS.indexOf("@media (prefers-reduced-motion: reduce)"),
    );
    expect(reduced).toContain(".binding-drawer__panel");
    expect(reduced).toContain(".binding-drawer__backdrop");
    expect(reduced).toMatch(/animation:\s*none/u);
    expect(reduced).toMatch(/transform:\s*none/u);
  });
});
