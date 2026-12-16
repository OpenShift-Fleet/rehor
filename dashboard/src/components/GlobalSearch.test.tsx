import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import GlobalSearch from "./GlobalSearch";

function Location() {
  const location = useLocation(),
    navigate = useNavigate();
  return (
    <>
      <output aria-label="Current URL">
        {location.pathname}
        {location.search}
      </output>
      <button type="button" onClick={() => navigate(-1)}>
        Back
      </button>
      <button type="button" onClick={() => navigate(1)}>
        Forward
      </button>
      <button type="button" onClick={() => navigate("/instances", { replace: true })}>
        Initial redirect
      </button>
      <button type="button" onClick={() => navigate("/archived")}>
        Archive view
      </button>
    </>
  );
}
function mount(path = "/tasks") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <GlobalSearch />
      <Location />
    </MemoryRouter>,
  );
}
async function tick() {
  await act(async () => {
    vi.advanceTimersByTime(200);
  });
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ groups: [], has_more: false })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Task-list header search", () => {
  it.each([
    ["/cycles", "r"],
    ["/instances/review-bot/cycles", "r"],
    ["/cycles", "🪷"],
  ])("waits for two code points before leaving %s for %s", async (path, shortQuery) => {
    mount(path);
    const input = screen.getByRole("searchbox");
    fireEvent.change(input, { target: { value: shortQuery } });
    await tick();
    expect(screen.getByLabelText("Current URL")).toHaveTextContent(new RegExp(`^${path}$`));
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByLabelText("Current URL")).toHaveTextContent(new RegExp(`^${path}$`));
    fireEvent.click(screen.getByRole("button", { name: "Clear global search" }));
    expect(screen.getByLabelText("Current URL")).toHaveTextContent(new RegExp(`^${path}$`));
    fireEvent.change(input, { target: { value: "re" } });
    await tick();
    expect(screen.getByLabelText("Current URL")).toHaveTextContent(
      `${path.replace(/cycles$/, "tasks")}?q=re`,
    );
  });
  it("keeps a fresh draft when a list navigation settles in the same render", async () => {
    mount("/tasks");
    const input = screen.getByRole("searchbox");
    act(() => {
      fireEvent.change(input, { target: { value: "review" } });
      fireEvent.click(screen.getByRole("button", { name: "Archive view" }));
    });
    await tick();
    expect(input).toHaveValue("review");
    expect(screen.getByLabelText("Current URL")).toHaveTextContent("/archived?q=review");
  });
  it.each(["", "/instances/review-bot"])(
    "Archive keeps view and instance on edit, history and clear (%s)",
    async (prefix) => {
      mount(`${prefix}/archived?q=first&page=3&task_id=42`);
      const input = screen.getByRole("searchbox", {
        name: prefix ? "Search archived tasks in this instance" : "Search archived tasks",
      });
      expect(input).toHaveValue("first");
      fireEvent.change(input, { target: { value: "second" } });
      await tick();
      expect(screen.getByLabelText("Current URL")).toHaveTextContent(`${prefix}/archived?q=second`);
      fireEvent.click(screen.getByRole("button", { name: "Back" }));
      await tick();
      expect(input).toHaveValue("first");
      fireEvent.click(screen.getByRole("button", { name: "Forward" }));
      await tick();
      expect(input).toHaveValue("second");
      fireEvent.click(screen.getByRole("button", { name: "Clear global search" }));
      expect(screen.getByLabelText("Current URL")).toHaveTextContent(
        new RegExp(`^${prefix}/archived$`),
      );
      expect(input).toHaveFocus();
    },
  );
  it("preserves a draft typed before the initial root redirect finishes", async () => {
    mount("/");
    const input = screen.getByRole("searchbox");
    fireEvent.change(input, { target: { value: "review" } });
    fireEvent.click(screen.getByRole("button", { name: "Initial redirect" }));
    await tick();
    expect(input).toHaveValue("review");
    expect(screen.getByLabelText("Current URL")).toHaveTextContent("/tasks?q=review");
  });
  it("debounces navigation into the existing task list and requests a grouped preview", async () => {
    mount();
    const input = screen.getByRole("searchbox", { name: "Search all instances" });
    fireEvent.change(input, { target: { value: "review" } });
    expect(screen.getByLabelText("Current URL")).toHaveTextContent(/^\/tasks$/);
    await tick();
    expect(screen.getByLabelText("Current URL")).toHaveTextContent("/tasks?q=review");
    expect(screen.getByRole("region", { name: "Grouped search results" })).toBeInTheDocument();
  });
  it("keeps status while resetting pagination and exact task focus on a new query", async () => {
    mount("/tasks?status=done&page=3&task_id=42");
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "review" } });
    await tick();
    expect(screen.getByLabelText("Current URL")).toHaveTextContent("/tasks?status=done&q=review");
  });
  it("uses one integrated clear action and returns focus without losing status", () => {
    mount("/tasks?q=review&status=done&page=2");
    const input = screen.getByRole("searchbox");
    fireEvent.click(screen.getByRole("button", { name: "Clear global search" }));
    expect(input).toHaveValue("");
    expect(input).toHaveFocus();
    expect(screen.getByLabelText("Current URL")).toHaveTextContent("/tasks?status=done");
    expect(screen.queryByRole("button", { name: "Clear global search" })).not.toBeInTheDocument();
  });
  it("Enter opens task search immediately from another view, dropping cycle-only parameters", () => {
    mount("/cycles?task_id=42&cycle=91");
    const input = screen.getByRole("searchbox");
    fireEvent.change(input, { target: { value: " review " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByLabelText("Current URL")).toHaveTextContent("/tasks?q=review");
  });
  it("respects selected instance and status scope", async () => {
    mount("/instances/review-bot/tasks?status=done");
    fireEvent.change(screen.getByRole("searchbox", { name: "Search tasks in this instance" }), {
      target: { value: "review" },
    });
    await tick();
    expect(screen.getByLabelText("Current URL")).toHaveTextContent(
      "/instances/review-bot/tasks?status=done&q=review",
    );
  });
  it("back and forward restore the query without stale draft navigation", async () => {
    mount("/tasks?q=first&status=done");
    const input = screen.getByRole("searchbox");
    fireEvent.change(input, { target: { value: "second" } });
    await tick();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await tick();
    expect(input).toHaveValue("first");
    expect(screen.getByLabelText("Current URL")).toHaveTextContent("/tasks?q=first&status=done");
    fireEvent.click(screen.getByRole("button", { name: "Forward" }));
    await tick();
    expect(input).toHaveValue("second");
    expect(screen.getByLabelText("Current URL")).toHaveTextContent("/tasks?q=second&status=done");
  });
});

describe("Grouped search preview", () => {
  it("does not query for one code point and drops superseded results", async () => {
    let resolveOld: (value: Response) => void = () => {};
    const older = new Promise<Response>((resolve) => {
      resolveOld = resolve;
    });
    const current = Response.json({
      groups: [
        {
          type: "jira_issue",
          items: [{ id: "7", title: "Current issue", url: "/tasks?task_id=7" }],
          has_more: false,
        },
      ],
      has_more: false,
    });
    const fetch = vi.fn().mockReturnValueOnce(older).mockResolvedValueOnce(current);
    vi.stubGlobal("fetch", fetch);
    mount("/instances/review%20bot/archived");
    const input = screen.getByRole("searchbox");
    fireEvent.change(input, { target: { value: "🪷" } });
    await tick();
    expect(fetch).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "old" } });
    await tick();
    const signal = fetch.mock.calls[0][1].signal;
    fireEvent.change(input, { target: { value: "current" } });
    await tick();
    expect(signal.aborted).toBe(true);
    expect(fetch.mock.calls[1][0]).toBe("/api/search?q=current&limit=12&instance_id=review+bot");
    expect(screen.getByRole("link", { name: "Current issue" })).toBeVisible();
    await act(async () => resolveOld(Response.json({ groups: [], has_more: false })));
    expect(screen.getByRole("link", { name: "Current issue" })).toBeVisible();
  });

  it("can retry a failed preview and close it without clearing the list filter", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ groups: [], has_more: false }));
    vi.stubGlobal("fetch", fetch);
    mount();
    const input = screen.getByRole("searchbox");
    fireEvent.change(input, { target: { value: "review" } });
    await tick();
    expect(screen.getByText("Could not load grouped results.", { exact: false })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await tick();
    expect(screen.getByText("No matching Jira issues, labels, or bots.")).toBeVisible();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(
      screen.queryByRole("region", { name: "Grouped search results" }),
    ).not.toBeInTheDocument();
    expect(screen.getByLabelText("Current URL")).toHaveTextContent("/tasks?q=review");
  });
});
