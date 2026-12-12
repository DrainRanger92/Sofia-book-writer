import type { ReactNode } from "react";
import { EmptyState, Header, Screen } from "../components";

/** Экран «Главы» книги (наполнение — T-008): маршрут и возврат к книгам. */
export function ChaptersScreen(): ReactNode {
  return (
    <Screen labelledBy="chapters-title">
      <Header title="Главы" titleId="chapters-title" backTo="/books" />
      <EmptyState
        title="Структура книги"
        description="Здесь появятся главы книги, их объём и порядок."
      />
    </Screen>
  );
}
