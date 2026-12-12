import type { ReactNode } from "react";
import { useParams } from "react-router-dom";
import { EmptyState, Header, Screen } from "../components";

/** Экран «Глава» (наполнение — T-009): название, текст и действия. */
export function ChapterScreen(): ReactNode {
  const { chapterId } = useParams<{ chapterId: string }>();
  return (
    <Screen labelledBy="chapter-title">
      <Header title="Глава" titleId="chapter-title" backTo="/books" />
      <EmptyState
        title="Текст главы"
        description={`Глава ${chapterId ?? ""} откроется здесь: название, полный текст и объём.`}
      />
    </Screen>
  );
}
