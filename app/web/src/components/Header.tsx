import { useEffect, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useTelegram } from "../telegram/context";
import { Icon } from "./Icon";
import { useTmaLayout } from "./TmaLayoutContext";

/**
 * Заголовок экрана с возвратом. Возврат есть на каждом шаге: ссылка в шапке
 * и Telegram BackButton через адаптер (на «Книгах» back скрыт).
 *
 * Внутри `AppLayout` возврат идёт через его координатор BackButton: открытое
 * меню закрывается первым, а обработчик экрана снимается при размонтировании.
 * Вне оболочки (компонентные тесты) `Header` работает с `TelegramContext`
 * напрямую, как раньше.
 */
export interface HeaderProps {
  title: string;
  /** Подзаголовок: например, название книги на экране «Главы». */
  subtitle?: string | undefined;
  /** id заголовка: экран связывает с ним <main> через aria-labelledby. */
  titleId?: string;
  /** Родительский экран; без него back-кнопка скрыта. */
  backTo?: string;
  backLabel?: string;
  action?: ReactNode;
}

interface HeaderViewProps extends HeaderProps {
  backHref?: string;
}

/** Разметка шапки; общая для экранов внутри роутера и статичного 401-экрана. */
function HeaderView({
  title,
  subtitle,
  titleId,
  backHref,
  backLabel = "Назад",
  action,
}: HeaderViewProps): ReactNode {
  return (
    <header className="header">
      {backHref ? (
        <Link className="header__back" to={backHref} aria-label={backLabel}>
          <Icon name="back" />
        </Link>
      ) : null}
      <div className="header__titles">
        <h1 className="header__title" id={titleId}>
          {title}
        </h1>
        {subtitle ? <p className="header__subtitle">{subtitle}</p> : null}
      </div>
      {action ? <div className="header__action">{action}</div> : null}
    </header>
  );
}

/**
 * Шапка без возврата. Не вызывает `useNavigate`, поэтому её можно показывать
 * вне роутера — например, на экране «Откройте из бота» после 401.
 */
function HeaderWithoutBack(props: HeaderProps): ReactNode {
  const telegram = useTelegram();
  const layout = useTmaLayout();
  useEffect(() => {
    if (layout) {
      layout.setScreenBackVisible(false);
      return () => {
        layout.setScreenBackVisible(false);
      };
    }
    telegram.showBackButton(false);
  }, [layout, telegram]);
  return <HeaderView {...props} />;
}

function HeaderWithBack({
  backTo,
  ...rest
}: HeaderProps & { backTo: string }): ReactNode {
  const telegram = useTelegram();
  const layout = useTmaLayout();
  const navigate = useNavigate();

  useEffect(() => {
    if (layout) {
      const unregister = layout.registerScreenBack(() => {
        navigate(backTo);
      });
      layout.setScreenBackVisible(true);
      return () => {
        unregister();
        layout.setScreenBackVisible(false);
      };
    }
    telegram.showBackButton(true);
    const unsubscribe = telegram.onBackButton(() => {
      navigate(backTo);
    });
    return () => {
      unsubscribe();
      telegram.showBackButton(false);
    };
  }, [layout, telegram, backTo, navigate]);

  return <HeaderView {...rest} backHref={backTo} />;
}

export function Header(props: HeaderProps): ReactNode {
  if (props.backTo) {
    return <HeaderWithBack {...props} backTo={props.backTo} />;
  }
  return <HeaderWithoutBack {...props} />;
}
