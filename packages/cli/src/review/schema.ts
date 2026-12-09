// Runtime shape check for review.json (design spec §5, security review I1b): the writer always
// produces a well-typed Review (types.ts), but a snapshot-site artifact's review.json is untrusted bytes
// from a stranger's PR — JSON.parse alone proves it's *some* JSON, not that it has this shape. Checked by
// snapshot/validate.ts before anything is written anywhere, so a mismatch is a clean refusal (never a
// crash after data/assets have already been copied).

import { z } from "zod";

const SPEC_STATES = ["linked", "candidates", "none", "unchecked"] as const;

const count = z.number().int().nonnegative();
const position = z.number().int();

const hunkSchema = z.object({
  oldStart: position,
  oldLines: count,
  newStart: position,
  newLines: count,
  lines: z.array(z.string()),
});

const codeSliceSchema = z.object({ start: position, end: position, text: z.string() });

const nodeChangeSchema = z.object({
  ref: z.string(),
  repo: z.string(),
  file: z.string(),
  symbol: z.string(),
  before: codeSliceSchema.nullable(),
  after: codeSliceSchema.nullable(),
  hunks: z.array(hunkSchema),
  added: count,
  removed: count,
  journeys: z.array(z.string()),
});

const fileSchema = z.object({
  repo: z.string(),
  file: z.string(),
  added: count,
  removed: count,
  onChain: z.boolean(),
});

const stopSchema = z.object({
  ref: z.string(),
  repo: z.string(),
  lane: z.string(),
  label: z.string(),
  kind: z.string().optional(),
  op: z.string().optional(),
  file: z.string().optional(),
  changed: z.boolean(),
  from: count.optional(),
});

const journeySchema = z.object({
  id: z.string(),
  name: z.string(),
  changedStops: z.array(z.string()),
  spec: z.enum(SPEC_STATES),
  chains: z.array(z.string()),
});

const entrySchema = z.object({
  kind: z.enum(["route", "page", "consumer"]),
  label: z.string(),
  journey: z.string().optional(),
  repo: z.string(),
});

const riskSchema = z.object({
  kind: z.enum(["migration", "schema", "env", "docker", "ci"]),
  file: z.string(),
  detail: z.string().optional(),
});

/** 0.7 §1: a PR journey's stop (types.ts PrJourneyStop). */
const prJourneyStopSchema = z.object({
  id: z.string(),
  repo: z.string(),
  file: z.string(),
  line: count,
  fn: z.string(),
  kind: z.string(),
  note: z.string(),
  mark: z.enum(["new", "changed"]).nullable(),
  guess: z.boolean(),
  ref: z.string(),
  folded: z.literal(true).optional(),
  skipped: count.optional(),
});

const prJourneySchema = z.object({
  id: z.string(),
  name: z.string(),
  isNew: z.boolean(),
  repoSpan: z.array(z.string()),
  stops: z.array(prJourneyStopSchema).max(15),
});

/** 0.7 story §2c (types.ts PrApi, PrTableFacts, PrDeployFacts, PrSource): capped so an artifact's review.json cannot
 * flood the page. */
const str = z.string().max(4000);
const apiStopSchema = prJourneyStopSchema.extend({ kind: z.string() });
const apiSchema = z.object({
  id: z.string().max(300),
  kind: z.enum(["route", "consumer", "page"]),
  method: z.string().max(20).optional(),
  path: str.optional(),
  queue: str.optional(),
  repo: str,
  file: str,
  line: count,
  handler: str,
  isNew: z.boolean(),
  stops: z.array(apiStopSchema).max(16),
  tables: z.array(z.object({ table: str, ops: z.array(z.string().max(20)).max(10), columns: z.array(str).max(500), stop: str })).max(200),
  requestFields: z.array(str).max(500),
  errorCodes: z.array(str).max(500),
});
const columnSchema = z.object({
  name: str,
  type: str.optional(),
  nullable: z.boolean().optional(),
  generated: z.boolean().optional(),
  default: str.optional(),
  line: count,
});
const prTableSchema = z.object({
  name: str,
  isNew: z.boolean(),
  altered: z.boolean(),
  file: str.optional(),
  line: count.optional(),
  columns: z.array(columnSchema).max(1000).nullable(),
  usedBy: z.array(str).max(200),
});
const deploySchema = z.object({
  migrations: z.array(z.object({ file: str, tables: z.array(str).max(200) })).max(500),
  env: z.array(z.object({ name: str, default: str.optional(), file: str, line: count })).max(500),
});
const sourceSchema = z.object({ id: str, label: str, text: z.string().max(8000) });

/** Matches review/types.ts's `Review`: every 0.4 field required as there, the 0.5 fields (repoId, entries,
 * writes, readsOnly, risks — required in the type) optional here, so a review.json written by 0.4 still
 * validates (the hosted block renders the 0.4 layout, which needs none of them). `z.record` here always
 * takes a key schema (zod v4): chain ids and names are plain strings, not the snapshotKey charset (they
 * never become file names). */
export const reviewSchema = z
  .object({
    version: z.literal(1),
    base: z.string(),
    head: z.string(),
    baseRef: z.string(),
    files: z.array(fileSchema),
    nodes: z.array(nodeChangeSchema),
    journeys: z.array(journeySchema),
    chains: z.array(z.string()),
    chainStops: z.record(z.string(), z.array(stopSchema)),
    chainNames: z.record(z.string(), z.string()),
    tables: z.array(z.string()),
    queues: z.array(z.string()),
    truncated: z.boolean(),
    notes: z.array(z.string()),
    repoId: z.string().optional(),
    entries: z.array(entrySchema).optional(),
    writes: z.array(z.string()).optional(),
    readsOnly: z.array(z.string()).optional(),
    risks: z.array(riskSchema).optional(),
    prJourneys: z.array(prJourneySchema).max(8).optional(),
    prJourneysMore: count.optional(),
    apis: z.array(apiSchema).max(40).optional(),
    apisMore: count.optional(),
    prTables: z.array(prTableSchema).max(500).optional(),
    deploy: deploySchema.optional(),
    sources: z.array(sourceSchema).max(100).optional(),
    prTitle: z.string().max(300).optional(),
    prNumber: z.number().int().positive().optional(),
  })
  // Security review I1'a: every `chains` id must be a genuine OWN key of chainStops. Without this, a
  // chain id that collides with an inherited Object.prototype property name (e.g. "constructor",
  // "toString") would pass z.record's own validation (chainStops simply never mentions it) while still
  // crashing the renderer, which looks the id up directly — Object.hasOwn is the renderer's OWN defense
  // (mermaid.ts, markdown.ts), and this refinement is the writer-contract check: every id a Review
  // claims to have stops for really does have an explicit (even if empty) entry.
  .superRefine((data, ctx) => {
    for (const id of data.chains) {
      if (!Object.hasOwn(data.chainStops, id)) {
        ctx.addIssue({ code: "custom", message: "a chain id has no matching entry in chainStops" });
      }
    }
  });

// Security review I1'b: snapshot/validate.ts previously trusted manifest.json's OTHER fields (omitted,
// bytes, tooLarge, codeloom, base, builtAt) with no shape check at all — a `{...manifest}` spread then
// carried whatever shape they had straight into the published site's manifest.json. A deeply nested
// `omitted` (or any of its arrays) stack-overflows JSON.stringify; `tooLarge: null` or
// `tooLarge: {bytes: "<b>"}` passes the old `=== undefined` / truthiness checks while rendering garbage
// ("NaN MB") or silently mismatching `hosted`. `manifest.files`' own format/uniqueness/on-disk-equality
// checks stay as validate.ts's separate, filesystem-aware cross-checks (zod alone can't see the disk).
const nonNegativeFinite = z.number().finite().nonnegative();

export const manifestFieldsSchema = z.object({
  codeloom: z.string(),
  base: z.string(),
  // Final review m1: display-only (the banner's "vs main"), rendered as plain text by the dashboard.
  baseRef: z.string().max(256).optional(),
  builtAt: z.string(),
  omitted: z.object({ mapFolders: z.array(z.string()), codeFiles: z.array(z.string()) }),
  bytes: nonNegativeFinite,
  // Round 3 item 3: byte counts are always whole numbers — `count` (the same non-negative-integer
  // schema review.json's own added/removed/oldLines/newLines use), not the merely-finite
  // `nonNegativeFinite` above.
  tooLarge: z.object({ bytes: count, max: count }).optional(),
});
