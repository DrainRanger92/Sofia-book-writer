import type { ReactNode } from "react";

export interface CardProps {
  title?: string;
  children: ReactNode;
  className?: string | undefined;
}

/** Карточка контента: поверхность, рамка и радиус из токенов. */
export function Card({ title, children, className }: CardProps): ReactNode {
  const classes = ["card", className ?? ""]
    .filter((value) => value !== "")
    .join(" ");
  return (
    <section className={classes}>
      {title ? <h2 className="card__title">{title}</h2> : null}
      {children}
    </section>
  );
}
