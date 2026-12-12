import type { ReactNode } from "react";
import { useParams } from "react-router-dom";
import { EmptyState, Header, Screen } from "../components";

/** Экран диктовки (наполнение — T-010): вкладки «Голос» и «Текст». */
export function DictationScreen(): ReactNode {
  const { chapterId } = useParams<{ chapterId: string }>();
  return (
    <Screen labelledBy="dictation-title">
      <Header
        title="Диктовка"
        titleId="dictation-title"
        backTo={`/chapters/${chapterId ?? ""}`}
      />
      <EmptyState
        title="Запись голоса"
        description="Здесь появятся запись, таймер, загрузка с прогрессом и текст."
      />
    </Screen>
  );
}
