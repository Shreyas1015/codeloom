/** Response shapes the dashboard reads: type-only re-exports of the server's own types
 * (packages/cli/src/web/api-types.ts, via the `codeloom` workspace devDependency). No runtime code
 * crosses over; `import type` is erased at build time. */

export type * from "codeloom/src/web/api-types.ts";
export type { OverviewResponse as Overview } from "codeloom/src/web/api-types.ts";

// ---- Review ("This PR" screen; PR review maps design §3, §7) --------------------------------------------
// Mirrored by hand from packages/cli/src/review/types.ts — not imported: the dashboard depends on the
// `codeloom` workspace package only for its web API types (api-types.ts above), never on the CLI's own
// review module. `GET /api/review` (in a snapshot, `data/review.json`) answers with `Review`.

/** One diff hunk, lines kept in order with their leading " " (context), "+" (added) or "-" (removed). */
export interface ReviewHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

/** A function-like graph node whose code changed between base and head. `before`/`after` are null for a
 * node that did not exist on that side (a new or deleted function); otherwise the node's own code slice. */
export interface ReviewNodeChange {
  /** "<repo>::<nodeId>", e.g. "api::function:app/services/customer_service.ts:CustomerService.create". */
  ref: string;
  repo: string;
  file: string;
  symbol: string;
  before: { start: number; end: number; text: string } | null;
  after: { start: number; end: number; text: string } | null;
  hunks: ReviewHunk[];
  added: number;
  removed: number;
  /** Journey ids this node is a stop of (sorted). */
  journeys: string[];
}

/** A changed file, whether or not it is reachable from any chain. */
export interface ReviewFile {
  repo: string;
  file: string;
  added: number;
  removed: number;
  /** True when the file holds a stop of any chain the diff touches (named as a journey or not). */
  onChain: boolean;
}

/** One stop of an affected chain, as the renderers need it. `ref` is "<repo>::<nodeId>" for a stop on a
 * graph node, or "<repo>::<lane>:<label>" for one that isn't (a db/queue stop); either way, stable and
 * shared by every chain that reaches the same stop. */
export interface ReviewStop {
  ref: string;
  repo: string;
  lane: string;
  label: string;
  file?: string;
  changed: boolean;
  /** Index (into this same chain's ReviewStop[]) of the stop this one was reached from; absent for a
   * chain's first stop. */
  from?: number;
}

/** One journey touched by the diff: which of its stops changed, and its spec state. "unchecked" is "none"
 * with `checked: false` — not yet reviewed, as opposed to a confirmed "none". */
export interface ReviewJourney {
  id: string;
  name: string;
  /** Refs (ReviewNodeChange.ref) of this journey's stops that changed, sorted. */
  changedStops: string[];
  spec: "linked" | "candidates" | "none" | "unchecked";
  /** This journey's chain ids touched by the diff, sorted. */
  chains: string[];
}

/** The impact of one diff (PR review maps design §3): every changed file and function, the journeys and
 * chains they touch, and the full stop layout of every touched chain. */
export interface Review {
  version: 1;
  /** Full SHAs: `base` is merge-base(baseRef, head). */
  base: string;
  head: string;
  /** What the caller passed (e.g. "origin/main"), kept for display. */
  baseRef: string;
  files: ReviewFile[];
  nodes: ReviewNodeChange[];
  /** Empty when no journeys are named yet; `chains` then carries the touched chain ids on its own. */
  journeys: ReviewJourney[];
  /** Every chain id touched by the diff (sorted), named or not. */
  chains: string[];
  /** Every stop (in the chain's own order) of every chain in `chains`. */
  chainStops: Record<string, ReviewStop[]>;
  /** Every chain in `chains`' own name, for display when no journey names it. */
  chainNames: Record<string, string>;
  tables: string[];
  queues: string[];
  truncated: boolean;
  notes: string[];
}

// ---- PR summary (the This PR page's top; `codeloom pr`) -----------------------------------------------------
// Mirrored by hand from packages/cli/src/review/summary.ts. `GET /api/pr-summary` (in a snapshot,
// `data/pr-summary.json`) answers with `PrSummary`; an older snapshot has none.

export interface SummaryWhere {
  name: string;
  /** Detected entry points only (Claude's ranking has no kind). */
  kind?: "route" | "page" | "consumer";
  journey?: string;
  repo?: string;
  /** Claude's reason. */
  why?: string;
}

export interface SummaryWrite {
  name: string;
  /** codeloom found it; false when Claude added it. */
  detected: boolean;
  notes: string[];
}

export interface SummaryRisk {
  file?: string;
  kind?: "migration" | "schema" | "env" | "docker" | "ci";
  detail?: string;
  detected: boolean;
  notes: string[];
}

export interface SummaryCode {
  name: string;
  detected: boolean;
  change?: "new" | "changed" | "deleted";
  added?: number;
  removed?: number;
  /** "<repo>/<file>". */
  file?: string;
  /** The changed function's `ReviewNodeChange.ref`: opens its diff. */
  ref?: string;
  notes: string[];
}

/** One numbered stop of a PR journey (0.7), in call order. `id` is "<journey id>#<n>". */
export interface SummaryJourneyStop {
  id: string;
  repo: string;
  file: string;
  line: number;
  /** The function, or the route's "METHOD /path", the table or the queue. */
  fn: string;
  /** page/call/route/handler/function/db/publish/consume, or "back" (the response going back). */
  kind: string;
  /** What happens here, from codeloom's facts. */
  note: string;
  mark: "new" | "changed" | null;
  /** Reached only through a guessed hop. */
  guess: boolean;
  /** Opens this stop's code (its changed function's diff when it has one). */
  ref: string;
  /** In an unchanged run folded behind "N unchanged steps". */
  folded?: true;
  /** Stops of the chain left out before this one. */
  skipped?: number;
  /** Claude's note (at most 12 words). */
  claudeNote?: string;
}

/** A journey the PR touches (0.7): an entry point and its chains as one numbered stop list. */
export interface SummaryJourney {
  id: string;
  name: string;
  isNew: boolean;
  repoSpan: string[];
  stops: SummaryJourneyStop[];
  /** Claude's plain user-action name. */
  claudeName?: string;
}

/** codeloom's detected facts about the PR, with Claude's checked review merged in when there is one. */
export interface PrSummary {
  version: 1;
  status: "checked" | "draft";
  head: string;
  base: string;
  repoId: string;
  checkedAt?: string;
  whatItDoes?: string;
  whereItMatters: SummaryWhere[];
  /** 0.7: the journeys the PR touches, new first; absent in an older snapshot (Where it matters shows instead). */
  journeys?: SummaryJourney[];
  writes: SummaryWrite[];
  /** Writes only other repos make further along the chains (another service the change calls), by repo. */
  furtherAlong?: Array<{ repo: string; names: string[] }>;
  readsOnly: string[];
  beforeDeploying: SummaryRisk[];
  codeToCheck: SummaryCode[];
  notes?: string[];
  /** `apis`: the entry points past the story's cap of 40 (the page shows "+N more"). */
  more: { whereItMatters: number; journeys?: number; writes: number; readsOnly: number; beforeDeploying: number; beforeDeployingAdded: number; codeToCheck: number; codeToCheckAdded: number; apis?: number };
  /** 0.7 (story design §4): the four-tab page's data — codeloom's facts merged with Claude's checked words. */
  story?: PrStory;
}

// ---- The PR story (0.7 story design §4; the This PR page's Overview, APIs, Database, Before deploying) --------
// Mirrored by hand from packages/cli's story builder. Every string is from the PR or from Claude: React text only.

/** One place in the code a step is tied to: opens the code drawer at `line`. `ref` is the changed function's
 * `ReviewNodeChange.ref` when it changed (its diff), else the stop's own ref. */
export interface StoryRef {
  repo: string;
  file: string;
  line: number;
  fn: string;
  ref: string;
}

/** One step of "What happens, step by step". `n` null = the checks every route shares, folded into one grey step. */
export interface StoryStep {
  n: number | null;
  text: string;
  /** A data chip, e.g. "total 99999 → 80000". */
  data?: string;
  refs: StoryRef[];
  /** Facts: the step cites a stop this PR changed or added (shown on a changed API's steps). */
  mark?: "new" | "changed";
}

/** One field of a table an API reads or writes. `checked` false: its name could not be checked against the
 * table's columns (they are unknown), so the page marks it "not checked". */
export interface StoryField {
  name: string;
  type?: string;
  example?: string;
  meaning?: string;
  checked: boolean;
}

export interface StoryApi {
  /** Stable slug: "put-invoices-id", "consume-invoice-paid". */
  id: string;
  kind: string;
  method?: string;
  path?: string;
  queue?: string;
  isNew: boolean;
  /** Claude's title; without Claude, "METHOD path". */
  title: string;
  who?: string;
  /** A changed (not new) API: what this PR changes here, in Claude's plain words. */
  changed?: string;
  example?: { request: string; note?: string };
  steps: StoryStep[];
  /** `described`: Claude wrote this table's fields for this API (the rest are the facts it touches). */
  db: Array<{ table: string; op: string; fields: StoryField[]; described?: true }>;
  reply?: { example?: string; text?: string };
  errors: Array<{ code: string; meaning: string }>;
}

export interface StoryTable {
  name: string;
  isNew: boolean;
  /** The PR adds columns to it (an existing table). */
  altered?: true;
  about?: string;
  file?: string;
  line?: number;
  /** Api ids. */
  usedBy: string[];
  /** null = unknown (never guessed); [] = known to have none. */
  columns: Array<{ name: string; type?: string; generated?: boolean; meaning?: string }> | null;
}

export interface StoryJourneyStep {
  who: string;
  what: string;
  happens: string;
  before?: string;
  /** Api ids this step calls ("How it works"). */
  apis: string[];
  /** Done by the server on its own (a consumer, a timer): drawn with a hollow dashed roundel. */
  auto?: boolean;
}

export interface PrStory {
  /** Claude's words are in (saved for this head); false = codeloom's facts only. */
  checked: boolean;
  /** The PR's title (GitHub's, else the branch's first commit subject). */
  title?: string;
  /** The PR's number, when known. */
  number?: number;
  problem?: { text: string[]; from: Array<{ id: string; label: string }> };
  does?: string[];
  journey?: StoryJourneyStep[];
  groups: Array<{ name: string; note?: string; apis: string[] }>;
  apis: StoryApi[];
  tables: StoryTable[];
  deploy: { migrations: string[]; env: Array<{ name: string; default?: string; file: string; line: number }> };
  unitTip?: string;
  /** Existing APIs that change only through functions shared by 3 or more APIs (`via`): listed last, folded. */
  throughShared?: Array<{ via: string[]; apis: string[] }>;
}
