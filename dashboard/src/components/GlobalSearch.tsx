import { SearchInput } from "@patternfly/react-core";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useLocation, useMatch, useNavigate } from "react-router-dom";
import { fetchGroupedSearch } from "../api";
import GroupedSearchResults, { type SearchPreview } from "./GroupedSearchResults";
import "./GlobalSearch.css";

export default function GlobalSearch() {
  const location = useLocation();
  const navigate = useNavigate();
  const instanceId = useMatch("/instances/:id/*")?.params.id;
  const resultsId = useId();
  const searchRef = useRef<HTMLElement>(null);
  const list = location.pathname.match(/\/(tasks|archived)\/?$/)?.[1];
  const instanceBase = location.pathname.match(/^\/instances\/[^/]+/)?.[0] || "";
  const urlQuery = list ? new URLSearchParams(location.search).get("q") || "" : "";
  const [query, setQuery] = useState(urlQuery);
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<{ key: string; results: SearchPreview }>();
  const [retryCount, setRetryCount] = useState(0);
  const term = query.trim();
  const length = Array.from(term).length;
  const showPreview = open && length >= 2 && length <= 200 && !term.includes("\0");
  const key = JSON.stringify([term, instanceId, retryCount]);

  useEffect(() => {
    if (!showPreview) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      fetchGroupedSearch(term, instanceId, controller.signal).then(
        (results) => {
          if (!controller.signal.aborted) setPreview({ key, results });
        },
        () => {
          if (!controller.signal.aborted) setPreview({ key, results: "error" });
        },
      );
    }, 200);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [showPreview, term, instanceId, key]);

  const previousQuery = useRef(urlQuery);
  useEffect(() => {
    // A list navigation with the same URL query must not erase a fresh draft.
    if (previousQuery.current !== urlQuery) {
      previousQuery.current = urlQuery;
      setQuery(urlQuery);
    }
  }, [urlQuery]);

  const applyQuery = useCallback(
    (value: string) => {
      const trimmed = value.trim();
      if (!list && Array.from(trimmed).length < 2) return;
      const params = list ? new URLSearchParams(location.search) : new URLSearchParams();
      params.delete("task_id");
      params.delete("page");
      if (trimmed) params.set("q", trimmed);
      else params.delete("q");
      navigate({ pathname: `${instanceBase}/${list || "tasks"}`, search: params.toString() });
    },
    [list, instanceBase, location.search, navigate],
  );

  useEffect(() => {
    if (query.trim() === urlQuery.trim()) return;
    const timer = setTimeout(() => applyQuery(query), 200);
    return () => clearTimeout(timer);
  }, [query, urlQuery, applyQuery]);

  return (
    <search
      aria-label="Global search"
      ref={searchRef}
      className="global-search"
      onFocus={() => setOpen(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(event) => {
        const field = searchRef.current?.querySelector("input");
        if (event.key === "Escape" && open) {
          event.preventDefault();
          field?.focus();
          setOpen(false);
        } else if (event.key === "Enter" && event.target === field) {
          event.preventDefault();
          setOpen(false);
          applyQuery(query);
        } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          if (!open && event.target === field) setOpen(true);
          const links = Array.from(
            event.currentTarget.querySelectorAll<HTMLElement>("[data-search-result]"),
          );
          if (!links.length) return;
          const current = event.target instanceof HTMLElement ? links.indexOf(event.target) : -1;
          const next =
            event.key === "ArrowDown"
              ? (links[current + 1] ?? field)
              : current < 0
                ? links[links.length - 1]
                : (links[current - 1] ?? field);
          next?.focus();
          event.preventDefault();
        }
      }}
    >
      <SearchInput
        aria-label={
          list === "archived"
            ? instanceBase
              ? "Search archived tasks in this instance"
              : "Search archived tasks"
            : instanceBase
              ? "Search tasks in this instance"
              : "Search all instances"
        }
        placeholder={
          list === "archived"
            ? "Search archived tasks, labels, bots…"
            : "Search tasks, labels, bots…"
        }
        inputProps={{
          role: "searchbox",
          maxLength: 200,
          "aria-controls": showPreview ? resultsId : undefined,
        }}
        value={query}
        onChange={(_event, value) => {
          previousQuery.current = urlQuery;
          setOpen(true);
          setQuery(value);
        }}
        resetButtonLabel="Clear global search"
        onClear={() => {
          setQuery("");
          applyQuery("");
        }}
      />
      {showPreview && (
        <GroupedSearchResults
          id={resultsId}
          preview={preview?.key === key ? preview.results : undefined}
          close={() => setOpen(false)}
          retry={() => setRetryCount((count) => count + 1)}
        />
      )}
    </search>
  );
}
