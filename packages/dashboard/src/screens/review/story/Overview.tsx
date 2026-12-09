import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import type { PrStory, StoryApi, StoryJourneyStep } from "@/api/types";
import { cn } from "@/lib/utils";
import { muted, Route } from "./parts";

// Overview (story design §1): the problem and what this PR does side by side, then the journey, numbered, in
// plain words. Without Claude: the check command and the new APIs and tables, facts only.

function Problem({ problem }: { problem: PrStory["problem"] }) {
  return (
    <section aria-labelledby="story-problem" className="rounded-xl border border-border bg-card px-4.5 py-3.5">
      <h2 id="story-problem" className="mb-2 text-[17px] font-bold tracking-[-0.01em]">
        The problem
      </h2>
      {problem && problem.text.length > 0 ? (
        <>
          {problem.text.map((t, i) => (
            <p key={i} className="mb-2 max-w-[70ch] text-[14.5px] text-pretty">
              {t}
            </p>
          ))}
          {problem.from.length > 0 ? <p className={cn("text-[12.5px]", muted)}>From {problem.from.map((f) => f.label).join("; ")}</p> : null}
        </>
      ) : (
        <p className={cn("text-[14px]", muted)}>No problem statement found — add one to the PR description.</p>
      )}
    </section>
  );
}

function Does({ does }: { does: string[] }) {
  return (
    <section aria-labelledby="story-does" className="rounded-xl border border-border bg-card px-4.5 py-3.5">
      <h2 id="story-does" className="mb-2 text-[17px] font-bold tracking-[-0.01em]">
        What this PR does
      </h2>
      <ul className="flex list-disc flex-col gap-1.25 pl-4.5 text-[14.5px] marker:text-muted-foreground">
        {does.map((d, i) => (
          <li key={i}>{d}</li>
        ))}
      </ul>
    </section>
  );
}

function JourneyStep({ step, n, last, apiById, onOpenApi }: { step: StoryJourneyStep; n: number; last: boolean; apiById: Map<string, StoryApi>; onOpenApi: (id: string) => void }) {
  const auto = step.auto === true;
  const apis = step.apis.map((id) => apiById.get(id)).filter((a): a is StoryApi => a !== undefined);
  return (
    <li aria-label={`Step ${n}: ${step.what}`} data-auto={auto ? "true" : "false"} className="relative grid grid-cols-[32px_minmax(0,1fr)] gap-3.5 pb-3.5 last:pb-0">
      {/* the tan wire down to the next step */}
      {last ? null : <span aria-hidden className="absolute top-[46px] bottom-0.5 left-[15px] w-0.5 bg-connector" />}
      <span
        aria-hidden
        className={cn(
          "relative z-[1] mt-2.5 grid size-8 place-items-center rounded-full border-[1.5px] font-mono text-[13px] leading-none font-semibold tabular-nums select-none",
          // a step the server does on its own: hollow, dashed, in the umber of the queue/DB lanes
          auto ? "border-dashed border-lane-db bg-card text-lane-db" : "border-accent bg-accent text-accent-foreground",
        )}
      >
        {n}
      </span>
      <div className="min-w-0 rounded-xl border border-border bg-card px-4 pt-3 pb-3.5">
        <p className={cn("text-[12.5px] font-semibold", muted)}>{step.who}</p>
        <h3 className="mt-px mb-0.75 text-[18px] leading-snug font-bold tracking-[-0.02em] text-balance">{step.what}</h3>
        <p className="mb-2.5 max-w-[70ch] text-[14px] text-pretty">{step.happens}</p>
        {step.before ? (
          <p className={cn("-mt-1 mb-2.5 text-[13px]", muted)}>
            <b className="font-semibold">Before this PR:</b> {step.before}
          </p>
        ) : null}
        {apis.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 text-[12.5px]">
            <span className={cn("mr-1 flex-none font-semibold", muted)}>How it works</span>
            {apis.map((a) => (
              <button
                key={a.id}
                type="button"
                aria-label={`How it works: ${a.title}`}
                onClick={() => onOpenApi(a.id)}
                className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card py-0.75 pr-2 pl-2.5 text-[13px] font-semibold transition-colors outline-offset-2 hover:border-muted-foreground focus-visible:outline-2 focus-visible:outline-ring"
              >
                {a.title}
                <ChevronRight aria-hidden className="size-3.5 text-muted-foreground" />
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </li>
  );
}

function FactsList({ label, empty, children }: { label: string; empty: boolean; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <h3 className="text-[15px] font-bold">{label}</h3>
      {empty ? (
        <p className={cn("text-[13.5px]", muted)}>None.</p>
      ) : (
        <ul aria-label={label} className="flex flex-col overflow-hidden rounded-[10px] border border-border bg-card">
          {children}
        </ul>
      )}
    </div>
  );
}

/** Without Claude: the facts — the command that adds the words, then the new APIs and tables. */
function Unchecked({ story, onOpenApi, onOpenTable }: { story: PrStory; onOpenApi: (id: string) => void; onOpenTable: (name: string) => void }) {
  const apis = story.apis.filter((a) => a.isNew);
  const tables = story.tables.filter((t) => t.isNew);
  const row = "block w-full px-3 py-2 text-left transition-colors outline-offset-[-2px] hover:bg-background/60 focus-visible:outline-2 focus-visible:outline-ring";
  return (
    <div className="flex flex-col gap-4">
      <p className="w-fit rounded-md border border-dashed border-muted-foreground bg-card px-3 py-2 text-[13.5px]">
        Not checked by Claude yet — run <code className="font-mono text-[12.5px]">codeloom pr --check</code>
      </p>
      <div className="grid grid-cols-1 gap-4 @min-[760px]:grid-cols-2">
        <FactsList label="New APIs" empty={apis.length === 0}>
          {apis.map((a) => (
            <li key={a.id} className="border-t border-border first:border-t-0">
              <button type="button" onClick={() => onOpenApi(a.id)} className={row}>
                <Route api={a} size="md" />
              </button>
            </li>
          ))}
        </FactsList>
        <FactsList label="New tables" empty={tables.length === 0}>
          {tables.map((t) => (
            <li key={t.name} className="border-t border-border first:border-t-0">
              <button type="button" onClick={() => onOpenTable(t.name)} className={cn(row, "font-mono text-[12.5px] break-all")}>
                {t.name}
              </button>
            </li>
          ))}
        </FactsList>
      </div>
    </div>
  );
}

export function OverviewTab({
  story,
  onOpenApi,
  onOpenTable,
}: {
  story: PrStory;
  onOpenApi: (id: string) => void;
  onOpenTable: (name: string) => void;
}) {
  if (!story.checked) return <Unchecked story={story} onOpenApi={onOpenApi} onOpenTable={onOpenTable} />;
  const apiById = new Map(story.apis.map((a) => [a.id, a]));
  const journey = story.journey ?? [];
  const does = story.does ?? [];
  return (
    <div className="flex flex-col gap-5.5">
      <div className={cn("grid grid-cols-1 gap-3.5", does.length > 0 && "@min-[760px]:grid-cols-2")}>
        <Problem problem={story.problem} />
        {does.length > 0 ? <Does does={does} /> : null}
      </div>
      {journey.length > 0 ? (
        <section aria-labelledby="story-journey" className="flex flex-col gap-3">
          <h2 id="story-journey" className="text-xl font-bold tracking-[-0.02em]">
            The journey
          </h2>
          <ol aria-label="The journey" className="flex max-w-[900px] flex-col">
            {journey.map((s, i) => (
              <JourneyStep key={i} step={s} n={i + 1} last={i === journey.length - 1} apiById={apiById} onOpenApi={onOpenApi} />
            ))}
          </ol>
        </section>
      ) : null}
    </div>
  );
}
