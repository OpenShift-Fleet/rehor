import {
  Button,
  Label,
  Masthead,
  MastheadContent,
  Nav,
  NavItem,
  NavList,
  Toolbar,
  ToolbarContent,
  ToolbarGroup,
  ToolbarItem,
} from "@patternfly/react-core";
import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import {
  HashRouter,
  Link,
  Navigate,
  NavLink,
  Route,
  Routes,
  useLocation,
  useMatch,
  useParams,
} from "react-router-dom";
import { fetchInstances, fetchStats } from "./api";
import BotBanner from "./components/BotBanner";
import ErrorBoundary from "./components/ErrorBoundary";
import GlobalSearch from "./components/GlobalSearch";
import InstanceSelector from "./components/InstanceSelector";
import ThemeSelector from "./components/ThemeSelector";
import Toasts from "./components/Toasts";
import { useDebouncedCallback } from "./hooks/useDebouncedCallback";
import { useWS, WSProvider } from "./hooks/useWebSocket";
import type { BotInstance } from "./types";

const Instances = lazy(() => import("./pages/Instances"));
const Tasks = lazy(() => import("./pages/Tasks"));
const Memories = lazy(() => import("./pages/Memories"));
const Search = lazy(() => import("./pages/Search"));
const Costs = lazy(() => import("./pages/Costs"));
const EmbeddingMap = lazy(() => import("./pages/EmbeddingMap"));
const ArchivedTasks = lazy(() => import("./pages/ArchivedTasks"));
const CycleRuns = lazy(() => import("./pages/CycleRuns"));

function InstanceScoped() {
  const { id } = useParams<{ id: string }>();
  const instanceId = id || "";
  const base = `/instances/${encodeURIComponent(instanceId)}`;

  return (
    <>
      <Nav variant="horizontal" aria-label="Instance navigation">
        <NavList>
          <NavItem>
            <NavLink to={`${base}/tasks`}>Tasks</NavLink>
          </NavItem>
          <NavItem>
            <NavLink to={`${base}/archived`}>Archive</NavLink>
          </NavItem>
          <NavItem>
            <NavLink to={`${base}/memories`}>Memories</NavLink>
          </NavItem>
          <NavItem>
            <NavLink to={`${base}/search`}>Search</NavLink>
          </NavItem>
          <NavItem>
            <NavLink to={`${base}/cycles`}>Cycles</NavLink>
          </NavItem>
          <NavItem>
            <NavLink to={`${base}/costs`}>Costs</NavLink>
          </NavItem>
          <NavItem>
            <NavLink to={`${base}/viz`}>Viz</NavLink>
          </NavItem>
        </NavList>
      </Nav>
      <Suspense fallback={null}>
        <Routes>
          <Route path="tasks" element={<Tasks instanceId={instanceId} />} />
          <Route path="archived" element={<ArchivedTasks instanceId={instanceId} />} />
          <Route path="cycles" element={<CycleRuns instanceId={instanceId} />} />
          <Route path="memories" element={<Memories />} />
          <Route path="search" element={<Search />} />
          <Route path="costs" element={<Costs instanceId={instanceId} />} />
          <Route path="viz" element={<EmbeddingMap />} />
          <Route path="" element={<Navigate to="tasks" replace />} />
        </Routes>
      </Suspense>
    </>
  );
}

type InstanceCatalog = "loading" | "ready" | "error";

function InstanceHandleRoute({
  instances,
  catalog,
  retry,
}: {
  instances: BotInstance[];
  catalog: InstanceCatalog;
  retry: () => void;
}) {
  const { handle } = useParams();
  const { pathname, search } = useLocation();
  if (catalog === "loading") return <p role="status">Loading instances…</p>;
  if (catalog === "error") {
    return (
      <div role="alert">
        Could not load instances. <Button onClick={retry}>Retry</Button>
      </div>
    );
  }
  const instance = instances.find((item) => item.handle === handle);
  if (!instance) {
    return (
      <p role="status">
        Unknown or unavailable instance handle. <Link to="/instances">Instance overview</Link>
      </p>
    );
  }
  const tab = pathname.match(/^\/i\/[^/]+\/(.+)$/)?.[1] || "tasks";
  return (
    <Navigate
      to={`/instances/${encodeURIComponent(instance.instance_id)}/${tab}${search}`}
      replace
    />
  );
}

function AppInner() {
  const [stats, setStats] = useState<{ tasks: number; memories: number }>({
    tasks: 0,
    memories: 0,
  });
  const [instances, setInstances] = useState<BotInstance[]>([]);
  const [catalog, setCatalog] = useState<InstanceCatalog>("loading");
  const { connected, onEvent } = useWS();
  const location = useLocation();

  const currentInstanceId = useMatch("/instances/:id/*")?.params.id;
  const handleMatch = useMatch("/i/:handle/*");
  const currentInstance = instances.find((i) => i.instance_id === currentInstanceId);

  const loadStats = useCallback(async () => {
    try {
      const s = await fetchStats();
      const taskTotal = s.tasks
        ? Object.values(s.tasks as Record<string, number>).reduce(
            (a: number, b: number) => a + b,
            0,
          )
        : 0;
      setStats({ tasks: taskTotal, memories: s.memories?.total ?? 0 });
    } catch {
      // ignore
    }
  }, []);

  const loadInstances = useCallback(async () => {
    try {
      setInstances(await fetchInstances());
      setCatalog("ready");
    } catch {
      setCatalog((status) => (status === "ready" ? status : "error"));
    }
  }, []);

  // Bursts of task/memory events coalesce into one trailing stats+instances refetch.
  const refreshOverview = useDebouncedCallback(() => {
    loadStats();
    loadInstances();
  }, 1000);

  useEffect(() => {
    loadStats();
    loadInstances();
  }, [loadStats, loadInstances]);

  useEffect(() => {
    const unsub = onEvent((event) => {
      if (event.type === "bot_status") {
        // Merge locally instead of refetching: status events can arrive at a
        // very high rate while a bot is working.
        const id = event.data.instance_id;
        setInstances((prev) => {
          if (!id) return prev;
          const idx = prev.findIndex((i) => i.instance_id === id);
          if (idx >= 0) {
            const updated = [...prev];
            updated[idx] = { ...updated[idx], ...event.data };
            return updated;
          }
          return [...prev, { ...event.data, active_tasks: 0, max_tasks: 10 }];
        });
        return;
      }
      if (
        event.type === "task_added" ||
        event.type === "task_removed" ||
        event.type === "task_archived" ||
        event.type === "memory_stored" ||
        event.type === "memory_deleted"
      ) {
        refreshOverview();
      }
    });
    return unsub;
  }, [onEvent, refreshOverview]);

  return (
    <>
      <Masthead>
        <MastheadContent style={{ gridColumn: "1 / -1", minWidth: 0 }}>
          <Toolbar style={{ width: "100%", minWidth: 0 }}>
            <ToolbarContent rowWrap={{ default: "wrap" }}>
              <ToolbarItem>
                <Link
                  to="/instances"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "8px",
                    textDecoration: "none",
                    color: "inherit",
                  }}
                >
                  <img src="/static/icon.png" alt="" className="header-icon" />
                  <span style={{ fontSize: "1.25rem", fontWeight: 700 }}>Řehoř</span>
                </Link>
              </ToolbarItem>
              <ToolbarItem>
                <InstanceSelector instances={instances} currentId={currentInstanceId} />
              </ToolbarItem>
              <ToolbarItem>
                <GlobalSearch />
              </ToolbarItem>
              <ToolbarGroup align={{ default: "alignEnd" }}>
                <ToolbarItem>
                  <ThemeSelector />
                </ToolbarItem>
                <ToolbarItem>
                  <Label variant="outline">{stats.tasks} tasks</Label>
                </ToolbarItem>
                <ToolbarItem>
                  <Label variant="outline">{stats.memories} memories</Label>
                </ToolbarItem>
                <ToolbarItem>
                  <span
                    className={`ws-dot ${connected ? "connected" : ""}`}
                    title={connected ? "Connected" : "Disconnected"}
                  />
                </ToolbarItem>
              </ToolbarGroup>
            </ToolbarContent>
          </Toolbar>
        </MastheadContent>
      </Masthead>
      <div className="app">
        {currentInstance && (
          <BotBanner
            status={{
              state: currentInstance.state,
              message: currentInstance.message,
              external_key: currentInstance.external_key,
              source_type: currentInstance.source_type,
              source_url: currentInstance.source_url,
              repo: currentInstance.repo,
              instance_id: currentInstance.instance_id,
              cycle_start: currentInstance.cycle_start,
              updated_at: currentInstance.updated_at,
            }}
          />
        )}

        <Toasts />

        <main>
          {!currentInstanceId && !handleMatch && (
            <Nav variant="horizontal" aria-label="Global navigation">
              <NavList>
                <NavItem>
                  <NavLink to="/tasks">Tasks</NavLink>
                </NavItem>
                <NavItem>
                  <NavLink to="/archived">Archive</NavLink>
                </NavItem>
                <NavItem>
                  <NavLink to="/cycles">Cycles</NavLink>
                </NavItem>
                <NavItem>
                  <NavLink to="/memories">Memories</NavLink>
                </NavItem>
                <NavItem>
                  <NavLink to="/search">Search</NavLink>
                </NavItem>
                <NavItem>
                  <NavLink to="/costs">Costs</NavLink>
                </NavItem>
                <NavItem>
                  <NavLink to="/viz">Viz</NavLink>
                </NavItem>
              </NavList>
            </Nav>
          )}
          <ErrorBoundary key={location.pathname}>
            <Suspense fallback={null}>
              <Routes>
                <Route path="/instances/:id/*" element={<InstanceScoped />} />
                <Route
                  path="/i/:handle/*"
                  element={
                    <InstanceHandleRoute
                      instances={instances}
                      catalog={catalog}
                      retry={() => {
                        setCatalog("loading");
                        void loadInstances();
                      }}
                    />
                  }
                />
                <Route path="/instances" element={<Instances />} />
                <Route path="/tasks" element={<Tasks />} />
                <Route path="/archived" element={<ArchivedTasks />} />
                <Route path="/cycles" element={<CycleRuns />} />
                <Route path="/memories" element={<Memories />} />
                <Route path="/search" element={<Search />} />
                <Route path="/costs" element={<Costs />} />
                <Route path="/viz" element={<EmbeddingMap />} />
                <Route path="/" element={<Navigate to="/instances" replace />} />
              </Routes>
            </Suspense>
          </ErrorBoundary>
        </main>
      </div>
    </>
  );
}

export default function App() {
  return (
    <WSProvider>
      <HashRouter>
        <AppInner />
      </HashRouter>
    </WSProvider>
  );
}
