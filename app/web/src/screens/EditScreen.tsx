import type { ReactNode } from "react";
import { useParams } from "react-router-dom";
import { EmptyState, Header, Screen } from "../components";

/** Экран инструкции правки (наполнение — T-011): голос или текст. */
export function EditScreen(): ReactNode {
  const { chapterId } = useParams<{ chapterId: string }>();
  return (
    <Screen labelledBy="edit-title">
      <Header
        title="Правка голосом"
        titleId="edit-title"
        backTo={`/chapters/${chapterId ?? ""}`}
      />
      <EmptyState
        title="Инструкция правки"
        description="Здесь можно будет сказать или написать, что изменить в главе."
      />
    </Screen>
  );
}
