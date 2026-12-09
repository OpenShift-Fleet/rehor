import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import type { BotInstance, WSEvent } from "./types";

const wsHarness = vi.hoisted(() => {
  const listeners = new Set<(event: WSEvent) => void>();
  return {
    register(callback: (event: WSEvent) => void): () => void {
      listeners.add(callback);
      return () => {
        listeners.delete(callback);
      };
    },
    emit(event: WSEvent): void {
      for (const listener of listeners) listener(event);
    },
    reset(): void {
      listeners.clear();
    },
  };
});

vi.mock("./hooks/useWebSocket", () => ({
  useWS: () => ({ connected: true, onEvent: wsHarness.register }),
  WSProvider: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("./api", () => ({
  fetchInstances: vi.fn(),
  fetchCycleRunsByTask: vi.fn(),
  fetchTasks: vi.fn(),
  fetchStats: vi.fn(),
}));

import { fetchCycleRunsByTask, fetchInstances, fetchStats, fetchTasks } from "./api";

const mockFetchInstances = vi.mocked(fetchInstances);
const mockFetchStats = vi.mocked(fetchStats);

const baseInstance: BotInstance = {
  instance_id: "bot-alpha",
  state: "idle",
  message: "nothing to do",
  external_key: null,
  source_type: null,
  source_url: null,
  repo: null,
  cycle_start: null,
  updated_at: "2026-11-13T10:00:00Z",
  active_tasks: 1,
  max_tasks: 10,
};

/** Renders the app on the overview route and waits for both initial loads. */
async function renderApp() {
  render(<App />);
  expect(await screen.findByText("bot-alpha")).toBeInTheDocument();
  // One fetch from the App shell and one from the Instances page.
  await waitFor(() => {
    expect(mockFetchInstances).toHaveBeenCalledTimes(2);
  });
  await waitFor(() => {
    expect(mockFetchStats).toHaveBeenCalledTimes(1);
  });
}

const framework = {
  ...baseInstance,
  instance_id: "Řehoř Hrubý z Jelení",
  handle: "devbot-framework",
  jira_label: "hcc-ai-bot",
};
const manager = {
  ...baseInstance,
  instance_id: "Karel Čtvrtý",
  handle: "devbot-framework-manager",
  jira_label: "hcc-ai-manager",
};
const searchInput = () => screen.getByRole("combobox", { name: /search instances/i });

describe("App instance navigation and WebSocket events", () => {
  beforeEach(() => {
    // Node's experimental localStorage global is undefined under jsdom; the
    // ThemeSelector rendered by the app shell needs a working one.
    vi.stubGlobal("localStorage", {
      getItem: vi.fn(() => null),
      setItem: vi.fn(),
      removeItem: vi.fn(),
      clear: vi.fn(),
    });
    vi.clearAllMocks();
    wsHarness.reset();
    window.history.replaceState(null, "", "#/instances");
    mockFetchInstances.mockReset().mockResolvedValue([baseInstance]);
    vi.mocked(fetchTasks).mockResolvedValue({ items: [], total: 0, limit: 20, offset: 0 });
    vi.mocked(fetchCycleRunsByTask).mockResolvedValue({ groups: [] });
    mockFetchStats.mockResolvedValue({ tasks: {}, memories: { total: 3 } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("merges bot_status events locally without refetching /api/instances", async () => {
    await renderApp();

    await act(async () => {
      wsHarness.emit({
        type: "bot_status",
        data: { instance_id: "bot-alpha", state: "working", message: "churning on REHOR-9001" },
        timestamp: 1,
      });
      wsHarness.emit({
        type: "bot_status",
        data: { instance_id: "bot-beta", state: "working", message: "just registered" },
        timestamp: 2,
      });
    });

    // No refetch for either an update to a known instance or a new instance.
    expect(mockFetchInstances).toHaveBeenCalledTimes(2);

    // The App-level merge is visible through the instance selector: the known
    // instance is updated and the unknown one is appended.
    await userEvent.click(searchInput());
    expect(screen.getByText("bot-alpha — WORKING")).toBeInTheDocument();
    expect(screen.getByText("bot-beta — WORKING")).toBeInTheDocument();
  });

  it("coalesces bursts of task events into a single debounced refetch", async () => {
    await renderApp();

    vi.useFakeTimers();
    await act(async () => {
      for (let i = 0; i < 5; i++) {
        wsHarness.emit({ type: "task_added", data: { id: i }, timestamp: i });
      }
      wsHarness.emit({ type: "memory_stored", data: { id: 9 }, timestamp: 6 });
    });

    // Nothing refetches while the burst is ongoing.
    expect(mockFetchInstances).toHaveBeenCalledTimes(2);
    expect(mockFetchStats).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    // One coalesced refetch per subscriber: the App shell (stats + instances)
    // and the Instances page (instances).
    expect(mockFetchInstances).toHaveBeenCalledTimes(4);
    expect(mockFetchStats).toHaveBeenCalledTimes(2);

    // No further refetches once the burst has been coalesced.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(mockFetchInstances).toHaveBeenCalledTimes(4);
    expect(mockFetchStats).toHaveBeenCalledTimes(2);
  });

  it("finds a configured Jira label and opens that instance with the keyboard", async () => {
    mockFetchInstances.mockResolvedValue([framework, manager, baseInstance]);
    await renderApp();
    await act(async () => {
      wsHarness.emit({
        type: "bot_status",
        data: { instance_id: framework.instance_id, state: "working" },
        timestamp: 1,
      });
    });
    const user = userEvent.setup();
    await user.click(searchInput());
    await user.type(searchInput(), "HCC-AI-BOT");
    expect(screen.getAllByRole("option")).toHaveLength(1);
    expect(screen.getByRole("option", { name: /Řehoř.*hcc-ai-bot.*WORKING/ })).toBeInTheDocument();
    await user.keyboard("{Enter}");
    expect(searchInput()).toHaveAttribute("aria-expanded", "false");
    await waitFor(() =>
      expect(fetchTasks).toHaveBeenCalledWith(
        expect.objectContaining({ instance_id: framework.instance_id }),
        expect.any(AbortSignal),
      ),
    );
    expect(window.location.hash).toBe(
      `#/instances/${encodeURIComponent(framework.instance_id)}/tasks`,
    );
  });

  it("shows all shared-label matches without choosing one", async () => {
    mockFetchInstances.mockResolvedValue([
      framework,
      { ...manager, jira_label: "hcc-ai-bot" },
      baseInstance,
    ]);
    await renderApp();
    const user = userEvent.setup();
    await user.click(searchInput());
    await user.type(searchInput(), "hcc-ai-bot");
    expect(screen.getAllByRole("option")).toHaveLength(2);
    await user.keyboard("{Enter}");
    expect(window.location.hash).toBe("#/instances");
    await user.keyboard("{Escape}");
    await user.type(searchInput(), "bot-alpha");
    expect(screen.getByRole("option", { name: /bot-alpha/ })).toBeInTheDocument();
  });

  it("waits for the catalog, then preserves the tab and query with an exact Unicode ID", async () => {
    window.history.replaceState(null, "", "#/i/devbot-framework/cycles?cycle=42");
    const historyLength = window.history.length;
    let resolveCatalog!: (instances: BotInstance[]) => void;
    mockFetchInstances.mockReturnValue(
      new Promise((resolve) => {
        resolveCatalog = resolve;
      }),
    );
    render(<App />);
    expect(screen.getByText(/loading instances/i)).toBeInTheDocument();
    expect(fetchCycleRunsByTask).not.toHaveBeenCalled();
    await act(async () => resolveCatalog([framework]));
    await waitFor(() =>
      expect(fetchCycleRunsByTask).toHaveBeenCalledWith({ instance_id: framework.instance_id }),
    );
    expect(window.location.hash).toBe(
      `#/instances/${encodeURIComponent(framework.instance_id)}/cycles?cycle=42`,
    );
    expect(window.history.length).toBe(historyLength);
  });

  it("retries a failed catalog load and defaults a bare handle to Tasks", async () => {
    window.history.replaceState(null, "", "#/i/devbot-framework");
    mockFetchInstances
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValue([framework]);
    render(<App />);
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not load instances/i);
    expect(fetchTasks).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(fetchTasks).toHaveBeenCalledWith(
        expect.objectContaining({ instance_id: framework.instance_id }),
        expect.any(AbortSignal),
      ),
    );
    expect(window.location.hash).toBe(
      `#/instances/${encodeURIComponent(framework.instance_id)}/tasks`,
    );
  });

  it("links to a configured handle from the instance overview", async () => {
    mockFetchInstances.mockResolvedValue([framework]);
    render(<App />);
    const link = await screen.findByRole("link", { name: "devbot-framework" });
    expect(link).toHaveAttribute("href", "#/i/devbot-framework");
    await userEvent.click(link);
    await waitFor(() =>
      expect(fetchTasks).toHaveBeenCalledWith(
        expect.objectContaining({ instance_id: framework.instance_id }),
        expect.any(AbortSignal),
      ),
    );
  });

  it("does not route Jira labels or request global data for unknown handles", async () => {
    window.history.replaceState(null, "", "#/i/hcc-ai-bot");
    mockFetchInstances.mockResolvedValue([framework]);
    render(<App />);
    expect(await screen.findByText(/unknown or unavailable instance handle/i)).toBeInTheDocument();
    expect(fetchTasks).not.toHaveBeenCalled();
    expect(screen.queryByRole("navigation", { name: "Global navigation" })).not.toBeInTheDocument();
  });

  it("opens legacy ID bookmarks even if the instance catalog is unavailable", async () => {
    window.history.replaceState(
      null,
      "",
      `#/instances/${encodeURIComponent(framework.instance_id)}/tasks`,
    );
    mockFetchInstances.mockRejectedValue(new Error("unavailable"));
    render(<App />);
    await waitFor(() =>
      expect(fetchTasks).toHaveBeenCalledWith(
        expect.objectContaining({ instance_id: framework.instance_id }),
        expect.any(AbortSignal),
      ),
    );
  });
});
