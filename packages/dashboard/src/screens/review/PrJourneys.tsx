import { ChevronDown } from "lucide-react";
import { Fragment, type ReactNode, useState } from "react";
import type { SummaryJourney, SummaryJourneyStop } from "@/api/types";
import { cn } from "@/lib/utils";
import { StopNum } from "./ReviewCodePanel";

// 0.7 §1–§2: the journeys a PR touches, read the way the author reads a PR with pen and paper — the user journey,
// then route → controller → service → table, and back. Each journey is a numbered stop list; a stop opens its code
// (its changed function's diff) in the page's code panel. Every string is from the PR or from Claude: React text only.

const muted = "text-muted-foreground";
const pill = "inline-flex w-fit items-center rounded-[4px] px-1.5 py-px text-[11.5px] font-semibold whitespace-nowrap";

const list = <T,>(v: T[] | undefined): T[] => (Array.isArray(v) ? v : []);
const count = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0);
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

function MarkPill({ mark }: { mark: SummaryJourneyStop["mark"] }) {
  // ochre wash = new or changed, as under Code to check (never ochre fill: that is a stop's numeral)
  if (mark !== "new" && mark !== "changed") return null;
  return <span className={cn(pill, "bg-accent-soft text-accent-foreground")}>{mark}</span>;
}

/** One stop row: numeral (ochre when new or changed), the function, where it is, what happens there. */
function StopRow({
  stop,
  n,
  multiRepo,
  last,
  nextGuess,
  onOpen,
}: {
  stop: SummaryJourneyStop;
  n: number;
  multiRepo: boolean;
  last: boolean;
  nextGuess: boolean;
  onOpen: (ref: string, chainId?: string) => void;
}) {
  const marked = stop.mark === "new" || stop.mark === "changed";
  const back = stop.kind === "back";
  return (
    <li className="grid grid-cols-[20px_minmax(0,1fr)] gap-x-2.5">
      <span className="flex flex-col items-center">
        <span className="pt-1.5">
          <StopNum n={n} changed={marked} />
        </span>
        {/* the wire to the next stop: dashed slate when that hop is a guess, never drawn as fact */}
        {last ? null : (
          <span aria-hidden className={cn("mt-1 w-0 flex-1", nextGuess ? "border-l-[1.5px] border-dashed border-muted-foreground" : "border-l-[1.5px] border-connector")} />
        )}
      </span>
      <button
        type="button"
        onClick={() => onOpen(stop.ref, stop.id.split("#")[0])}
        aria-label={`Stop ${n}: ${stop.fn}${marked ? ` (${stop.mark})` : ""}${stop.guess ? " (guess)" : ""}`}
        className="-mx-1.5 mb-1 flex min-w-0 flex-col gap-0.5 rounded-md px-1.5 py-1.5 text-left outline-offset-2 hover:bg-muted/70 focus-visible:outline-2 focus-visible:outline-ring"
      >
        <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className={cn("font-mono text-[12.5px] font-semibold break-all", back && "font-normal")}>{back ? `back from ${stop.fn}` : stop.fn}</span>
          <MarkPill mark={stop.mark} />
          {stop.guess ? <span className={cn(pill, "border border-dashed border-muted-foreground font-normal text-foreground")}>guess</span> : null}
        </span>
        <span className={cn("flex flex-wrap items-baseline gap-x-1.5 font-mono text-[11.5px] break-all", muted)}>
          {multiRepo ? <span className="rounded-[4px] bg-muted px-1 text-foreground">{stop.repo}</span> : null}
          <span>
            {stop.file}:{count(stop.line)}
          </span>
        </span>
        <span className={cn("text-[12.5px] leading-snug", muted)}>{stop.note}</span>
        {typeof stop.claudeNote === "string" ? (
          <span className="text-[13px] leading-snug">
            <span className="font-semibold">Claude:</span> {stop.claudeNote}
          </span>
        ) : null}
      </button>
    </li>
  );
}

type Item = { kind: "stop"; stop: SummaryJourneyStop; n: number } | { kind: "fold"; stops: Array<{ stop: SummaryJourneyStop; n: number }>; at: number };

/** The stops as rows, with each folded run (and any steps left out inside it) as one expandable row. */
function items(stops: SummaryJourneyStop[]): Item[] {
  const out: Item[] = [];
  stops.forEach((stop, i) => {
    const n = i + 1;
    const prev = out[out.length - 1];
    if (stop.folded === true) {
      if (prev?.kind === "fold") prev.stops.push({ stop, n });
      else out.push({ kind: "fold", stops: [{ stop, n }], at: i });
    } else {
      out.push({ kind: "stop", stop, n });
    }
  });
  return out;
}

function JourneyCard({ journey, onOpen }: { journey: SummaryJourney; onOpen: (ref: string, chainId?: string) => void }) {
  const [open, setOpen] = useState<Set<number>>(() => new Set());
  const stops = list(journey.stops);
  const multiRepo = list(journey.repoSpan).length > 1;
  const changed = stops.filter((s) => s.mark === "new" || s.mark === "changed").length;
  const entry = stops[0];
  const claude = typeof journey.claudeName === "string" && journey.claudeName !== "";

  // Rows in order; each knows whether it is the last (no wire below it) and whether the next hop is a guess.
  const flat: Array<{ key: string; node: (last: boolean, nextGuess: boolean) => ReactNode; guess: boolean }> = [];
  /** "N steps not shown": the chain's stops left out before `st` (a journey lists at most 15). */
  const skippedRow = (st: SummaryJourneyStop): void => {
    if (count(st.skipped) === 0) return;
    flat.push({
      key: `skip-${st.id}`,
      guess: false,
      node: () => <li className={cn("py-0.5 pl-[30px] text-[12.5px]", muted)}>{plural(count(st.skipped), "step")} not shown</li>,
    });
  };
  for (const it of items(stops)) {
    if (it.kind === "stop") {
      skippedRow(it.stop);
      flat.push({
        key: it.stop.id,
        guess: it.stop.guess === true,
        node: (last, nextGuess) => <StopRow stop={it.stop} n={it.n} multiRepo={multiRepo} last={last} nextGuess={nextGuess} onOpen={onOpen} />,
      });
    } else if (open.has(it.at)) {
      for (const f of it.stops) {
        skippedRow(f.stop);
        flat.push({
          key: f.stop.id,
          guess: f.stop.guess === true,
          node: (last, nextGuess) => <StopRow stop={f.stop} n={f.n} multiRepo={multiRepo} last={last} nextGuess={nextGuess} onOpen={onOpen} />,
        });
      }
    } else {
      const hidden = it.stops.length + it.stops.reduce((m, f) => m + count(f.stop.skipped), 0);
      const first = it.stops[0]!.n;
      const lastN = it.stops[it.stops.length - 1]!.n;
      flat.push({
        key: `fold-${it.at}`,
        guess: it.stops.some((f) => f.stop.guess === true),
        node: (last) => (
          <li className="grid grid-cols-[20px_minmax(0,1fr)] gap-x-2.5">
            <span className="flex flex-col items-center">
              <span aria-hidden className="mt-1 h-3 w-0 border-l-[1.5px] border-dotted border-connector" />
              {last ? null : <span aria-hidden className="w-0 flex-1 border-l-[1.5px] border-connector" />}
            </span>
            <button
              type="button"
              aria-expanded={false}
              onClick={() => setOpen((s) => new Set(s).add(it.at))}
              className={cn(
                "-mx-1.5 mb-1 flex w-fit items-center gap-1 rounded-md px-1.5 py-1 text-[12.5px] outline-offset-2 hover:bg-muted/70 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
                muted,
              )}
            >
              <ChevronDown aria-hidden className="size-3.5" />
              {plural(hidden, "unchanged step")}
              <span className="font-mono text-[11.5px]">
                ({first === lastN ? first : `${first}–${lastN}`})
              </span>
            </button>
          </li>
        ),
      });
    }
  }

  return (
    <li className="flex min-w-0 flex-col gap-2 border-t border-border pt-3 first:border-t-0 first:pt-0 xl:nth-2:border-t-0 xl:nth-2:pt-0">
      <div className="flex flex-col gap-0.5">
        <h4 className="text-[15px] leading-snug font-bold">{claude ? journey.claudeName : journey.name}</h4>
        <p className={cn("flex flex-wrap items-baseline gap-x-1.5 text-[12.5px]", muted)}>
          {claude ? (
            <>
              <span>named by Claude</span>
              <span aria-hidden>·</span>
              <span className="font-mono text-[11.5px] break-all">{journey.name}</span>
              <span aria-hidden>·</span>
            </>
          ) : null}
          <span>
            {plural(stops.length, "stop")}
            {changed > 0 ? `, ${changed} new or changed` : ""}
          </span>
          {multiRepo ? (
            <>
              <span aria-hidden>·</span>
              <span className="font-mono text-[11.5px]">{list(journey.repoSpan).join(" → ")}</span>
            </>
          ) : null}
        </p>
      </div>
      {entry ? (
        <ol aria-label={`Stops of ${claude ? journey.claudeName : journey.name}`} className="flex flex-col">
          {flat.map((row, i) => (
            <Fragment key={row.key}>{row.node(i === flat.length - 1, flat[i + 1]?.guess ?? false)}</Fragment>
          ))}
        </ol>
      ) : null}
    </li>
  );
}

function Group({ title, journeys, onOpen }: { title: string; journeys: SummaryJourney[]; onOpen: (ref: string, chainId?: string) => void }) {
  if (journeys.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col gap-2.5">
      <h3 className="text-[15px] font-bold tracking-[-0.01em]">{title}</h3>
      <ul aria-label={title} className="grid grid-cols-1 gap-x-8 gap-y-3 xl:grid-cols-2">
        {journeys.map((j) => (
          <JourneyCard key={j.id} journey={j} onOpen={onOpen} />
        ))}
      </ul>
    </div>
  );
}

/** New journeys, then Changed journeys, then "+N more". */
export function PrJourneys({ journeys, more, onOpen }: { journeys: SummaryJourney[]; more: number; onOpen: (ref: string, chainId?: string) => void }) {
  const all = list(journeys).filter((j) => j && typeof j.id === "string");
  if (all.length === 0) return <p className={muted}>No journey on the map reaches the changed code.</p>;
  return (
    <div className="flex flex-col gap-5">
      <Group title="New journeys" journeys={all.filter((j) => j.isNew === true)} onOpen={onOpen} />
      <Group title="Changed journeys" journeys={all.filter((j) => j.isNew !== true)} onOpen={onOpen} />
      {more > 0 ? <p className={muted}>+{more} more journeys</p> : null}
    </div>
  );
}
