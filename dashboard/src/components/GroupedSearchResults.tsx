import { Link } from "react-router-dom";
import type { GroupedSearchResponse, SearchGroupType } from "../api";

const titles: Record<SearchGroupType, string> = {
  jira_issue: "Jira issues",
  pr_label: "PR/MR labels",
  bot: "Bot instances",
};

export type SearchPreview = GroupedSearchResponse | "error" | undefined;

export default function GroupedSearchResults({
  id,
  preview,
  close,
  retry,
}: {
  id: string;
  preview: SearchPreview;
  close: () => void;
  retry: () => void;
}) {
  return (
    <section id={id} className="global-search-results" aria-label="Grouped search results">
      {preview === undefined ? (
        <p role="status">Searching…</p>
      ) : preview === "error" ? (
        <p role="status">
          Could not load grouped results.{" "}
          <button type="button" onClick={retry}>
            Retry
          </button>
        </p>
      ) : !preview.groups.length ? (
        <p role="status">No matching Jira issues, labels, or bots.</p>
      ) : (
        <>
          {preview.groups.map((group) => (
            <section className="global-search-group" key={group.type}>
              <h2>{titles[group.type]}</h2>
              <ul>
                {group.items.map((item) => {
                  const content = (
                    <>
                      <span className="global-search-result-title">{item.title}</span>
                      <span className="global-search-result-context">
                        {[item.context !== item.title && item.context, ...(item.labels ?? [])]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </>
                  );
                  return (
                    <li key={item.id}>
                      {/^(https?):\/\//.test(item.url) ? (
                        <a
                          href={item.url}
                          target="_blank"
                          rel="noreferrer"
                          data-search-result
                          onClick={close}
                        >
                          {content}
                          <span className="pf-v6-screen-reader"> (opens in a new tab)</span>
                        </a>
                      ) : (
                        <Link to={item.url} data-search-result onClick={close}>
                          {content}
                        </Link>
                      )}
                    </li>
                  );
                })}
              </ul>
              {group.has_more && <p>More matches in this group</p>}
            </section>
          ))}
          {preview.has_more && <p>Refine your search to see more matches.</p>}
        </>
      )}
    </section>
  );
}
