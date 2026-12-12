import type { ReactNode } from "react";

export interface CardProps {
  title?: string;
  children: ReactNode;
}

/** Карточка контента: поверхность, рамка и радиус из токенов. */
export function Card({ title, children }: CardProps): ReactNode {
  return (
    <section className="card">
      {title ? <h2 className="card__title">{title}</h2> : null}
      {children}
    </section>
  );
}
