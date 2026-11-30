import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ErrorNotice, Notice } from "./Notice";

afterEach(cleanup);

it("announces errors as alerts with title, message and dismiss", () => {
  const dismiss = vi.fn();
  render(
    <Notice title="Couldn't save" onDismiss={dismiss}>
      The name is already taken.
    </Notice>,
  );
  const alert = screen.getByRole("alert");
  expect(alert).toHaveTextContent("Couldn't save");
  expect(alert).toHaveTextContent("The name is already taken.");
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(dismiss).toHaveBeenCalledOnce();
});

it("uses a polite status role for informational outcomes", () => {
  render(<Notice tone="success">Connected.</Notice>);
  expect(screen.getByRole("status")).toHaveTextContent("Connected.");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("turns raw errors into readable text with technical details on demand", () => {
  render(<ErrorNotice error={new TypeError("Failed to fetch")} />);
  expect(screen.getByRole("alert")).toHaveTextContent(/Can't reach the Vektor service/);
  expect(screen.getByText("Show details")).toBeInTheDocument();
  expect(screen.getByText("Failed to fetch")).toBeInTheDocument();
});
