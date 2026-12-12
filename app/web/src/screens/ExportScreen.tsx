import type { ReactNode } from "react";
import { EmptyState, Header, Screen } from "../components";

/** Экран экспорта (наполнение — T-013): книга/глава, Markdown/DOCX. */
export function ExportScreen(): ReactNode {
  return (
    <Screen labelledBy="export-title">
      <Header title="Экспорт" titleId="export-title" backTo="/books" />
      <EmptyState
        title="Файл книги или главы"
        description="Здесь можно будет выбрать книгу или главу и формат Markdown или DOCX."
      />
    </Screen>
  );
}
