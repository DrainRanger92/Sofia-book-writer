import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import {
  Button,
  Card,
  EmptyState,
  ErrorState,
  Field,
  Header,
  Loading,
  Screen,
  Toast,
} from "./index";

describe("базовые компоненты", () => {
  it("Screen — основная область с привязкой к заголовку", () => {
    render(
      <Screen labelledBy="title">
        <p>Контент</p>
      </Screen>,
    );
    const main = screen.getByRole("main");
    expect(main).toHaveAttribute("aria-labelledby", "title");
    expect(main).toHaveTextContent("Контент");
  });

  it("Header показывает заголовок, подзаголовок и возврат", () => {
    render(
      <MemoryRouter>
        <Header title="Главы" titleId="title" subtitle="Моя книга" backTo="/books" />
      </MemoryRouter>,
    );
    expect(screen.getByRole("heading", { level: 1, name: "Главы" })).toHaveAttribute(
      "id",
      "title",
    );
    expect(screen.getByText("Моя книга")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Назад" })).toHaveAttribute("href", "/books");
  });

  it("Button блокируется при loading и сообщает об этом", async () => {
    const onClick = vi.fn();
    const { rerender } = render(
      <Button variant="primary" fullWidth onClick={onClick}>
        Создать
      </Button>,
    );
    const button = screen.getByRole("button", { name: "Создать" });
    expect(button).toHaveClass("button", "button--primary", "button--full");
    await userEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);

    rerender(
      <Button loading onClick={onClick}>
        Создать
      </Button>,
    );
    const loadingButton = screen.getByRole("button", { name: "Создать" });
    expect(loadingButton).toBeDisabled();
    expect(loadingButton).toHaveAttribute("aria-busy", "true");
  });

  it("Field отдаёт значение, ошибку и подсказку", () => {
    const onChange = vi.fn();
    render(
      <Field
        label="Название"
        value=""
        onChange={onChange}
        hint="1…200 символов"
        error="Название не может быть пустым"
      />,
    );
    const input = screen.getByLabelText("Название");
    expect(input).toHaveAttribute("aria-invalid", "true");
    fireEvent.change(input, { target: { value: "Моя книга" } });
    expect(onChange).toHaveBeenCalledWith("Моя книга");
    expect(screen.getByRole("alert")).toHaveTextContent("Название не может быть пустым");
    expect(screen.getByText("1…200 символов")).toBeInTheDocument();
  });

  it("Card выводит заголовок и содержимое", () => {
    render(
      <Card title="Активная книга">
        <p>Глава 1</p>
      </Card>,
    );
    expect(screen.getByRole("heading", { level: 2, name: "Активная книга" })).toBeInTheDocument();
    expect(screen.getByText("Глава 1")).toBeInTheDocument();
  });

  it("EmptyState, ErrorState и Loading показывают русские состояния", async () => {
    const onRetry = vi.fn();
    render(
      <>
        <EmptyState title="У вас пока нет книг" description="Создайте первую книгу." />
        <ErrorState message="Проверьте сеть." onRetry={onRetry} />
        <Loading label="Загрузка книг…" />
      </>,
    );
    expect(screen.getByText("У вас пока нет книг")).toBeInTheDocument();
    expect(screen.getByText("Создайте первую книгу.")).toBeInTheDocument();

    const retry = screen.getByRole("button", { name: "Повторить" });
    await userEvent.click(retry);
    expect(onRetry).toHaveBeenCalledTimes(1);

    expect(screen.getByRole("status")).toHaveTextContent("Загрузка книг…");
  });

  it("Toast закрывается и озвучивает ошибку", async () => {
    const onClose = vi.fn();
    render(<Toast tone="error" message="Не удалось сохранить" onClose={onClose} />);

    const toast = screen.getByRole("alert");
    expect(toast).toHaveTextContent("Не удалось сохранить");
    await userEvent.click(screen.getByRole("button", { name: "Закрыть уведомление" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
