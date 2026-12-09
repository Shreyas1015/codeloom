import { useNavigate } from "@tanstack/react-router";
import { ChevronRight, CircleCheck } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SnapshotInfo } from "@/api/static";
import type { PrSummary, Review, ReviewNodeChange, StoryRef } from "@/api/types";
import { cn } from "@/lib/utils";
import type { ReviewSearch, ReviewTab } from "@/router";
import { ApisTab } from "./Apis";
import { CodeDrawer } from "./CodeDrawer";
import { DatabaseTab, ownTable } from "./Database";
import { DeployTab } from "./Deploy";
import { OverviewTab } from "./Overview";
import { muted } from "./parts";

// The This PR page in 0.7 (story design §1): four tabs — Overview, APIs, Database, Before deploying — from
// pr-summary.json's `story`. The tab and the open API live in the URL (`?tab=&api=`); code opens in a drawer.
// The older sections (counts, code to check, journeys, files) stay under a collapsed "For reviewers".

const TABS: Array<{ id: ReviewTab; label: string }> = [
  { id: "overview", label: "Overview" },
  { id: "apis", label: "APIs" },
  { id: "database", label: "Database" },
  { id: "deploy", label: "Before deploying" },
];

const fmt = new Intl.NumberFormat("en-US");
const plural = (n: number, one: string, many = `${one}s`) => `${fmt.format(n)} ${n === 1 ? one : many}`;

/** "PR #42 · Invoice editing": the PR's number when known, then its title without a commit-style prefix
 * ("feat(billing): "). Neither known: "This PR". */
export function nameplate(number: number | undefined, title: string | undefined): string {
  const t = (title ?? "").replace(/^[a-z]+(?:\([^)]*\))?!?:\s*/i, "").trim();
  const n = number !== undefined ? `PR #${number}` : "";
  return [n, t].filter(Boolean).join(" · ") || "This PR";
}

function checkedOn(at: unknown): string {
  return typeof at === "string" && /^\d{4}-\d{2}-\d{2}T/.test(at) ? at.slice(0, 10) : "";
}

/** The changed function a step's code is in: its own ref, else the changed function of that file around the line. */
function nodeFor(review: Review, byRef: Map<string, ReviewNodeChange>, at: StoryRef): ReviewNodeChange | undefined {
  const own = at.ref ? byRef.get(at.ref) : undefined;
  if (own) return own;
  return review.nodes.find((n) => n.repo === at.repo && n.file === at.file && n.after !== null && at.line >= n.after.start && at.line <= n.after.end);
}

export function StoryPage({
  summary,
  review,
  tab = "overview",
  api,
  snapshot,
  repoPath,
  reviewers,
}: {
  summary: PrSummary & { story: NonNullable<PrSummary["story"]> };
  review: Review;
  tab?: ReviewTab;
  api?: string;
  snapshot: SnapshotInfo | null;
  repoPath: (repo: string) => string | undefined;
  reviewers: ReactNode;
}) {
  const story = summary.story;
  const navigate = useNavigate({ from: "/review" });
  const tabRefs = useRef<Partial<Record<ReviewTab, HTMLButtonElement | null>>>({});
  const [focusTable, setFocusTable] = useState<string | undefined>(undefined);
  const [drawer, setDrawer] = useState<{ at: StoryRef; from: HTMLElement } | null>(null);
  const drawerRef = useRef(drawer);
  drawerRef.current = drawer;

  const nodeByRef = useMemo(() => new Map(review.nodes.map((n): [string, ReviewNodeChange] => [n.ref, n])), [review]);
  const changedFiles = useMemo(() => new Set(review.files.map((f) => `${f.repo}\u0000${f.file}`)), [review]);
  const repoOf = useCallback(
    (file: string) => review.files.find((f) => f.file === file || file.endsWith(`/${f.file}`))?.repo ?? summary.repoId,
    [review, summary.repoId],
  );

  const go = (next: ReviewSearch) =>
    void navigate({
      to: "/review",
      search: (prev: ReviewSearch): ReviewSearch => {
        const out: ReviewSearch = { ...prev, ...next };
        if (out.tab === "overview") delete out.tab;
        return out;
      },
    });
  const openApi = (id: string) => go({ tab: "apis", api: id });
  const openTable = (name: string) => {
    setFocusTable(name);
    go({ tab: "database" });
  };
  const openCode = (at: StoryRef, from: HTMLElement) => setDrawer({ at, from });
  const closeCode = useCallback(() => {
    const from = drawerRef.current?.from;
    setDrawer(null);
    if (from?.isConnected) from.focus();
  }, []);
  // another tab or API: the code drawer belongs to what was open, so it closes
  useEffect(() => setDrawer(null), [tab, api]);

  const onTabKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const at = TABS.findIndex((t) => t.id === tab);
    const to =
      e.key === "ArrowRight" ? (at + 1) % TABS.length : e.key === "ArrowLeft" ? (at - 1 + TABS.length) % TABS.length : e.key === "Home" ? 0 : e.key === "End" ? TABS.length - 1 : -1;
    if (to < 0) return;
    e.preventDefault();
    const next = TABS[to]!.id;
    go({ tab: next });
    tabRefs.current[next]?.focus();
  };

  const newApis = story.apis.filter((a) => a.isNew).length;
  const newTables = story.tables.filter((t) => t.isNew).length;
  const added = review.files.reduce((s, f) => s + f.added, 0);
  const removed = review.files.reduce((s, f) => s + f.removed, 0);
  const on = checkedOn(summary.checkedAt);
  const count: Partial<Record<ReviewTab, number>> = { apis: story.apis.length, database: story.tables.filter(ownTable).length };

  return (
    <div className="@container flex min-w-0 flex-col gap-4.5">
      <header className="flex flex-col gap-1.5">
        <h1 className="text-[32px] leading-[1.1] font-bold tracking-[-0.03em] text-balance">{nameplate(snapshot?.pr ?? story.number, story.title)}</h1>
        {story.checked && summary.whatItDoes ? <p className="max-w-[72ch] text-[15px] text-pretty">{summary.whatItDoes}</p> : null}
        <p className={cn("mt-1 flex flex-wrap items-baseline gap-x-3.5 gap-y-1.5 text-[13px]", muted)}>
          <span className="font-mono text-[12px] text-foreground">
            {review.head.slice(0, 7)} → {review.baseRef}
          </span>
          <span>{plural(newApis, "new API")}</span>
          <span>{plural(newTables, "new table")}</span>
          <span>{plural(review.files.length, "file")}</span>
          <span className="font-mono text-[12px]">
            <span className="text-diff-add-ink">+{fmt.format(added)}</span> <span className="text-diff-delete-ink">−{fmt.format(removed)}</span>
          </span>
          {story.checked ? (
            <span className="flex items-center gap-1 text-success">
              <CircleCheck aria-hidden className="size-3.5 flex-none" />
              {on ? `Checked by Claude ${on}` : "Checked by Claude"}
            </span>
          ) : null}
        </p>
      </header>

      <div role="tablist" aria-label="This PR" onKeyDown={onTabKey} className="flex gap-1 overflow-x-auto border-b border-border">
        {TABS.map((t) => {
          const selected = t.id === tab;
          return (
            <button
              key={t.id}
              ref={(el) => void (tabRefs.current[t.id] = el)}
              id={`story-tab-${t.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls="story-panel"
              tabIndex={selected ? 0 : -1}
              onClick={() => go({ tab: t.id })}
              className={cn(
                "-mb-px border-b-2 px-3 pt-2 pb-2.5 text-[14px] font-semibold whitespace-nowrap transition-colors outline-offset-[-2px] focus-visible:outline-2 focus-visible:outline-ring",
                selected ? "border-foreground text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {t.label}
              {count[t.id] !== undefined ? (
                <>
                  {" "}
                  <span className="font-mono text-[12px] font-normal">{count[t.id]}</span>
                </>
              ) : null}
            </button>
          );
        })}
      </div>

      <div role="tabpanel" id="story-panel" aria-labelledby={`story-tab-${tab}`} className="min-w-0">
        {tab === "overview" ? (
          <OverviewTab story={story} onOpenApi={openApi} onOpenTable={openTable} />
        ) : tab === "apis" ? (
          <ApisTab story={story} api={api} more={summary.more?.apis ?? 0} onPick={openApi} onOpenCode={openCode} onOpenTable={openTable} />
        ) : tab === "database" ? (
          <DatabaseTab story={story} focusTable={focusTable} repoOf={repoOf} onOpenApi={openApi} onOpenCode={openCode} />
        ) : (
          <DeployTab story={story} risks={Array.isArray(summary.beforeDeploying) ? summary.beforeDeploying : []} repoOf={repoOf} onOpenCode={openCode} />
        )}
      </div>

      <details aria-label="For reviewers" className="group mt-4 border-t border-border pt-3">
        <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 rounded-md text-[15px] font-bold outline-offset-2 focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
          <ChevronRight aria-hidden className="size-4 transition-transform group-open:rotate-90" />
          For reviewers
          <span className={cn("text-[13px] font-normal", muted)}>— counts, code to check, journeys and every changed file</span>
        </summary>
        <div className="mt-4 flex flex-col gap-5.5">{reviewers}</div>
      </details>

      {drawer ? (
        <CodeDrawer
          at={drawer.at}
          node={nodeFor(review, nodeByRef, drawer.at)}
          fileChanged={changedFiles.has(`${drawer.at.repo}\u0000${drawer.at.file}`)}
          repoPath={repoPath(drawer.at.repo)}
          snapshot={snapshot}
          onClose={closeCode}
        />
      ) : null}
    </div>
  );
}
