import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { createAppQueryClient } from "../api/query";
import { TelegramProvider } from "../telegram/context";
import type { TelegramContext } from "../telegram/adapter";
import { AppLayout } from "./AppLayout";
import { Header } from "./Header";
import { Screen } from "./Screen";
import { TEST_INIT_DATA, fakeTelegram } from "../test/fakes";

interface LayoutTelegram extends TelegramContext {
  pressBack(): void;
  isBackVisible(): boolean;
  handlerCount(): number;
  unsubscribeCount(): number;
}

function createLayoutTelegram(): LayoutTelegram {
  const handlers = new Set<() => void>();
  let visible = false;
  let unsubscribes = 0;
  return {
    ...fakeTelegram(TEST_INIT_DATA),
    showBackButton: (next: boolean) => {
      visible = next;
    },
    onBackButton: (handler: () => void) => {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
        unsubscribes += 1;
      };
    },
    pressBack: () => {
      for (const handler of [...handlers]) {
        handler();
      }
    },
    isBackVisible: () => visible,
    handlerCount: () => handlers.size,
    unsubscribeCount: () => unsubscribes,
  };
}

function renderLayout(options: {
  initialEntries?: string[];
  bookTitle?: string | null;
  activeChapterId?: string | null;
  draftsCount?: number | null;
}) {
  const telegram = createLayoutTelegram();
  const onMenuOpenChange = vi.fn();
  const router = createMemoryRouter(
    [
      {
        element: (
          <AppLayout
            bookTitle={options.bookTitle ?? "Роман о Софии"}
            activeChapterId={options.activeChapterId ?? null}
            draftsCount={options.draftsCount ?? null}
            onMenuOpenChange={onMenuOpenChange}
          />
        ),
        children: [
          {
            path: "/books",
            element: (
              <Screen labelledBy="books-title">
                <Header title="Книги" titleId="books-title" />
                <p>Список книг</p>
              </Screen>
            ),
          },
          {
            path: "/books/:bookId/chapters",
            element: (
              <Screen labelledBy="chapters-title">
                <Header
                  title="Главы"
                  titleId="chapters-title"
                  backTo="/books"
                />
                <p>Список глав</p>
              </Screen>
            ),
          },
        ],
      },
    ],
    { initialEntries: options.initialEntries ?? ["/books"] },
  );
  const view = render(
    <QueryClientProvider client={createAppQueryClient()}>
      <TelegramProvider context={telegram}>
        <RouterProvider router={router} />
      </TelegramProvider>
    </QueryClientProvider>,
  );
  return { telegram, onMenuOpenChange, router, view };
}

describe("AppLayout: оболочка экранов TMA", () => {
  it("оборачивает экран через Outlet, открывает меню «корешком» и скрывает фон от скринридеров", async () => {
    const user = userEvent.setup();
    const { telegram, onMenuOpenChange } = renderLayout({
      bookTitle: "Роман о Софии",
      draftsCount: 4,
    });

    expect(
      screen.getByRole("heading", { level: 1, name: "Книги" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Список книг")).toBeInTheDocument();
    expect(screen.getByText("Роман о Софии")).toHaveClass("tma-header__book");
    const menuButton = screen.getByRole("button", {
      name: "Открыть меню блокнота",
    });
    expect(menuButton).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.getByRole("button", { name: "Раскрыть переплёт" }),
    ).toBeInTheDocument();
    expect(telegram.isBackVisible()).toBe(false);

    const content = document.querySelector(".app-layout__content");
    expect(content).not.toHaveAttribute("aria-hidden");

    await user.click(screen.getByRole("button", { name: "Раскрыть переплёт" }));
    const dialog = screen.getByRole("dialog", {
      name: "Навигация по блокноту",
    });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(content).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByRole("heading", { name: "Книги" })).toBeNull();
    expect(menuButton).toHaveAttribute("aria-expanded", "true");
    expect(onMenuOpenChange).toHaveBeenLastCalledWith(true);
    expect(telegram.isBackVisible()).toBe(true);

    await user.click(
      screen.getByRole("button", { name: "Закрыть меню" }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(content).not.toHaveAttribute("aria-hidden");
    expect(
      screen.getByRole("heading", { level: 1, name: "Книги" }),
    ).toBeInTheDocument();
    // Фокус возвращается именно на кнопку меню в шапке, даже если меню
    // открыли «корешком».
    expect(menuButton).toHaveFocus();
    expect(menuButton).toHaveAttribute("aria-expanded", "false");
    expect(onMenuOpenChange).toHaveBeenLastCalledWith(false);
  });

  it("закрывает меню по Telegram BackButton и снимает подписку при размонтировании", async () => {
    const user = userEvent.setup();
    const { telegram, view } = renderLayout({});

    await user.click(
      screen.getByRole("button", { name: "Открыть меню блокнота" }),
    );
    expect(telegram.handlerCount()).toBe(1);
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    act(() => {
      telegram.pressBack();
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Открыть меню блокнота" }),
    ).toHaveFocus();

    await user.click(
      screen.getByRole("button", { name: "Открыть меню блокнота" }),
    );
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    view.unmount();
    expect(telegram.handlerCount()).toBe(0);
    expect(telegram.unsubscribeCount()).toBeGreaterThanOrEqual(1);
    // После размонтирования нажатие BackButton не вызывает обработчиков.
    expect(() => {
      act(() => {
        telegram.pressBack();
      });
    }).not.toThrow();
  });

  it("сохраняет возврат экрана через Header, но открытое меню закрывается первым", async () => {
    const user = userEvent.setup();
    const { telegram, router, onMenuOpenChange } = renderLayout({
      initialEntries: ["/books/11111111-1111-4111-8111-111111111111/chapters"],
    });

    expect(
      await screen.findByRole("heading", { level: 1, name: "Главы" }),
    ).toBeInTheDocument();
    expect(telegram.isBackVisible()).toBe(true);

    fireEvent.click(
      screen.getByRole("button", { name: "Открыть меню блокнота" }),
    );
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    act(() => {
      telegram.pressBack();
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(router.state.location.pathname).toBe(
      "/books/11111111-1111-4111-8111-111111111111/chapters",
    );
    expect(onMenuOpenChange).toHaveBeenLastCalledWith(false);

    act(() => {
      telegram.pressBack();
    });
    expect(router.state.location.pathname).toBe("/books");
    expect(
      await screen.findByRole("heading", { level: 1, name: "Книги" }),
    ).toBeInTheDocument();
  });
});
