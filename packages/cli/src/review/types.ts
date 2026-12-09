// The Review model (PR review maps design §2, §4): the impact of a diff, rendered later as a PR block
// (markdown.ts) and a Mermaid diagram (mermaid.ts). Built once by build.ts from the existing
// impact_of_diff, functionExtents, journeysForChains and listSpecs; nothing here reaches outside the repo.

import type { ColumnDef } from "../store/schemas.js";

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
  /** "<repo>::<nodeId>" (mcp/state.ts formatNodeRef), e.g. "api::function:app/services/customer_service.ts:CustomerService.create". */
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

/** One stop of an affected chain, as the renderers need it — Review is self-contained (the publish step,
 * Task 3, renders the PR block from data/review.json alone, with no live workspace to read a chain's full
 * stop list from). `ref` is "<repo>::<nodeId>" (mcp/state.ts formatNodeRef) for a stop on a graph node, or
 * "<repo>::<lane>:<label>" for one that isn't (a db/queue stop); either way, stable and shared by every
 * chain that reaches the same stop. */
export interface ReviewStop {
  ref: string;
  repo: string;
  lane: string;
  label: string;
  /** The ChainStop's own kind (page/call/route/handler/function/db/publish/consume) — lets the 0.5 draft
   * diagram keep only the stops that matter (entry, route, handler, changed, writes). Optional: review.json
   * written by 0.4 has none. */
  kind?: string;
  /** db/queue stops only: the ChainStop's op (read/insert/update/delete/upsert, publish/consume). */
  op?: string;
  file?: string;
  changed: boolean;
  /** Index (into this same chain's ReviewStop[]) of the stop this one was reached from — copied from
   * ChainStop.from (store/schemas.ts), so the diagram can draw the real predecessor instead of assuming a
   * straight line; absent for a chain's first stop. */
  from?: number;
}

/** One journey touched by the diff: which of its stops changed, and its spec state. "unchecked" is "none"
 * (store/specs.ts SpecState) with `checked: false` — not yet reviewed, as opposed to a confirmed "none". */
export interface ReviewJourney {
  id: string;
  name: string;
  /** Refs (ReviewNodeChange.ref) of this journey's stops that changed, sorted. */
  changedStops: string[];
  spec: "linked" | "candidates" | "none" | "unchecked";
  /** This journey's chain ids touched by the diff, sorted. */
  chains: string[];
}

/** A file whose change needs care before deploying (spec §2 "⚠ Before deploying"). `file` is shown as is:
 * "<repo id>/<repo-relative path>", or a workspace-root-relative path for a file outside every repo (e.g. the
 * root's own `.github/workflows/…` when the workspace is itself one git repo). */
export interface ReviewRisk {
  kind: "migration" | "schema" | "env" | "docker" | "ci";
  file: string;
  /** e.g. "new file", "new key: GST_RATE", "new env read: CUSTOMER_WEBHOOK_URL". */
  detail?: string;
}

/** An entry point (a chain's first stop) that reaches the changed code (spec §2 "Where it matters"). `label`
 * is the page's URL path, the route's "METHOD /path", or the consumed queue's name; `journey` the name of
 * the (first, by name) journey that chain belongs to, when one is named. */
export interface ReviewEntry {
  kind: "route" | "page" | "consumer";
  label: string;
  journey?: string;
  repo: string;
}

/** 0.7 §1: one stop of a PR journey, in call order. `id` is "<journey id>#<n>" (n from 1, its place in the
 * journey's own stop list) — what Claude's stop notes are keyed by. */
export interface PrJourneyStop {
  id: string;
  repo: string;
  file: string;
  line: number;
  /** The function (or the route's "METHOD /path", the table or queue name) shown at this stop. */
  fn: string;
  /** The chain stop's kind (page/call/route/handler/function/db/publish/consume), or "back" for the
   * response going back to the caller. */
  kind: string;
  /** What happens here, from facts (the stop kind, db op, queue or call target). */
  note: string;
  /** 🆕 new in this PR, ✏️ changed in it, or untouched. */
  mark: "new" | "changed" | null;
  /** Reached only through a guessed hop (a name-only match): never shown as if it were real. */
  guess: boolean;
  /** The ReviewNodeChange.ref of this stop's changed function (opens its diff), else the chain stop's ref. */
  ref: string;
  /** In an unchanged run of more than 2 stops: hidden behind "… N unchanged steps" until expanded. */
  folded?: true;
  /** Stops of the chain left out before this one (a journey shows at most 15). */
  skipped?: number;
}

/** 0.7 §1: a journey this PR touches — the chains of one entry point (a page, route or queue consumer)
 * merged into one numbered stop list. `id` is its first chain's id. */
export interface PrJourney {
  id: string;
  /** The map's journey name when one is saved, else the entry ("POST /api/customers"). */
  name: string;
  /** The entry point itself is new in this PR (a new route, page or consumer). */
  isNew: boolean;
  /** Repos the stops are in, in the order the journey reaches them. */
  repoSpan: string[];
  stops: PrJourneyStop[];
}

/** 0.7 story §2c: one new or changed entry point of the PR (a route, queue consumer or page) — its stops in call
 * order as the PR journeys build them (ids "<api id>#<n>"), the tables its chain touches, the request fields it
 * reads and the error codes it can send. Facts only: Claude's words are checked against these. */
export interface PrApi {
  /** Stable slug: "put-api-invoices-id", "consume-invoice-paid", "page-invoices". */
  id: string;
  kind: "route" | "consumer" | "page";
  method?: string;
  path?: string;
  queue?: string;
  /** Where the handler is (the first handler stop; else the entry stop). */
  repo: string;
  file: string;
  line: number;
  handler: string;
  isNew: boolean;
  /** As a PR journey's stops (≤ 15, folds, marks); a stop in a middleware file has kind "middleware". */
  stops: PrJourneyStop[];
  /** Each table the chain reads or writes: its ops, the columns the accesses name (literal keys only), and the
   * stop (id) of its first access. */
  tables: { table: string; ops: string[]; columns: string[]; stop: string }[];
  /** Literal request fields read on the chain (request.input('x'), req.body.x, validator keys). */
  requestFields: string[];
  /** Literal error codes ("INVOICE_STALE") and status numbers ("409") the chain's code throws or sends. */
  errorCodes: string[];
}

/** 0.7 story §2c: a table the PR creates or alters, or one its APIs touch. `columns` null = unknown. */
export interface PrTableFacts {
  name: string;
  isNew: boolean;
  altered: boolean;
  file?: string;
  line?: number;
  columns: ColumnDef[] | null;
  /** Ids of the APIs (Review.apis) that touch it. */
  usedBy: string[];
}

/** 0.7 story §2c: what to do before deploying — the new migrations (in order, with the tables each creates or
 * alters) and the new env vars (with their default, where read). */
export interface PrDeployFacts {
  migrations: { file: string; tables: string[] }[];
  env: { name: string; default?: string; file: string; line: number }[];
}

/** 0.7 story §2c: a piece of the PR's own words Claude may quote for the problem: a doc section ("doc:<path>#<heading>"),
 * a commit message ("commit:<sha7>") or the PR description ("pr:body"). `text` is clipped. */
export interface PrSource {
  id: string;
  label: string;
  text: string;
}

/** The impact of one diff, ready to render as a PR block (markdown.ts) or inspect as JSON. */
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
  /** Every stop (in the chain's own order) of every chain in `chains` — the full chain layout, not just
   * the changed stops, so the renderers (mermaid.ts, markdown.ts) need nothing beyond this Review. */
  chainStops: Record<string, ReviewStop[]>;
  /** Every chain in `chains`' own name (the linker's `defaultChainName`), for display when no journey
   * names it (markdown.ts's bare chains table — Review carries no live chain lookup to read it from). */
  chainNames: Record<string, string>;
  tables: string[];
  queues: string[];
  truncated: boolean;
  notes: string[];
  /** The repo whose history was diffed (`--repo`, or the one picked for the caller); "" when the workspace
   * root is itself the git repo and every repo in it was diffed together (0.4's only mode). */
  repoId: string;
  /** Entry points of the touched chains, named-journey ones first; deduplicated. */
  entries: ReviewEntry[];
  /** Tables/queues the changed stops write on their own chains, after the changed stop (db insert/update/
   * delete/upsert, queue publish; never past a queue's consumer). Sorted. */
  writes: string[];
  /** Tables the changed stops only read (db read after the changed stop), minus `writes`. Sorted. */
  readsOnly: string[];
  /** Files to look at before deploying: migrations/schema, env, Docker, CI. */
  risks: ReviewRisk[];
  /** 0.7 §1: the journeys this PR touches, new first, then by changed stops; at most 8. Absent in review.json
   * written before 0.7. */
  prJourneys?: PrJourney[];
  /** How many more journeys were left out of `prJourneys`. */
  prJourneysMore?: number;
  /** 0.7 story §2c: every new or changed entry point (new first; at most 40, `apisMore` counts the rest). Absent in
   * review.json written before the story. */
  apis?: PrApi[];
  apisMore?: number;
  /** 0.7 story §2c: the tables the PR creates or alters, then the other tables its APIs touch. */
  prTables?: PrTableFacts[];
  deploy?: PrDeployFacts;
  /** 0.7 story §2c: the PR's own words (doc sections, commits, the PR description). */
  sources?: PrSource[];
  /** The PR's title: given (GitHub's, via `codeloom pr`), else the branch's first commit subject. */
  prTitle?: string;
  /** The PR's number (GitHub's, via `codeloom pr`), when known. */
  prNumber?: number;
}
