import type { ReactNode } from "react";
import { Card, Header, Screen } from "../components";

/**
 * Экран для 401: `initData` не принят (или приложение открыто не из Telegram).
 * Данные не запрашиваются, пока автор не откроет мини-приложение из бота.
 */
export function OpenFromBotScreen(): ReactNode {
  return (
    <Screen labelledBy="open-from-bot-title">
      <Header title="Откройте из бота" titleId="open-from-bot-title" />
      <Card>
        <p className="state__text">
          Приложение работает внутри Telegram. Откройте мини-приложение «София»
          кнопкой в боте или его меню — после этого данные станут доступны.
        </p>
      </Card>
    </Screen>
  );
}
