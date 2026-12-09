// 0.7 §1: the journeys a PR touches, as numbered stops in call order — how the author reads a PR with pen and
// paper: the user journey first, then route → controller → service → table, and back. Built once by build.ts
// from the touched chains (pure: no git, no files); every note is a fact (stop kind, db op, queue, call target).

import { formatNodeRef } from "../mcp/state.js";
import type { Chain, ChainStop } from "../store/schemas.js";
import { compare } from "../util.js";
import type { PrJourney, PrJourneyStop } from "./types.js";

export const JOURNEY_LIMITS = { journeys: 8, stops: 15, foldAbove: 2 } as const;

export type Mark = "new" | "changed" | null;

export interface PrJourneyInput {
  /** The chains the diff touches. */
  chains: Chain[];
  /** A chain's entry point as shown ("METHOD /path", a page's URL path, a queue), when it has one. */
  entryOf: (chain: Chain) => { kind: string; label: string } | undefined;
  /** The map's saved journey name for a chain id, if any. */
  nameOf: (chainId: string) => string | undefined;
  /** A changed function's mark by its node ref ("<repo>::<nodeId>"); undefined when it did not change. */
  nodeMark: (ref: string) => "new" | "changed" | undefined;
  /** Whether a line was added ("new") or rewritten ("changed") by the diff; null when untouched. */
  lineMark: (repo: string, file: string, line: number) => Mark;
  /** A chain stop's stable ref (build.ts stopRef). */
  stopRef: (s: ChainStop) => string;
}

/** One stop while a journey is assembled: its chain stop, and the stops it leads to (for the fact note). */
interface Draft {
  stop: ChainStop;
  ref: string;
  /** Owner function's node ref, for a function-like stop or a call (its enclosing function). */
  nodeRef?: string;
  children: ChainStop[];
  /** Every occurrence was reached through a guessed hop. */
  guess: boolean;
  /** The kind of the stop it was first reached from. */
  parentKind?: string;
}

const nodeRefOf = (s: ChainStop): string | undefined => (s.nodeId !== undefined ? formatNodeRef({ repo: s.repo, nodeId: s.nodeId }) : undefined);
const isFunctionLike = (s: ChainStop): boolean => s.kind === "page" || s.kind === "handler" || s.kind === "function";
const isData = (kind: string): boolean => kind === "db" || kind === "publish" || kind === "consume";
const dbOrQueue = (s: ChainStop): boolean => s.lane === "db" || s.lane === "queue";

function shownName(s: ChainStop): string {
  if (s.kind === "route" || dbOrQueue(s)) return s.label ?? s.symbol;
  return s.symbol;
}

/** "writes customers (insert)", "reads customers", "publishes invoice.created", "calls POST /api/customers". */
function childFact(c: ChainStop): string {
  if (c.lane === "db") return c.op === "read" ? `reads ${c.label ?? c.symbol}` : `writes ${c.label ?? c.symbol}${c.op ? ` (${c.op})` : ""}`;
  if (c.lane === "queue") return c.op === "consume" || c.kind === "consume" ? `consumed by ${c.symbol}` : `publishes ${c.label ?? c.symbol}`;
  if (c.kind === "call") return `calls ${c.op ? `${c.op} ` : ""}${c.label ?? c.symbol}`;
  if (c.kind === "route") return `calls ${c.label ?? c.symbol}`;
  return `calls ${c.symbol}`;
}

function factNote(d: Draft, entryLabel: string): string {
  const s = d.stop;
  switch (s.kind) {
    case "route":
      return `${s.label ?? s.symbol} goes to ${s.symbol}`;
    case "call":
      return childFact(s);
    case "db":
      return childFact(s);
    case "publish":
      return `publishes ${s.label ?? s.symbol}`;
    case "consume":
      return `consumes ${s.label ?? s.symbol}`;
  }
  // page / handler / function: what it does next — writes first, then reads, publishes, then calls.
  const order = (c: ChainStop): number => (c.lane === "db" ? (c.op === "read" ? 1 : 0) : c.lane === "queue" ? 2 : 3);
  const facts = [...new Set([...d.children].sort((a, b) => order(a) - order(b)).map(childFact))];
  if (s.kind === "page") facts.unshift(`opens ${entryLabel}`);
  if (facts.length === 0) return s.kind === "handler" ? "handles the request" : "runs here";
  return facts.length > 3 ? `${facts.slice(0, 3).join("; ")}; +${facts.length - 3} more` : facts.join("; ");
}

/** The merged, call-ordered stops of an entry's chains: deduplicated by stop ref; a call stop folded into its own
 * function's stop when that is the stop it was reached from (the call becomes that function's note). */
function mergeStops(chains: Chain[], stopRef: (s: ChainStop) => string): Draft[] {
  const byRef = new Map<string, Draft>();
  const out: Draft[] = [];
  for (const chain of chains) {
    // Where each stop of this chain landed (a call folded into its function lands on that function's draft).
    const landed: Array<Draft | undefined> = [];
    chain.stops.forEach((s, i) => {
      const parent = s.from !== undefined ? landed[s.from] : undefined;
      const guess = s.hop.confidence === "guess" || (parent?.guess ?? false);
      if (s.kind === "call" && parent && s.nodeId !== undefined && parent.nodeRef === nodeRefOf(s) && isFunctionLike(parent.stop)) {
        parent.children.push(s);
        landed[i] = parent;
        // The call's own line is where the request leaves: keep the function's stop, note the call.
        byRef.set(stopRef(s), parent);
        return;
      }
      const ref = stopRef(s);
      let d = byRef.get(ref);
      if (!d) {
        d = {
          stop: s, ref, children: [], guess,
          ...(nodeRefOf(s) !== undefined && s.kind !== "route" ? { nodeRef: nodeRefOf(s)! } : {}),
          ...(parent ? { parentKind: parent.stop.kind } : {}),
        };
        byRef.set(ref, d);
        out.push(d);
      } else if (!guess) {
        d.guess = false;
      }
      if (parent && parent !== d && !parent.children.some((c) => stopRef(c) === ref)) parent.children.push(s);
      landed[i] = d;
    });
  }
  return out;
}

/** A stop's mark: a function-like stop (or a call, through its function) by its changed node; a route, call,
 * db or queue stop by its own line in the diff. */
function markOf(d: Draft, input: PrJourneyInput): Mark {
  if (d.nodeRef !== undefined && (isFunctionLike(d.stop) || d.stop.kind === "call")) {
    const m = input.nodeMark(d.nodeRef);
    if (m !== undefined) return m;
    if (isFunctionLike(d.stop)) return null;
  }
  return input.lineMark(d.stop.repo, d.stop.file, d.stop.line);
}

/** At most JOURNEY_LIMITS.stops stops: the entry, the marked stops and their neighbours, the data stops and the
 * response first; then the rest in order. A left-out run is counted on the next stop kept (`skipped`). */
function capStops(stops: PrJourneyStop[]): PrJourneyStop[] {
  return capStopsAt(stops).stops;
}

/** capStops, plus where each input stop landed: its own place in the kept list, or the place of the last stop kept
 * before it (0 when none). */
function capStopsAt(stops: PrJourneyStop[]): { stops: PrJourneyStop[]; at: number[] } {
  const max = JOURNEY_LIMITS.stops;
  if (stops.length <= max) return { stops, at: stops.map((_s, i) => i) };
  const keep = new Set<number>();
  const want = (i: number): void => {
    if (i >= 0 && i < stops.length && keep.size < max) keep.add(i);
  };
  want(0);
  stops.forEach((s, i) => {
    if (s.mark !== null) want(i);
  });
  stops.forEach((s, i) => {
    if (s.mark !== null) {
      want(i - 1);
      want(i + 1);
    }
  });
  stops.forEach((s, i) => {
    if (isData(s.kind) || s.kind === "back") want(i);
  });
  stops.forEach((_s, i) => want(i));
  const out: PrJourneyStop[] = [];
  const at: number[] = [];
  let skipped = 0;
  stops.forEach((s, i) => {
    if (!keep.has(i)) {
      skipped++;
      at.push(Math.max(0, out.length - 1));
      return;
    }
    at.push(out.length);
    out.push(skipped > 0 ? { ...s, skipped } : s);
    skipped = 0;
  });
  if (skipped > 0 && out.length > 0) {
    // Left out at the end: say so on the last stop kept.
    const last = out[out.length - 1]!;
    out[out.length - 1] = { ...last, note: `${last.note} (+${skipped} more ${skipped === 1 ? "step" : "steps"})` };
  }
  return { stops: out, at };
}

/** Unchanged runs of more than 2 code stops fold behind "… N unchanged steps" (never the entry, a marked stop,
 * a route — where the request crosses into a backend —, a table/queue or the response). */
function foldRuns(stops: PrJourneyStop[]): PrJourneyStop[] {
  const foldable = (s: PrJourneyStop, i: number): boolean => i > 0 && s.mark === null && !isData(s.kind) && s.kind !== "back" && s.kind !== "route";
  const out = stops.map((s) => ({ ...s }));
  let i = 0;
  while (i < out.length) {
    if (!foldable(out[i]!, i)) {
      i++;
      continue;
    }
    let j = i;
    while (j < out.length && foldable(out[j]!, j)) j++;
    if (j - i > JOURNEY_LIMITS.foldAbove) for (let k = i; k < j; k++) out[k]!.folded = true;
    i = j;
  }
  return out;
}

/** A db access on an entry's merged stops (before the 15-stop cap): its table, op, place, and the place (in the
 * shown stops) of the stop it is shown at — its own, or the last stop kept before it. */
export interface EntryDbStop {
  table: string;
  op?: string;
  repo: string;
  file: string;
  line: number;
  shownAt: number;
}

/** One entry point's journey before ranking and ids (buildEntryJourneys): what the PR journeys and the story's
 * APIs (0.7 story §2c) are both built from. */
export interface EntryJourney {
  /** The first chain's id. */
  id: string;
  name: string;
  /** The entry as shown ("METHOD /path", a page's URL path, a queue), and its kind. */
  entry?: { kind: string; label: string };
  isNew: boolean;
  /** How many stops are new or changed. */
  changed: number;
  /** The shown stops (capped, folded), with empty ids. */
  stops: PrJourneyStop[];
  /** Every stop of the merged chains, in call order (no cap): the code stops the story reads request fields and
   * error codes from. */
  allStops: Array<{ repo: string; file: string; line: number; kind: string; symbol: string }>;
  dbStops: EntryDbStop[];
}

/** Every entry point of `input.chains` that the PR touches (a stop new or changed), its chains merged: unranked,
 * uncapped. */
export function buildEntryJourneys(input: PrJourneyInput): EntryJourney[] {
  const groups = new Map<string, Chain[]>();
  for (const c of [...input.chains].sort((a, b) => compare(a.id, b.id))) groups.set(c.entry, [...(groups.get(c.entry) ?? []), c]);

  const all: EntryJourney[] = [];
  for (const chains of groups.values()) {
    const first = chains[0]!;
    const entry = chains.map(input.entryOf).find((e) => e !== undefined);
    const entryLabel = entry?.label ?? first.name;
    const names = chains.map((c) => input.nameOf(c.id)).filter((n): n is string => n !== undefined).sort(compare);
    const drafts = mergeStops(chains, input.stopRef);
    const stops: PrJourneyStop[] = drafts.map((d) => {
      const mark = markOf(d, input);
      const changedNode = d.nodeRef !== undefined && input.nodeMark(d.nodeRef) !== undefined;
      return {
        id: "",
        repo: d.stop.repo,
        file: d.stop.file,
        line: d.stop.line,
        fn: shownName(d.stop),
        kind: d.stop.kind,
        note: factNote(d, entryLabel),
        mark,
        guess: d.guess,
        ref: changedNode ? d.nodeRef! : d.ref,
      };
    });
    // The response goes back from the one route handler the journey reaches, to the call that made it (if any).
    const handlers = drafts.filter((d) => d.stop.kind === "handler" && d.parentKind === "route");
    if (handlers.length === 1) {
      const h = handlers[0]!;
      const caller = drafts.find((d) => d.children.some((c) => c.kind === "call") && d.stop.lane === "ui");
      stops.push({
        id: "",
        repo: h.stop.repo,
        file: h.stop.file,
        line: h.stop.line,
        fn: h.stop.symbol,
        kind: "back",
        note: caller ? `response goes back to ${caller.stop.symbol}` : "sends the response back",
        mark: null,
        guess: h.guess,
        ref: h.ref,
      });
    }
    // A journey none of whose stops is new or changed (its chain was touched only through a file, say) is not one
    // this PR changes.
    if (!stops.some((s) => s.mark !== null)) continue;
    const capped = capStopsAt(stops);
    const shown = foldRuns(capped.stops);
    const dbStops: EntryDbStop[] = [];
    drafts.forEach((d, i) => {
      if (d.stop.lane !== "db") return;
      dbStops.push({
        table: d.stop.label ?? d.stop.symbol,
        ...(d.stop.op !== undefined ? { op: d.stop.op } : {}),
        repo: d.stop.repo,
        file: d.stop.file,
        line: d.stop.line,
        shownAt: capped.at[i] ?? 0,
      });
    });
    all.push({
      id: first.id,
      name: names[0] ?? entryLabel,
      ...(entry !== undefined ? { entry } : {}),
      isNew: shown[0]?.mark === "new",
      changed: stops.filter((s) => s.mark !== null).length,
      stops: shown,
      allStops: drafts.map((d) => ({ repo: d.stop.repo, file: d.stop.file, line: d.stop.line, kind: d.stop.kind, symbol: d.stop.symbol })),
      dbStops,
    });
  }
  return all;
}

/** The journeys of `input.chains` (0.7 §1): one per entry point, its chains merged; new ones first, then by how
 * many stops changed, then by name. At most 8 (`more` counts the rest). */
export function buildPrJourneys(input: PrJourneyInput, entries: EntryJourney[] = buildEntryJourneys(input)): { journeys: PrJourney[]; more: number } {
  const all = [...entries];
  all.sort((a, b) => Number(b.isNew) - Number(a.isNew) || b.changed - a.changed || compare(a.name, b.name) || compare(a.id, b.id));
  const kept = all.slice(0, JOURNEY_LIMITS.journeys).map((j) => ({
    id: j.id,
    name: j.name,
    isNew: j.isNew,
    repoSpan: [...new Set(j.stops.map((s) => s.repo))],
    stops: j.stops.map((s, i) => ({ ...s, id: `${j.id}#${i + 1}` })),
  }));
  return { journeys: kept, more: Math.max(0, all.length - JOURNEY_LIMITS.journeys) };
}
