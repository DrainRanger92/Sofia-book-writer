import type { ReactNode } from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { ApiClient } from "./client";
import {
  ApiClientProvider,
  useBooksApi,
  useChaptersApi,
} from "./context";
import { createAppQueryClient, queryKeys } from "./query";
import { jsonResponse, TEST_INIT_DATA } from "../test/fakes";
import { TEST_SESSION_INFO } from "../test/session";

const createTestClient = (): { client: ApiClient; calls: string[] } => {
  const calls: string[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    calls.push(`${init?.method ?? "GET"} ${String(input)}`);
    return jsonResponse({});
  });
  return {
    client: new ApiClient({
      getInitData: () => TEST_INIT_DATA,
      fetchImpl,
    }),
    calls,
  };
};

describe("API-хуки: мутации книг и глав инвалидируют сессию", () => {
  it("каждая мутация книги и главы помечает queryKeys.session устаревшей", async () => {
    const queryClient = createAppQueryClient();
    const { client, calls } = createTestClient();
    const wrapper = ({ children }: { children: ReactNode }): ReactNode => (
      <QueryClientProvider client={queryClient}>
        <ApiClientProvider client={client}>{children}</ApiClientProvider>
      </QueryClientProvider>
    );
    const { result } = renderHook(
      () => ({ books: useBooksApi(), chapters: useChaptersApi() }),
      { wrapper },
    );

    const mutations: ReadonlyArray<{
      name: string;
      run: () => Promise<unknown>;
      expectedCall: string;
    }> = [
      {
        name: "books.create",
        run: () =>
          result.current.books.create("Книга", "11111111-1111-4111-8111-111111111111"),
        expectedCall: "POST /api/books",
      },
      {
        name: "books.activate",
        run: () => result.current.books.activate("book-1"),
        expectedCall: "POST /api/books/book-1/activate",
      },
      {
        name: "books.remove",
        run: () => result.current.books.remove("book-1"),
        expectedCall: "DELETE /api/books/book-1",
      },
      {
        name: "chapters.create",
        run: () =>
          result.current.chapters.create(
            "book-1",
            "Глава",
            "22222222-2222-4222-8222-222222222222",
          ),
        expectedCall: "POST /api/books/book-1/chapters",
      },
      {
        name: "chapters.rename",
        run: () => result.current.chapters.rename("chapter-1", "Глава"),
        expectedCall: "PATCH /api/chapters/chapter-1",
      },
      {
        name: "chapters.move",
        run: () => result.current.chapters.move("chapter-1", "up"),
        expectedCall: "POST /api/chapters/chapter-1/move",
      },
      {
        name: "chapters.activate",
        run: () => result.current.chapters.activate("chapter-1"),
        expectedCall: "POST /api/chapters/chapter-1/activate",
      },
      {
        name: "chapters.remove",
        run: () => result.current.chapters.remove("chapter-1"),
        expectedCall: "DELETE /api/chapters/chapter-1",
      },
    ];

    for (const mutation of mutations) {
      queryClient.clear();
      queryClient.setQueryData(queryKeys.session, TEST_SESSION_INFO);
      expect(
        queryClient.getQueryState(queryKeys.session)?.isInvalidated,
        mutation.name,
      ).toBe(false);

      await mutation.run();

      await waitFor(() => {
        expect(
          queryClient.getQueryState(queryKeys.session)?.isInvalidated,
          mutation.name,
        ).toBe(true);
      });
      expect(calls.at(-1), mutation.name).toBe(mutation.expectedCall);
    }
  });
});
