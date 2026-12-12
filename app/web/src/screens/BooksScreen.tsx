import type { ReactNode } from "react";
import { EmptyState, Header, Screen } from "../components";

/**
 * Экран «Книги» — точка входа приложения. Наполнение списком, созданием и
 * переключением активной книги — задача T-007; каркас объявляет маршрут и
 * состояния, но не показывает действий, которых ещё нет.
 */
export function BooksScreen(): ReactNode {
  return (
    <Screen labelledBy="books-title">
      <Header title="Книги" titleId="books-title" />
      <EmptyState
        title="Список книг"
        description="Здесь появятся ваши книги, активная книга и создание новой."
      />
    </Screen>
  );
}
