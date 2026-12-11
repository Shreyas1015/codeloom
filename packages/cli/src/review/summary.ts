import { z } from "zod";
import { compare } from "../util.js";
import { codeToCheckOrder, isWrite } from "./paths.js";
import { reviewFacts } from "./packet.js";
import { CONTROL, PR_REVIEW_LIMITS, type SavedPrReview, stopNoteText, text } from "./saved.js";
import { bareTable } from "./apis.js";
import type { Story } from "./story-check.js";
import type { PrApi, PrJourney, PrJourneyStop, Review, ReviewEntry, ReviewNodeChange, ReviewRisk } from "./types.js";

// The PR summary (0.5 `codeloom pr`): codeloom's detected facts merged with Claude's saved review, as data. This is
// the one place that merge happens — renderReviewDraft (markdown.ts) prints it as the PR block, and a snapshot
// writes it to data/pr-summary.json for the dashboard's This PR page. Detected writes, risks and changed functions
// always stay; Claude's notes sit beside them and its additions come after them. Strings are kept raw here: each
// renderer escapes them its own way (markdown escapes; the dashboard renders text).

/** Where it matters ≤ 5, Code to check ≤ 8 (+ ≤ 8 Claude added), What it writes / Reads only / Before deploying
 * ≤ 10 each (spec §2) — the rest are counted in `more`, shown as "+N more". */
export const SUMMARY_LIMITS = { whereItMatters: 5, writes: 10, readsOnly: 10, beforeDeploying: 10, codeToCheck: 8, notes: PR_REVIEW_LIMITS.notes } as const;

export interface SummaryWhere {
  /** The page's URL path, the route's "METHOD /path" or the consumed queue's name. */
  name: string;
  /** Detected entry points only (Claude's list has no kind). */
  kind?: ReviewEntry["kind"];
  journey?: string;
  repo?: string;
  /** Claude's reason (checked only). */
  why?: string;
}

export interface SummaryWrite {
  name: string;
  /** codeloom found it; false when Claude added it. */
  detected: boolean;
  /** Claude's notes on it. */
  notes: string[];
}

export interface SummaryRisk {
  /** The file ("<repo>/<path>"); a risk Claude added may name none. */
  file?: string;
  kind?: ReviewRisk["kind"];
  detail?: string;
  detected: boolean;
  notes: string[];
}

export interface SummaryCode {
  /** The function's symbol, e.g. "CustomerService.create". */
  name: string;
  detected: boolean;
  /** Detected (changed) functions only. */
  change?: "new" | "changed" | "deleted";
  added?: number;
  removed?: number;
  /** "<repo>/<file>". */
  file?: string;
  /** The ReviewNodeChange.ref, so the dashboard can open this function's diff. */
  ref?: string;
  notes: string[];
}

/** A journey stop on the PR page: codeloom's facts, plus Claude's note when it wrote one. */
export interface SummaryJourneyStop extends PrJourneyStop {
  claudeNote?: string;
}

/** A journey on the PR page (0.7 §1–§2): codeloom's journey, plus the plain name Claude gave it. */
export interface SummaryJourney extends Omit<PrJourney, "stops"> {
  claudeName?: string;
  stops: SummaryJourneyStop[];
}

/** 0.7 story §4: one code place a step of an API page links to. */
export interface StoryRef {
  repo: string;
  file: string;
  line: number;
  fn: string;
  /** The stop's ref (opens its diff when it changed). */
  ref: string;
}

export interface StoryApi {
  id: string;
  kind: string;
  method?: string;
  path?: string;
  queue?: string;
  isNew: boolean;
  /** Claude's title, else "METHOD /path" (or the queue, the page's path). */
  title: string;
  who?: string;
  /** A changed (not new) API: what this PR changes in it, in Claude's words. */
  changed?: string;
  example?: { request: string; note?: string };
  /** n: the step's number; null for the folded shared checks (middleware stops). `mark` (a changed API only, facts):
   * the step cites a stop this PR changed ("changed") or added ("new"). */
  steps: Array<{ n: number | null; text: string; data?: string; refs: StoryRef[]; mark?: "new" | "changed" }>;
  /** `described`: Claude wrote this table's fields for this API; the others are the facts the API touches. */
  db: Array<{ table: string; op: string; fields: Array<{ name: string; type?: string; example?: string; meaning?: string; checked: boolean }>; described?: true }>;
  reply?: { example?: string; text?: string };
  /** Claude's meanings; without Claude, the codes found in the code with an empty meaning. */
  errors: Array<{ code: string; meaning: string }>;
}

export interface StoryTable {
  name: string;
  isNew: boolean;
  /** An existing table the PR adds columns to. */
  altered?: true;
  about?: string;
  file?: string;
  line?: number;
  usedBy: string[];
  /** null: unknown. */
  columns: Array<{ name: string; type?: string; generated?: boolean; meaning?: string }> | null;
}

/** 0.7 story §4: the facts of §2c merged with Claude's words of §3 (when saved for this head), as the page renders them. */
export interface SummaryStory {
  /** Claude's story was saved for this head. */
  checked: boolean;
  /** The PR's title (its description's title on GitHub, else the branch's first commit subject). */
  title?: string;
  /** The PR's number, when known (GitHub). */
  number?: number;
  problem?: { text: string[]; from: Array<{ id: string; label: string }> };
  does?: string[];
  journey?: Array<{ who: string; what: string; happens: string; before?: string; apis: string[]; auto?: boolean }>;
  groups: Array<{ name: string; note?: string; apis: string[] }>;
  apis: StoryApi[];
  tables: StoryTable[];
  deploy: { migrations: string[]; env: Array<{ name: string; default?: string; file: string; line: number }> };
  unitTip?: string;
  /** Existing APIs whose only changed stops are functions shared by 3 or more APIs (`via`, their names): one
   * change seen many times. The PR block lists each as one line; the page folds them, last. */
  throughShared?: Array<{ via: string[]; apis: string[] }>;
}

export interface PrSummary {
  version: 1;
  status: "checked" | "draft";
  head: string;
  base: string;
  repoId: string;
  /** Checked only: when Claude saved its review (ISO). */
  checkedAt?: string;
  /** Checked only: Claude's 1–2 sentences. */
  whatItDoes?: string;
  whereItMatters: SummaryWhere[];
  /** 0.7 §1: the journeys this PR touches, new first (at most 8; `more.journeys` counts the rest). Absent when the
   * review.json predates 0.7 — then Where it matters is shown instead. */
  journeys?: SummaryJourney[];
  writes: SummaryWrite[];
  /** 0.6: detected writes that happen only in other repos further along the chains (another service the changed
   * code calls), by repo — left out of `writes`, which keeps the PR's own repo. Absent when there are none. */
  furtherAlong?: Array<{ repo: string; names: string[] }>;
  readsOnly: string[];
  /** Detected risks first, then the ones Claude added. */
  beforeDeploying: SummaryRisk[];
  /** Detected (changed) functions first — the ones Claude noted first, in its order — then the ones Claude added. */
  codeToCheck: SummaryCode[];
  notes?: string[];
  /** 0.7 §4: the PR's story (absent when the review.json predates it). */
  story?: SummaryStory;
  /** How many were left out of each list by SUMMARY_LIMITS ("+N more"); the `added` ones count Claude's additions,
   * capped on their own so no number of them can push a detected item out of sight. `apis`: entry points beyond the
   * story's cap of 40. */
  more: { whereItMatters: number; journeys?: number; apis?: number; writes: number; readsOnly: number; beforeDeploying: number; beforeDeployingAdded: number; codeToCheck: number; codeToCheckAdded: number };
}

/** A finite, non-negative whole number (never a raw field of an unvalidated Review). */
function safeCount(n: unknown): number {
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

/** Whether `checked` is Claude's review of exactly this review's diff (same head, base and repo). */
export function checksThis(review: Review, checked: SavedPrReview | null | undefined): checked is SavedPrReview {
  return !!checked && checked.head === review.head && checked.base === review.base && checked.repoId === review.repoId;
}

/** name → Claude's notes on it, for the entries that name it (a name with no note still gets an empty list). */
function notesBy<T>(items: readonly T[] | undefined, key: (t: T) => string | undefined, note: (t: T) => string | undefined): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const it of items ?? []) {
    const k = key(it);
    if (k === undefined) continue;
    const list = out.get(k) ?? [];
    const n = note(it);
    if (typeof n === "string" && n !== "") list.push(n);
    out.set(k, list);
  }
  return out;
}

const cap = <T>(items: T[], max: number): { shown: T[]; more: number } => ({ shown: items.slice(0, max), more: Math.max(0, items.length - max) });

const changeOf = (n: ReviewNodeChange): SummaryCode["change"] => (n.before === null ? "new" : n.after === null ? "deleted" : "changed");

function whereItMatters(review: Review, c: SavedPrReview | undefined): SummaryWhere[] {
  // Where it matters is a judgement ranking: Claude's list replaces the draft's when given.
  if (c?.whereItMatters !== undefined) return c.whereItMatters.map((w) => ({ name: String(w.name), ...(typeof w.why === "string" && w.why !== "" ? { why: w.why } : {}) }));
  return review.entries.map((e) => ({
    name: String(e.label),
    kind: e.kind,
    ...(typeof e.journey === "string" ? { journey: e.journey } : {}),
    repo: String(e.repo),
  }));
}

/** The detected writes made only in repos other than the PR's own (`review.repoId`; never in whole-workspace
 * mode), by repo: read from the touched chains' write stops. */
function writesElsewhere(review: Review): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const own = review.repoId ?? "";
  if (own === "") return out;
  const stops = Object.values(review.chainStops ?? {}).flatMap((list) => (Array.isArray(list) ? list : []));
  for (const name of review.writes.map(String)) {
    // A write stop's label is "<name> (<op>)" (review/build.ts stopLabel).
    const repos = new Set(stops.filter((s) => isWrite(s) && String(s.label) === `${name} (${String(s.op)})`).map((s) => String(s.repo)));
    if (repos.size === 0 || repos.has(own)) continue;
    for (const r of repos) out.set(r, [...(out.get(r) ?? []), name]);
  }
  return out;
}

function writes(review: Review, c: SavedPrReview | undefined): { writes: SummaryWrite[]; added: Set<string>; further: Array<{ repo: string; names: string[] }> } {
  const notes = notesBy(c?.writes, (w) => String(w.name), (w) => w.note);
  const detected = new Set(review.writes);
  // Further along: only another service writes it (and Claude said nothing about it here).
  const elsewhere = writesElsewhere(review);
  const away = new Set([...elsewhere.values()].flat().filter((n) => (notes.get(n) ?? []).length === 0));
  const further = [...elsewhere.entries()].sort(([a], [b]) => compare(a, b))
    .map(([repo, names]) => ({ repo, names: names.filter((n) => away.has(n)).sort(compare) })).filter((x) => x.names.length > 0);
  const items: SummaryWrite[] = review.writes.filter((n) => !away.has(String(n)))
    .map((n) => ({ name: String(n), detected: true, notes: notes.get(n) ?? [] }));
  const added = [...notes.keys()].filter((n) => !detected.has(n));
  items.push(...added.map((n) => ({ name: n, detected: false, notes: notes.get(n) ?? [] })));
  return { writes: items, added: new Set(added), further };
}

function risks(review: Review, c: SavedPrReview | undefined): { detected: SummaryRisk[]; added: SummaryRisk[] } {
  const notes = notesBy(c?.beforeDeploying, (r) => r.file, (r) => r.note);
  const riskFiles = new Set(review.risks.map((r) => String(r.file)));
  const detected = review.risks.map((r) => ({
    file: String(r.file),
    kind: r.kind,
    ...(typeof r.detail === "string" && r.detail !== "" ? { detail: r.detail } : {}),
    detected: true,
    notes: notes.get(String(r.file)) ?? [],
  }));
  const added = (c?.beforeDeploying ?? [])
    .filter((r) => r.file === undefined || !riskFiles.has(r.file))
    .map((r) => ({ ...(r.file !== undefined ? { file: r.file } : {}), detected: false, notes: [r.note] }));
  return { detected, added };
}

function code(review: Review, c: SavedPrReview | undefined): { detected: SummaryCode[]; added: SummaryCode[] } {
  const notes = notesBy(c?.codeToCheck, (x) => String(x.name), (x) => x.note);
  const order = [...notes.keys()];
  const rank = (n: ReviewNodeChange): number => {
    const i = order.indexOf(String(n.symbol));
    return i === -1 ? order.length : i;
  };
  // The changed functions as the draft orders them (codeToCheckOrder: changed on a chain, other changed, new,
  // deleted; biggest first), the ones Claude noted moved to the front in its order.
  const sorted = codeToCheckOrder(review);
  const noted = sorted.filter((n) => rank(n) < order.length).sort((a, b) => rank(a) - rank(b));
  const rest = sorted.filter((n) => rank(n) === order.length);
  const detected = [...noted, ...rest].map((n) => ({
    name: String(n.symbol),
    detected: true,
    change: changeOf(n),
    added: safeCount(n.added),
    removed: safeCount(n.removed),
    file: `${n.repo}/${n.file}`,
    ref: String(n.ref),
    notes: notes.get(String(n.symbol)) ?? [],
  }));
  const symbols = new Set(review.nodes.map((n) => String(n.symbol)));
  const added = order.filter((n) => !symbols.has(n)).map((n) => ({ name: n, detected: false, notes: notes.get(n) ?? [] }));
  return { detected, added };
}

/** The review's journeys, with Claude's names and stop notes (checked only) beside codeloom's. */
function journeysOf(review: Review, c: SavedPrReview | undefined): SummaryJourney[] | undefined {
  if (!Array.isArray(review.prJourneys)) return undefined;
  const names = c?.journeyNames ?? {};
  const notes = c?.stopNotes ?? {};
  return review.prJourneys.map((j) => ({
    ...j,
    ...(Object.hasOwn(names, j.id) ? { claudeName: String(names[j.id]) } : {}),
    stops: j.stops.map((st) => (Object.hasOwn(notes, st.id) ? { ...st, claudeNote: String(notes[st.id]) } : { ...st })),
  }));
}

// ---- 0.7 §4: the story -------------------------------------------------------------------------------------------

/** Money columns written in their smallest unit. */
const UNIT_SUFFIX = /_(cents|paise|c|p)$/;

const refOf = (s: PrJourneyStop): StoryRef => ({ repo: String(s.repo), file: String(s.file), line: safeCount(s.line), fn: String(s.fn), ref: String(s.ref) });

/** An API's title without Claude: its method and path, queue or page path. */
export function apiFactTitle(a: Pick<PrApi, "kind" | "method" | "path" | "queue">): string {
  if (a.kind === "route") return `${a.method ?? ""} ${a.path ?? ""}`.trim();
  return String(a.queue ?? a.path ?? "");
}

/** The folded step of the shared checks (middleware stops the steps do not cite), or none. */
function sharedChecks(stops: PrJourneyStop[], cited: ReadonlySet<string>): StoryApi["steps"] {
  const mw = stops.filter((st) => st.kind === "middleware" && !cited.has(st.id));
  if (mw.length === 0) return [];
  return [{ n: null, text: `Shared checks: ${[...new Set(mw.map((m) => String(m.fn)))].join(", ")}`, refs: mw.map(refOf) }];
}

function storyApi(a: PrApi, page: NonNullable<Story["apis"]>[string] | undefined, columnsOf: (t: string) => Map<string, { type?: string }> | null): StoryApi {
  const byId = new Map(a.stops.map((st) => [st.id, st]));
  // A changed API: each step that runs changed or new code is marked (a new API is new throughout).
  const markOf = (stops: PrJourneyStop[]): { mark?: "new" | "changed" } => {
    if (a.isNew) return {};
    if (stops.some((st) => st.mark === "changed")) return { mark: "changed" };
    if (stops.some((st) => st.mark === "new")) return { mark: "new" };
    return {};
  };
  let steps: StoryApi["steps"];
  if (page) {
    const cited = new Set(page.steps.flatMap((st) => st.stops));
    let n = 0;
    steps = [
      ...sharedChecks(a.stops, cited),
      ...page.steps.map((st) => {
        const cited = st.stops.map((id) => byId.get(id)).filter((x): x is PrJourneyStop => x !== undefined);
        return { n: ++n, text: st.text, ...(st.data !== undefined ? { data: st.data } : {}), refs: cited.map(refOf), ...markOf(cited) };
      }),
    ];
  } else {
    let n = 0;
    steps = [...sharedChecks(a.stops, new Set()), ...a.stops.filter((st) => st.kind !== "middleware").map((st) => ({ n: ++n, text: String(st.note), refs: [refOf(st)], ...markOf([st]) }))];
  }
  const field = (table: string, name: string) => {
    const cols = columnsOf(table);
    const type = cols?.get(name)?.type;
    return { name, ...(type !== undefined ? { type } : {}), checked: cols !== null && cols.has(name) };
  };
  const described = new Set((page?.db ?? []).map((d) => bareTable(d.table)));
  const db: StoryApi["db"] = [
    ...(page?.db ?? []).map((d) => ({ table: d.table, op: d.op, fields: d.fields.map((f) => ({ ...field(d.table, f.name), example: f.example, meaning: f.meaning })), described: true as const })),
    ...a.tables.filter((t) => !described.has(bareTable(t.table))).map((t) => ({ table: t.table, op: t.ops.join(", "), fields: t.columns.map((c) => field(t.table, c)) })),
  ];
  return {
    id: a.id,
    kind: a.kind,
    ...(a.method !== undefined ? { method: a.method } : {}),
    ...(a.path !== undefined ? { path: a.path } : {}),
    ...(a.queue !== undefined ? { queue: a.queue } : {}),
    isNew: a.isNew,
    title: page?.title ?? apiFactTitle(a),
    ...(page?.who !== undefined ? { who: page.who } : {}),
    ...(!a.isNew && page?.changed !== undefined ? { changed: page.changed } : {}),
    ...(page?.example !== undefined ? { example: page.example } : {}),
    steps,
    db,
    ...(page?.reply !== undefined ? { reply: page.reply } : {}),
    errors: page?.errors ?? a.errorCodes.map((code) => ({ code, meaning: "" })),
  };
}

/** The APIs a change reaches through a shared function: 3 or more APIs pass through it. */
/** The page already labels this line "Before this PR:" — drop the label if Claude wrote it too. */
export const stripBeforeLabel = (t: string): string => t.replace(/^\s*before (?:this|the) pr\s*[:\-—–]\s*/i, "").trim();

const SHARED_BY = 3;

/** The existing (not new) APIs whose every changed or new stop is a function at least SHARED_BY APIs pass through,
 * grouped by those functions (biggest group first). */
export function throughSharedOf(apis: readonly PrApi[]): NonNullable<SummaryStory["throughShared"]> {
  const users = new Map<string, Set<string>>();
  for (const a of apis) for (const st of a.stops) if (st.mark !== null) users.set(String(st.ref), (users.get(String(st.ref)) ?? new Set()).add(a.id));
  const groups = new Map<string, { via: string[]; apis: string[] }>();
  for (const a of apis) {
    if (a.isNew) continue;
    const changed = a.stops.filter((st) => st.mark !== null);
    if (changed.length === 0 || !changed.every((st) => (users.get(String(st.ref))?.size ?? 0) >= SHARED_BY)) continue;
    const via = [...new Set(changed.map((st) => String(st.fn)))].sort(compare);
    const key = via.join("\u0000");
    const g = groups.get(key) ?? { via, apis: [] };
    g.apis.push(a.id);
    groups.set(key, g);
  }
  return [...groups.values()].sort((x, y) => y.apis.length - x.apis.length || compare(x.via.join(), y.via.join()));
}

/** 0.7 §4: the story of `review`: its facts (§2c), with Claude's words (§3) when `c` saved a story for this head. */
export function buildStory(review: Review, c: SavedPrReview | undefined): SummaryStory | undefined {
  if (!Array.isArray(review.apis)) return undefined;
  const st = c?.story;
  const tables = review.prTables ?? [];
  const colMaps = new Map(tables.map((t) => [bareTable(t.name), t.columns === null ? null : new Map(t.columns.map((col) => [col.name, col]))]));
  const columnsOf = (t: string) => colMaps.get(bareTable(t)) ?? null;
  const shared = throughSharedOf(review.apis);
  const apis = review.apis.map((a) => storyApi(a, st?.apis !== undefined && Object.hasOwn(st.apis, a.id) ? st.apis[a.id] : undefined, columnsOf));
  // Without Claude's groups: by handler file, in API order.
  let groups: SummaryStory["groups"];
  if (st?.groups !== undefined) groups = st.groups.map((g) => ({ name: g.name, ...(g.note !== undefined ? { note: g.note } : {}), apis: g.apis }));
  else {
    // the APIs changed only through a shared function: a group of their own each, last
    const quiet = new Set(shared.flatMap((g) => g.apis));
    const byFile = new Map<string, string[]>();
    for (const a of review.apis) if (!quiet.has(a.id)) byFile.set(String(a.file), [...(byFile.get(String(a.file)) ?? []), a.id]);
    groups = [...byFile.entries()].map(([name, ids]) => ({ name, apis: ids }));
    groups.push(...shared.map((g) => ({ name: `Changed only through ${g.via.join(", ")}`, apis: g.apis })));
  }
  const labels = new Map((review.sources ?? []).map((x) => [x.id, x.label]));
  const meanings = st?.tables ?? {};
  const unit = new Set<string>();
  for (const t of tables) for (const col of t.columns ?? []) {
    const m = UNIT_SUFFIX.exec(col.name);
    if (m) unit.add(`_${m[1]}`);
  }
  const deploy = review.deploy ?? { migrations: [], env: [] };
  return {
    checked: st !== undefined,
    // Claude's title for people, else the PR's own (its description's title, else the first commit's subject).
    ...(st?.title !== undefined && st.title.trim() !== ""
      ? { title: st.title }
      : typeof review.prTitle === "string" && review.prTitle !== ""
        ? { title: review.prTitle }
        : {}),
    ...(typeof review.prNumber === "number" ? { number: review.prNumber } : {}),
    ...(st?.problem !== undefined ? { problem: { text: st.problem.text, from: st.problem.from.map((id) => ({ id, label: labels.get(id) ?? id })) } } : {}),
    ...(st?.does !== undefined ? { does: st.does } : {}),
    ...(st?.journey !== undefined
      ? {
          journey: st.journey.map((j) => ({
            who: j.who, what: j.what, happens: j.happens,
            ...(j.before !== undefined && stripBeforeLabel(j.before) !== "" ? { before: stripBeforeLabel(j.before) } : {}),
            apis: j.apis,
            ...(j.auto !== undefined ? { auto: j.auto } : {}),
          })),
        }
      : {}),
    groups,
    apis,
    tables: tables.map((t) => {
      const mine = Object.hasOwn(meanings, t.name) ? meanings[t.name] : undefined;
      const fieldMeaning = (n: string): string | undefined => (mine !== undefined && Object.hasOwn(mine.fields, n) ? mine.fields[n] : undefined);
      return {
        name: t.name,
        isNew: t.isNew,
        ...(t.altered === true && !t.isNew ? { altered: true as const } : {}),
        ...(mine !== undefined ? { about: mine.about } : {}),
        ...(t.file !== undefined ? { file: t.file } : {}),
        ...(t.line !== undefined ? { line: t.line } : {}),
        usedBy: t.usedBy,
        columns:
          t.columns === null
            ? null
            : t.columns.map((col) => ({
                name: col.name,
                ...(col.type !== undefined ? { type: col.type } : {}),
                ...(col.generated === true ? { generated: true } : {}),
                ...(fieldMeaning(col.name) !== undefined ? { meaning: fieldMeaning(col.name)! } : {}),
              })),
      };
    }),
    deploy: { migrations: deploy.migrations.map((m) => m.file), env: deploy.env },
    ...(shared.length > 0 ? { throughShared: shared } : {}),
    ...(unit.size > 0 ? { unitTip: `Money columns ending in ${[...unit].sort(compare).join(", ")} hold amounts in the smallest unit (cents or paise): 129900 means 1,299.00.` } : {}),
  };
}

/** The checked summary's What it does: Claude's, else its story's bullets (clipped to the limit). */
function whatItDoesOf(c: SavedPrReview): string {
  if (typeof c.whatItDoes === "string") return c.whatItDoes;
  const text = (c.story?.does ?? c.story?.problem?.text ?? ["Claude wrote the story of this PR."]).join(" ");
  return text.length > PR_REVIEW_LIMITS.whatItDoes ? `${text.slice(0, PR_REVIEW_LIMITS.whatItDoes - 1)}…` : text;
}

/** The PR summary for `review`: the draft (detected facts only), or — when `checked` is Claude's saved review of
 * this very diff (same head, base and repo; anything else is ignored) — the checked summary: Claude's What it does
 * and Where it matters, its notes beside the detected writes, risks and changed functions, its additions after
 * them, and its notes. Lists are capped (SUMMARY_LIMITS), the rest counted in `more`. Pure and deterministic. */
export function buildPrSummary(review: Review, checked?: SavedPrReview | null): PrSummary {
  const c = checksThis(review, checked) ? checked : undefined;
  const where = cap(whereItMatters(review, c), SUMMARY_LIMITS.whereItMatters);
  const w = writes(review, c);
  const wr = cap(w.writes, SUMMARY_LIMITS.writes);
  const reads = cap(
    review.readsOnly.map(String).filter((r) => !w.added.has(r)),
    SUMMARY_LIMITS.readsOnly,
  );
  const r = risks(review, c);
  const rd = cap(r.detected, SUMMARY_LIMITS.beforeDeploying);
  const ra = cap(r.added, SUMMARY_LIMITS.beforeDeploying);
  const k = code(review, c);
  const kd = cap(k.detected, SUMMARY_LIMITS.codeToCheck);
  const ka = cap(k.added, SUMMARY_LIMITS.codeToCheck);
  const journeys = journeysOf(review, c);
  const story = buildStory(review, c);
  return {
    version: 1,
    status: c ? "checked" : "draft",
    head: review.head,
    base: review.base,
    repoId: review.repoId ?? "",
    ...(c ? { checkedAt: c.savedAt, whatItDoes: whatItDoesOf(c) } : {}),
    whereItMatters: where.shown,
    ...(journeys !== undefined ? { journeys } : {}),
    writes: wr.shown,
    ...(w.further.length > 0 ? { furtherAlong: w.further } : {}),
    readsOnly: reads.shown,
    beforeDeploying: [...rd.shown, ...ra.shown],
    codeToCheck: [...kd.shown, ...ka.shown],
    ...(c?.notes && c.notes.length > 0 ? { notes: c.notes.slice(0, SUMMARY_LIMITS.notes).map(String) } : {}),
    ...(story !== undefined ? { story } : {}),
    more: {
      whereItMatters: where.more,
      ...(journeys !== undefined ? { journeys: safeCount(review.prJourneysMore) } : {}),
      ...(story !== undefined ? { apis: safeCount(review.apisMore) } : {}),
      writes: wr.more,
      readsOnly: reads.more,
      beforeDeploying: rd.more,
      beforeDeployingAdded: ra.more,
      codeToCheck: kd.more,
      codeToCheckAdded: ka.more,
    },
  };
}

// ---- the hosted snapshot's trust check ------------------------------------------------------------------------

const L = PR_REVIEW_LIMITS;
/** A name or file codeloom detected or Claude used. No control-character rule here: a real changed file may be named
 * with a newline, and these are only ever matched against review.json's facts below and rendered as text — the
 * control-character rule is for Claude's own text (`text()`). */
const name = z.string().min(1).max(2000);
const count = z.number().int().nonnegative();
/** Claude's notes beside one item: at most one per save_pr_review entry naming it. */
const itemNotes = z.array(text(L.line)).max(L.writes);
const HEAD = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const journeyStop = z
  .object({
    id: name,
    repo: name,
    file: name,
    line: count,
    fn: name,
    kind: name,
    note: z.string().max(2000),
    mark: z.enum(["new", "changed"]).nullable(),
    guess: z.boolean(),
    ref: name,
    folded: z.literal(true).optional(),
    skipped: count.optional(),
    claudeNote: stopNoteText.optional(),
  })
  .strict();
const journey = z
  .object({
    id: name,
    name,
    isNew: z.boolean(),
    repoSpan: z.array(name).max(50),
    stops: z.array(journeyStop).max(15),
    claudeName: text(L.journeyName).optional(),
  })
  .strict();

/** Text Claude wrote for the story (§3 caps; one line), or a fact. */
const storyLine = (max: number) => z.string().max(max).refine((v) => !CONTROL.test(v));
/** A request or reply example: newlines and tabs allowed. */
const storyBlock = (max: number) => z.string().max(max).refine((v) => !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(v));
const storyRef = z.object({ repo: name, file: name, line: count, fn: name, ref: name }).strict();
const storyApiSchema = z
  .object({
    id: name,
    kind: z.enum(["route", "consumer", "page"]),
    method: name.optional(),
    path: name.optional(),
    queue: name.optional(),
    isNew: z.boolean(),
    title: storyLine(2000),
    who: storyLine(400).optional(),
    changed: storyLine(600).optional(),
    example: z.object({ request: storyBlock(4000), note: storyLine(400).optional() }).strict().optional(),
    steps: z.array(z.object({ n: count.nullable(), text: storyLine(2000), data: storyLine(200).optional(), refs: z.array(storyRef).max(16), mark: z.enum(["new", "changed"]).optional() }).strict()).max(20),
    db: z
      .array(
        z.object({
          table: name,
          op: storyLine(60),
          fields: z.array(z.object({ name, type: name.optional(), example: storyLine(300).optional(), meaning: storyLine(400).optional(), checked: z.boolean() }).strict()).max(500),
          described: z.literal(true).optional(),
        }).strict(),
      )
      .max(250),
    reply: z.object({ example: storyBlock(4000).optional(), text: storyLine(400).optional() }).strict().optional(),
    errors: z.array(z.object({ code: name, meaning: storyLine(400) }).strict()).max(500),
  })
  .strict();
const storySchema = z
  .object({
    checked: z.boolean(),
    title: storyLine(300).optional(),
    number: z.number().int().positive().optional(),
    problem: z.object({ text: z.array(storyLine(800)).max(10), from: z.array(z.object({ id: name, label: name }).strict()).max(20) }).strict().optional(),
    does: z.array(storyLine(400)).max(10).optional(),
    journey: z
      .array(
        z.object({ who: storyLine(200), what: storyLine(300), happens: storyLine(800), before: storyLine(800).optional(), apis: z.array(name).max(60), auto: z.boolean().optional() }).strict(),
      )
      .max(20)
      .optional(),
    groups: z.array(z.object({ name: storyLine(2000), note: storyLine(400).optional(), apis: z.array(name).max(60) }).strict()).max(60),
    apis: z.array(storyApiSchema).max(40),
    tables: z
      .array(
        z.object({
          name,
          isNew: z.boolean(),
          altered: z.literal(true).optional(),
          about: storyLine(400).optional(),
          file: name.optional(),
          line: count.optional(),
          usedBy: z.array(name).max(200),
          columns: z.array(z.object({ name, type: name.optional(), generated: z.boolean().optional(), meaning: storyLine(400).optional() }).strict()).max(1000).nullable(),
        }).strict(),
      )
      .max(500),
    deploy: z.object({ migrations: z.array(name).max(500), env: z.array(z.object({ name, default: name.optional(), file: name, line: count }).strict()).max(500) }).strict(),
    unitTip: storyLine(400).optional(),
    throughShared: z.array(z.object({ via: z.array(name).max(50), apis: z.array(name).max(60) }).strict()).max(40).optional(),
  })
  .strict();

/** data/pr-summary.json's shape, held to save_pr_review's rules (lengths, no control characters) for everything
 * Claude wrote. Strict: an unknown key anywhere is refused. */
export const prSummarySchema = z
  .object({
    version: z.literal(1),
    status: z.enum(["checked", "draft"]),
    head: HEAD,
    base: HEAD,
    repoId: z.string().max(200).refine((v) => !CONTROL.test(v)),
    checkedAt: z.iso.datetime().optional(),
    whatItDoes: text(L.whatItDoes).optional(),
    whereItMatters: z
      .array(
        z
          .object({
            name,
            kind: z.enum(["route", "page", "consumer"]).optional(),
            journey: name.optional(),
            repo: name.optional(),
            why: text(L.line).optional(),
          })
          .strict(),
      )
      .max(SUMMARY_LIMITS.whereItMatters),
    journeys: z.array(journey).max(8).optional(),
    writes: z.array(z.object({ name, detected: z.boolean(), notes: itemNotes }).strict()).max(SUMMARY_LIMITS.writes),
    furtherAlong: z.array(z.object({ repo: name, names: z.array(name).max(200) }).strict()).max(50).optional(),
    readsOnly: z.array(name).max(SUMMARY_LIMITS.readsOnly),
    beforeDeploying: z
      .array(
        z
          .object({
            file: name.optional(),
            kind: z.enum(["migration", "schema", "env", "docker", "ci"]).optional(),
            detail: name.optional(),
            detected: z.boolean(),
            notes: itemNotes,
          })
          .strict(),
      )
      .max(SUMMARY_LIMITS.beforeDeploying * 2),
    codeToCheck: z
      .array(
        z
          .object({
            name,
            detected: z.boolean(),
            change: z.enum(["new", "changed", "deleted"]).optional(),
            added: count.optional(),
            removed: count.optional(),
            file: name.optional(),
            ref: name.optional(),
            notes: itemNotes,
          })
          .strict(),
      )
      .max(SUMMARY_LIMITS.codeToCheck * 2),
    notes: z.array(text(L.line)).max(SUMMARY_LIMITS.notes).optional(),
    story: storySchema.optional(),
    more: z
      .object({
        whereItMatters: count,
        journeys: count.optional(),
        apis: count.optional(),
        writes: count,
        readsOnly: count,
        beforeDeploying: count,
        beforeDeployingAdded: count,
        codeToCheck: count,
        codeToCheckAdded: count,
      })
      .strict(),
  })
  .strict()
  // Checked: Claude's date and What it does are there. Draft: nothing of Claude's is.
  .refine((s) => (s.status === "checked" ? s.checkedAt !== undefined && s.whatItDoes !== undefined : s.checkedAt === undefined && s.whatItDoes === undefined && s.notes === undefined));

/** Every journey and stop is the review's own, field for field (only Claude's name and notes are added). */
function journeysMatch(journeys: SummaryJourney[] | undefined, review: Review): boolean {
  if (journeys === undefined) return true;
  const byId = new Map((review.prJourneys ?? []).map((j) => [j.id, j]));
  return journeys.every((j) => {
    const r = byId.get(j.id);
    if (!r || r.name !== j.name || r.isNew !== j.isNew || r.stops.length !== j.stops.length) return false;
    return j.stops.every((st, i) => {
      const { claudeNote: _n, ...facts } = st;
      const mine = facts as unknown as Record<string, unknown>;
      const theirs = r.stops[i] as unknown as Record<string, unknown>;
      const keys = new Set([...Object.keys(mine), ...Object.keys(theirs)]);
      return [...keys].every((k) => mine[k] === theirs[k]);
    });
  });
}

/** The story is the review's own: its APIs, their step links, tables, deploy steps and sources (only Claude's words
 * are added). */
function storyMatches(story: SummaryStory | undefined, review: Review): boolean {
  if (story === undefined) return true;
  const apis = new Map((review.apis ?? []).map((a) => [a.id, a]));
  const tables = new Set((review.prTables ?? []).map((t) => t.name));
  const sources = new Set((review.sources ?? []).map((x) => x.id));
  const sameRef = (r: StoryRef, st: PrJourneyStop): boolean => r.repo === st.repo && r.file === st.file && r.line === st.line && r.fn === st.fn && r.ref === st.ref;
  const deploy = review.deploy ?? { migrations: [], env: [] };
  return (
    story.apis.length === apis.size &&
    story.apis.every((a) => {
      const r = apis.get(a.id);
      return (
        r !== undefined &&
        r.isNew === a.isNew &&
        r.kind === a.kind &&
        a.steps.every((st) => st.refs.every((ref) => r.stops.some((x) => sameRef(ref, x)))) &&
        // a step's Changed / New mark is a fact: one of its stops has it
        a.steps.every((st) => st.mark === undefined || (!r.isNew && st.refs.some((ref) => r.stops.some((x) => sameRef(ref, x) && x.mark === st.mark))))
      );
    }) &&
    [...story.groups.flatMap((g) => g.apis), ...(story.journey ?? []).flatMap((j) => j.apis)].every((id) => apis.has(id)) &&
    JSON.stringify(story.throughShared ?? []) === JSON.stringify(throughSharedOf(review.apis ?? [])) &&
    story.tables.every((t) => tables.has(t.name) && t.usedBy.every((id) => apis.has(id))) &&
    (story.problem?.from ?? []).every((x) => sources.has(x.id)) &&
    (story.number === undefined || story.number === review.prNumber) &&
    JSON.stringify(story.deploy) === JSON.stringify({ migrations: deploy.migrations.map((m) => m.file), env: deploy.env })
  );
}

export type CheckedSummary = { ok: true; summary: PrSummary } | { ok: false; why: "shape" | "names" };

/** Whether `raw` (an untrusted data/pr-summary.json) is a PR summary of `review` (the artifact's already-validated
 * review.json): the right shape (prSummarySchema), the same head/base/repo, and every name one of the review's
 * facts — functions, routes/pages/queues, tables/queues, changed files and changed-function refs. Never throws;
 * the caller refuses with a fixed message (no artifact bytes). */
export function checkPrSummary(raw: unknown, review: Review): CheckedSummary {
  const parsed = prSummarySchema.safeParse(raw);
  if (!parsed.success) return { ok: false, why: "shape" };
  const s = parsed.data as PrSummary;
  const f = reviewFacts(review);
  const among = (n: string | undefined, ...sets: Array<Set<string>>): boolean => n === undefined || sets.some((set) => set.has(n));
  const refs = new Set(review.nodes.map((n) => String(n.ref)));
  const ok =
    s.head === review.head &&
    s.base === review.base &&
    s.repoId === (review.repoId ?? "") &&
    s.whereItMatters.every((w) => among(w.name, f.routes, f.pages, f.queues) && among(w.journey, f.journeys)) &&
    s.writes.every((w) => among(w.name, f.tables, f.queues)) &&
    (s.furtherAlong ?? []).every((x) => x.names.every((n) => among(n, f.tables, f.queues))) &&
    s.readsOnly.every((n) => among(n, f.tables, f.queues)) &&
    s.beforeDeploying.every((r) => among(r.file, f.files)) &&
    s.codeToCheck.every((x) => among(x.name, f.functions) && among(x.file, f.files) && (x.ref === undefined || refs.has(x.ref))) &&
    journeysMatch(s.journeys, review) &&
    storyMatches(s.story, review);
  return ok ? { ok: true, summary: s } : { ok: false, why: "names" };
}
