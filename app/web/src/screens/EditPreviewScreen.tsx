import type { ReactNode } from "react";
import { EmptyState, Header, Screen } from "../components";

/** Предпросмотр правки (наполнение — T-011): summary, фрагмент, решение. */
export function EditPreviewScreen(): ReactNode {
  return (
    <Screen labelledBy="edit-preview-title">
      <Header title="Предпросмотр правки" titleId="edit-preview-title" backTo="/books" />
      <EmptyState
        title="Что изменится"
        description="Здесь появятся описание правки, затронутый фрагмент и кнопки «Применить»/«Отменить»."
      />
    </Screen>
  );
}
