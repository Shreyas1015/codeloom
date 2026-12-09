import { compare } from "../util.js";
import { git } from "../workspace/git.js";
import { loadWorkspace } from "../workspace/repos.js";
import { buildReview } from "./build.js";
import { codeToCheckOrder, fileKind } from "./paths.js";
import type { Review, ReviewEntry, ReviewNodeChange, ReviewRisk } from "./types.js";
import { repoAbsPath } from "../workspace/registry.js";

// The check packet (0.5 spec §3): everything Claude needs to check codeloom's draft of a PR, and nothing more,
// so a check costs few tokens and needs no other tool call. Built from the Review alone (no AI) plus the
// commit messages; capped at PACKET_LIMITS.chars characters of JSON, with every cut listed in `cut`.

export const PACKET_LIMITS = {
  /** The whole packet, as packetText() — the exact text inlined in the check-pr prompt (~10k tokens): the draft part
   * (draftChars) plus the 0.7 story overview (overviewChars). */
  chars: 40_000,
  /** The draft, hunks, commits, journeys and facts. */
  draftChars: 24_000,
  /** The 0.7 story overview: sources, the API list with ids, the tables, the deploy steps. */
  overviewChars: 15_500,
  /** Lines of one diff hunk. */
  hunkLines: 60,
  /** Lines of every hunk together. */
  totalHunkLines: 400,
  /** Commit subjects and bodies together. */
  commitLines: 40,
  /** Any one string (a name, a code line, a commit line): longer ones end in "…". */
  stringChars: 300,
  /** Items in any one list of the draft or the facts, before the size cap is even looked at. */
  listItems: 100,
} as const;

export interface PacketEntry {
  kind: ReviewEntry["kind"];
  /** A page's URL path, a route's "METHOD /path" or a consumed queue's name. */
  name: string;
  journey?: string;
  repo: string;
}

export interface PacketCode {
  /** The changed function's symbol, e.g. "CustomerService.create". */
  name: string;
  change: "new" | "changed" | "deleted";
  /** "<repo>/<file>". */
  file: string;
  added: number;
  removed: number;
  /** Names of the journeys it is a stop of. */
  journeys: string[];
}

export interface PacketHunk {
  /** The changed function the hunk belongs to. */
  name: string;
  file: string;
  /** "@@ -old,n +new,m @@". */
  at: string;
  /** Lines with their leading " ", "+" or "-". */
  lines: string[];
}

/** 0.7 §2: a journey the PR touches, for Claude to name and annotate. A stop's id is "<journey id>#<n>". */
export interface PacketJourney {
  id: string;
  name: string;
  isNew: boolean;
  /** "#<n> <function> (<mark>)" in call order, e.g. "#5 CustomerService.create (changed)"; marks: new, changed,
   * guess. Under size pressure only the entry and the marked stops are kept. */
  stops: string[];
}

/** 0.7 story §3: what Claude reads first — the PR's own words, its APIs (with ids for pr_api and the story) and tables
 * (for pr_table). The code of each API comes from pr_api. */
export interface PacketOverview {
  sources: Array<{ id: string; label: string; text: string }>;
  apis: Array<{
    id: string;
    kind: string;
    /** "METHOD /path", the queue, or the page's path. */
    name: string;
    isNew: boolean;
    handler: string;
    /** "<repo>/<file>:<line>". */
    at: string;
    stops: number;
    tables: string[];
    requestFields?: string[];
    errorCodes?: string[];
  }>;
  apisMore: number;
  tables: Array<{ name: string; isNew: boolean; altered: boolean; columns?: string[] | null; usedBy: string[] }>;
  deploy: { migrations: string[]; env: string[] };
}

export interface CheckPacket {
  version: 1;
  repoId: string;
  base: string;
  head: string;
  baseRef: string;
  /** The draft, as data: what codeloom's `review` prints, section by section. */
  draft: {
    whereItMatters: PacketEntry[];
    writes: string[];
    readsOnly: string[];
    beforeDeploying: Array<Pick<ReviewRisk, "kind" | "file" | "detail">>;
    codeToCheck: PacketCode[];
    alsoChanged: Array<{ file: string; kind: string; added: number; removed: number }>;
  };
  /** Only the changed hunks of each changed function, most important function first. */
  hunks: PacketHunk[];
  /** Commit subjects (and, indented by two spaces, their body lines), oldest first. */
  commits: string[];
  /** 0.7 §2: the journeys the PR touches (new first), with their stop ids — what journeyNames and stopNotes
   * may name. */
  journeys: PacketJourney[];
  /** Every name Claude may use: save_pr_review refuses any other. */
  facts: {
    functions: string[];
    routes: string[];
    pages: string[];
    queues: string[];
    tables: string[];
    files: string[];
    journeys: string[];
  };
  /** What was left out to fit the caps, one line per list, e.g. "hunks: kept 400 of 912 lines". */
  cut: string[];
  /** 0.7 story §3: absent for a review.json from before the story. */
  overview?: PacketOverview;
}

/** The packet exactly as it is inlined in the check-pr prompt and printed by `codeloom review --packet`. */
export function packetText(packet: CheckPacket): string {
  return JSON.stringify(packet);
}

const clip = (s: string): string => (s.length > PACKET_LIMITS.stringChars ? `${s.slice(0, PACKET_LIMITS.stringChars - 1)}…` : s);
const count = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0);
const changeOf = (n: ReviewNodeChange): PacketCode["change"] => (n.before === null ? "new" : n.after === null ? "deleted" : "changed");
const sortedUnique = (xs: Iterable<string>): string[] => [...new Set(xs)].sort(compare);

type FactKey = keyof CheckPacket["facts"];
type DraftKey = keyof CheckPacket["draft"];
const FACT_KEYS: FactKey[] = ["functions", "routes", "pages", "queues", "tables", "files", "journeys"];
/** The order draft lists are cut in, last resort: what codeloom detected (risks, changed functions) goes last. */
const DRAFT_CUT_ORDER: DraftKey[] = ["alsoChanged", "readsOnly", "whereItMatters", "writes", "beforeDeploying", "codeToCheck"];
/** Commit lines kept until every hunk is cut (the subjects say what the PR is for). */
const KEEP_COMMIT_LINES = 10;
/** Code lines kept before the draft's least useful lists are cut (0.7 spec §3: Claude must get the code). */
const CODE_FLOOR_LINES = 200;
/** Below this many lines each, the last functions in draft order lose their code first, so the first keep a
 * readable amount instead of every function keeping a line or two. */
const MIN_FUNCTION_LINES = 10;

/** One changed function's hunks, each already clipped to PACKET_LIMITS.hunkLines (`long`: it was longer). */
interface SourceHunks {
  name: string;
  file: string;
  hunks: Array<{ at: string; lines: string[]; long: boolean }>;
}

/** The names each fact list must keep for the draft as it stands (a draft item cut takes its names with it). */
function citedBy(draft: CheckPacket["draft"], queueNames: ReadonlySet<string>): Record<FactKey, string[]> {
  const w = draft.whereItMatters;
  return {
    functions: sortedUnique(draft.codeToCheck.map((c) => c.name)),
    routes: sortedUnique(w.filter((e) => e.kind === "route").map((e) => e.name)),
    pages: sortedUnique(w.filter((e) => e.kind === "page").map((e) => e.name)),
    queues: sortedUnique([...w.filter((e) => e.kind === "consumer").map((e) => e.name), ...draft.writes.filter((n) => queueNames.has(n))]),
    tables: sortedUnique([...draft.writes.filter((n) => !queueNames.has(n)), ...draft.readsOnly]),
    files: sortedUnique([...draft.beforeDeploying.map((r) => r.file), ...draft.codeToCheck.map((c) => c.file), ...draft.alsoChanged.map((f) => f.file)]),
    journeys: sortedUnique([...w.flatMap((e) => (e.journey !== undefined ? [e.journey] : [])), ...draft.codeToCheck.flatMap((c) => c.journeys)]),
  };
}

/** Lines per function when each of the first `k` functions may keep at most `cap` lines (in hunk order) and the
 * rest none, plus `extra.get(name)` more for the functions given leftover budget. */
function hunksAt(source: SourceHunks[], k: number, cap: number, extra: ReadonlyMap<string, number> = new Map()): { hunks: PacketHunk[]; longIncluded: number } {
  const hunks: PacketHunk[] = [];
  let longIncluded = 0;
  for (const [i, f] of source.entries()) {
    let room = (i < k ? cap : 0) + (extra.get(f.name) ?? 0);
    for (const h of f.hunks) {
      if (room <= 0) break;
      const lines = h.lines.slice(0, room);
      room -= lines.length;
      if (h.long) longIncluded++;
      hunks.push({ name: f.name, file: f.file, at: h.at, lines });
    }
  }
  return { hunks, longIncluded };
}

const ownLines = (f: SourceHunks): number => f.hunks.reduce((m, h) => m + h.lines.length, 0);
const totalLines = (source: SourceHunks[], cap: number): number => source.reduce((n, f) => n + Math.min(cap, ownLines(f)), 0);

/** The largest n in [0, max] with fits(n), given fits(0) is the fallback (binary search). */
function largest(max: number, fits: (n: number) => boolean): number {
  let lo = 0;
  let hi = max;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid)) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** How `budget` code lines are shared out (functions in draft order): an even per-function cap over the first `k`
 * functions, the rest keeping none. Every function while the even cap leaves each at least MIN_FUNCTION_LINES (or
 * all of its code); below that, the fewest functions are dropped from the end so it does. */
function share(source: SourceHunks[], budget: number): { k: number; cap: number } {
  if (source.length === 0 || budget <= 0) return { k: 0, cap: 0 };
  const most = source.reduce((m, f) => Math.max(m, ownLines(f)), 0);
  const capFor = (k: number): number => largest(most, (cap) => totalLines(source.slice(0, k), cap) <= budget);
  const readable = (k: number): boolean => {
    const cap = capFor(k);
    return cap >= MIN_FUNCTION_LINES || source.slice(0, k).every((f) => ownLines(f) <= cap);
  };
  const k = 1 + largest(source.length - 1, (j) => readable(j + 1));
  return { k, cap: capFor(k) };
}

/** The first `n` commit lines, subjects first: every subject (oldest first) before any body line, then body lines
 * in order; the lines keep their order. */
function commitsWithin(lines: string[], n: number): string[] {
  if (n >= lines.length) return lines;
  const isSubject = (l: string): boolean => !l.startsWith("  ");
  let subjects = Math.min(n, lines.filter(isSubject).length);
  let bodies = n - subjects;
  return lines.filter((l) => (isSubject(l) ? subjects-- > 0 : bodies-- > 0));
}

/** Every name the Review offers, by kind (before any cap): the changed functions and the function/handler stops of
 * the touched chains (never one in a test or docs file), entry routes/pages/queues, tables and queues, changed files
 * and journey names — plus the (clipped) queue names, which never count as tables. */
function factPool(review: Review): { everything: Record<FactKey, string[]>; queueNames: Set<string> } {
  const nodes = codeToCheckOrder(review);
  const stops = Object.keys(review.chainStops)
    .filter((id) => Object.hasOwn(review.chainStops, id))
    .flatMap((id) => review.chainStops[id]!);
  const stopNames = (pred: (kind: string | undefined, lane: string) => boolean): string[] =>
    stops.filter((s) => pred(s.kind, s.lane)).map((s) => String(s.label).replace(/ \((?:read|insert|update|delete|upsert|publish|consume)\)$/, ""));
  const queueNames = new Set([...review.queues, ...stopNames((_k, lane) => lane === "queue")].map(clip));
  // A function/handler stop in a test or docs file (paths.ts fileKind) is never an uncited fact either
  // (0.5 acceptance fix): review.nodes already excludes it, so only a chain stop could still sneak it in.
  const nonTestDocsFunctionStops = stops
    .filter((s) => (s.kind === "function" || s.kind === "handler") && !(s.file !== undefined && (fileKind(s.file) === "tests" || fileKind(s.file) === "docs")))
    .map((s) => String(s.label).replace(/ \((?:read|insert|update|delete|upsert|publish|consume)\)$/, ""));
  const everything: Record<FactKey, string[]> = {
    functions: [...nodes.map((n) => n.symbol), ...nonTestDocsFunctionStops],
    routes: [...review.entries.filter((e) => e.kind === "route").map((e) => e.label), ...stopNames((k) => k === "route")],
    pages: [...review.entries.filter((e) => e.kind === "page").map((e) => e.label), ...stopNames((k) => k === "page")],
    queues: [...review.queues, ...review.entries.filter((e) => e.kind === "consumer").map((e) => e.label), ...stopNames((_k, lane) => lane === "queue")],
    tables: [...review.writes, ...review.readsOnly, ...review.tables, ...stopNames((_k, lane) => lane === "db")].filter((n) => !queueNames.has(clip(n))),
    files: [...review.risks.map((r) => r.file), ...review.files.map((f) => `${f.repo}/${f.file}`)],
    journeys: review.journeys.map((j) => j.name),
  };
  return { everything, queueNames };
}

/** Every name a Review offers, by kind — what a check packet's facts are drawn from (before the packet's caps). Each
 * name as the Review has it and, when longer than PACKET_LIMITS.stringChars, also as the packet clips it (the form
 * Claude saw). The hosted snapshot checks data/pr-summary.json's names against these. */
export function reviewFacts(review: Review): Record<FactKey, Set<string>> {
  const { everything } = factPool(review);
  return Object.fromEntries(FACT_KEYS.map((k) => [k, new Set(everything[k].flatMap((n) => [String(n), clip(String(n))]))])) as Record<FactKey, Set<string>>;
}

/** The packet for an already-built Review and its commit lines (oldest first). Pure: no git, no files.
 * Caps first (each hunk ≤ 60 lines, ≤ 400 hunk lines shared evenly between the changed and new functions — see
 * share() — ≤ 40 commit lines, subjects first, ≤ 300 characters a string, ≤ 100 items a list — never below what the
 * draft cites); then, while the JSON is over 24,000 characters, cuts in this order: fact names the draft does not
 * cite; commit lines beyond the first 10; the code, evenly, down to 200 lines; Also changed and Reads only; the
 * functions at the end of Code to check that keep no code; the rest of the code; the remaining commit lines; then
 * draft items — each with its facts — risks and changed functions last. So the code and the commit subjects
 * survive a long draft (0.7 spec §3). A fact the draft cites is never cut while the draft still cites it. Every
 * cut is listed in `cut`. */
export function packetFromReview(review: Review, commitLinesIn: string[]): CheckPacket {
  const journeyName = new Map(review.journeys.map((j) => [j.id, j.name]));
  const nodes = codeToCheckOrder(review); // as the draft lists them
  const L = PACKET_LIMITS.listItems;

  const fullDraft: CheckPacket["draft"] = {
    whereItMatters: review.entries.slice(0, L).map((e) => ({
      kind: e.kind,
      name: clip(String(e.label)),
      ...(typeof e.journey === "string" ? { journey: clip(e.journey) } : {}),
      repo: clip(String(e.repo)),
    })),
    writes: review.writes.slice(0, L).map(clip),
    readsOnly: review.readsOnly.slice(0, L).map(clip),
    beforeDeploying: review.risks.slice(0, L).map((r) => ({
      kind: r.kind,
      file: clip(String(r.file)),
      ...(typeof r.detail === "string" && r.detail !== "" ? { detail: clip(r.detail) } : {}),
    })),
    codeToCheck: nodes.slice(0, L).map((n) => ({
      name: clip(n.symbol),
      change: changeOf(n),
      file: clip(`${n.repo}/${n.file}`),
      added: count(n.added),
      removed: count(n.removed),
      journeys: n.journeys.map((id) => journeyName.get(id)).filter((x): x is string => x !== undefined).map(clip),
    })),
    alsoChanged: review.files
      .filter((f) => !f.onChain)
      .slice(0, L)
      .map((f) => ({ file: clip(`${f.repo}/${f.file}`), kind: fileKind(String(f.file)), added: count(f.added), removed: count(f.removed) })),
  };
  const draftTotal: Record<DraftKey, number> = {
    whereItMatters: review.entries.length,
    writes: review.writes.length,
    readsOnly: review.readsOnly.length,
    beforeDeploying: review.risks.length,
    codeToCheck: nodes.length,
    alsoChanged: review.files.filter((f) => !f.onChain).length,
  };
  const draftKept = Object.fromEntries(DRAFT_CUT_ORDER.map((k) => [k, (fullDraft[k] as unknown[]).length])) as Record<DraftKey, number>;
  const draftNow = (): CheckPacket["draft"] =>
    Object.fromEntries(DRAFT_CUT_ORDER.map((k) => [k, (fullDraft[k] as unknown[]).slice(0, draftKept[k])])) as unknown as CheckPacket["draft"];

  // Facts: the names the (full) draft cites, then every other name on the touched chains (the "uncited" pool).
  const { everything, queueNames } = factPool(review);
  const cited0 = citedBy(fullDraft, queueNames);
  const uncited = {} as Record<FactKey, string[]>;
  const uncitedKept = {} as Record<FactKey, number>;
  const factTotal = {} as Record<FactKey, number>;
  for (const k of FACT_KEYS) {
    const all = sortedUnique(everything[k].map((x) => clip(String(x))));
    const cited = new Set(cited0[k]);
    uncited[k] = all.filter((x) => !cited.has(x));
    factTotal[k] = sortedUnique([...all, ...cited0[k]]).length;
    uncitedKept[k] = Math.min(uncited[k].length, Math.max(0, L - cited0[k].length));
  }

  // Code: each hunk ≤ 60 lines; then at most 400 lines in all, shared out by share().
  const source: SourceHunks[] = nodes.slice(0, L).map((n) => ({
    name: clip(n.symbol),
    file: clip(`${n.repo}/${n.file}`),
    hunks: n.hunks.map((h) => ({
      at: `@@ -${count(h.oldStart)},${count(h.oldLines)} +${count(h.newStart)},${count(h.newLines)} @@`,
      lines: h.lines.slice(0, PACKET_LIMITS.hunkLines).map((l) => clip(String(l))),
      long: h.lines.length > PACKET_LIMITS.hunkLines,
    })),
  }));
  const allHunkLines = nodes.reduce((n, x) => n + x.hunks.reduce((m, h) => m + h.lines.length, 0), 0);
  const functionsWithCode = source.filter((f) => ownLines(f) > 0).length;
  /** Code lines in all, before `extra`. */
  let budget = Math.min(PACKET_LIMITS.totalHunkLines, source.reduce((n, f) => n + ownLines(f), 0));

  /** Lines a function keeps beyond its share: the budget the share leaves unused, given in draft order. */
  const extra = new Map<string, number>();
  const commitsAll = commitLinesIn.map(clip);
  let commitsKept = Math.min(commitsAll.length, PACKET_LIMITS.commitLines);

  // Journeys (0.7 §2): every stop, or — under size pressure — only the entry and the marked stops; then fewer.
  const journeysAll = review.prJourneys ?? [];
  let journeysKept = journeysAll.length;
  let journeyStopsAll = true;
  const packetJourneys = (): PacketJourney[] =>
    journeysAll.slice(0, journeysKept).map((j) => ({
      id: j.id,
      name: clip(String(j.name)),
      isNew: j.isNew === true,
      stops: j.stops
        .map((st, i) => ({ st, n: String(st.id).slice(String(j.id).length + 1), i }))
        .filter(({ st, i }) => journeyStopsAll || i === 0 || st.mark !== null)
        .map(({ st, n }) => {
          const marks = [st.mark, st.guess ? "guess" : null].filter((m) => m !== null);
          return clip(`#${n} ${String(st.fn)}${marks.length > 0 ? ` (${marks.join(", ")})` : ""}`);
        }),
    }));

  const assemble = (): CheckPacket => {
    const draft = draftNow();
    const cited = citedBy(draft, queueNames);
    const facts = Object.fromEntries(FACT_KEYS.map((k) => [k, [...cited[k], ...uncited[k].slice(0, uncitedKept[k])]])) as CheckPacket["facts"];
    // Only the code of functions the draft still lists.
    const listed = new Set(draft.codeToCheck.map((c) => c.name));
    const fns = source.filter((f) => listed.has(f.name));
    const { k, cap } = share(fns, budget);
    const { hunks, longIncluded } = hunksAt(fns, k, cap, extra);
    const cut: string[] = [];
    const keptOf = (key: string, kept: number, of: number, unit = ""): void => {
      if (kept < of) cut.push(`${key}: kept ${kept} of ${of}${unit}`);
    };
    for (const k of DRAFT_CUT_ORDER) keptOf(`draft.${k}`, (draft[k] as unknown[]).length, draftTotal[k]);
    const keptLines = hunks.reduce((n, h) => n + h.lines.length, 0);
    keptOf("hunk lines", keptLines, allHunkLines);
    keptOf("functions with code", new Set(hunks.filter((h) => h.lines.length > 0).map((h) => h.name)).size, functionsWithCode);
    if (longIncluded > 0) cut.push(`hunks: ${longIncluded} hunk${longIncluded === 1 ? "" : "s"} longer than ${PACKET_LIMITS.hunkLines} lines, each cut to at most ${PACKET_LIMITS.hunkLines}`);
    keptOf("commits", commitsKept, commitsAll.length, " lines");
    keptOf("journeys", journeysKept, journeysAll.length);
    if (!journeyStopsAll) cut.push("journeys: only each entry and its new or changed stops are listed");
    for (const k of FACT_KEYS) keptOf(`facts.${k}`, facts[k].length, factTotal[k]);
    return {
      version: 1,
      repoId: review.repoId,
      base: review.base,
      head: review.head,
      baseRef: clip(review.baseRef),
      draft,
      hunks,
      commits: commitsWithin(commitsAll, commitsKept),
      journeys: packetJourneys(),
      facts,
      cut,
    };
  };
  const fits = (): boolean => packetText(assemble()).length <= PACKET_LIMITS.draftChars;

  // 1. Fact names the draft does not cite, longest list first.
  while (!fits()) {
    const k = FACT_KEYS.filter((x) => uncitedKept[x] > 0).sort(
      (a, b) => JSON.stringify(uncited[b].slice(0, uncitedKept[b])).length - JSON.stringify(uncited[a].slice(0, uncitedKept[a])).length,
    )[0];
    if (k === undefined) break;
    uncitedKept[k]--;
  }
  // 2. Commit lines beyond the first few.
  while (!fits() && commitsKept > KEEP_COMMIT_LINES) commitsKept--;
  // 2b. Journeys' unmarked stops (the entry stays).
  if (!fits()) journeyStopsAll = false;
  // 3. The code, evenly, down to CODE_FLOOR_LINES.
  const floor = Math.min(budget, CODE_FLOOR_LINES);
  if (!fits()) {
    const was = budget;
    budget = floor + largest(was - floor, (n) => {
      budget = floor + n;
      return n === 0 || fits();
    });
  }
  // 4. The draft's least useful lists: files on no journey, tables only read.
  for (const k of ["alsoChanged", "readsOnly"] as const) while (!fits() && draftKept[k] > 0) draftKept[k]--;
  // 5. Functions at the end of Code to check that keep no code here (their names alone help Claude least).
  while (draftKept.codeToCheck > 0) {
    const p = assemble();
    if (packetText(p).length <= PACKET_LIMITS.draftChars) break;
    const last = p.draft.codeToCheck.at(-1)!;
    if (p.hunks.some((h) => h.name === last.name && h.lines.length > 0)) break;
    draftKept.codeToCheck--;
  }
  // 6. The rest of the code, evenly.
  if (!fits()) {
    const was = budget;
    budget = largest(was, (n) => {
      budget = n;
      return n === 0 || fits();
    });
  }
  // 6b. What the share (and the 400-line cap's rounding) left unused goes to the functions in draft order — the
  //     most important first — so a long list of functions does not leave every one with little code.
  {
    const fns = source.filter((f) => new Set(draftNow().codeToCheck.map((c) => c.name)).has(f.name));
    const { k, cap } = share(fns, budget);
    let used = fns.reduce((n, f, i) => n + (i < k ? Math.min(cap, ownLines(f)) : 0), 0);
    for (const [i, f] of fns.entries()) {
      const own = ownLines(f);
      const most = Math.min(own - (i < k ? Math.min(own, cap) : 0), PACKET_LIMITS.totalHunkLines - used);
      if (most <= 0) continue;
      const more = largest(most, (n) => {
        extra.set(f.name, n);
        return n === 0 || fits();
      });
      if (more > 0) extra.set(f.name, more);
      else extra.delete(f.name);
      used += more;
    }
  }
  // 7. The remaining commit lines.
  while (!fits() && commitsKept > 0) commitsKept--;
  // 7b. Whole journeys, the last ranked first.
  while (!fits() && journeysKept > 0) journeysKept--;
  // 8. Draft items with their facts, what codeloom detected last.
  for (const k of DRAFT_CUT_ORDER) while (!fits() && draftKept[k] > 0) draftKept[k]--;
  const packet = assemble();
  const overview = overviewOf(review);
  return overview === undefined ? packet : { ...packet, cut: [...packet.cut, ...overview.cut], overview: overview.overview };
}

/** The 0.7 story overview of `review` within PACKET_LIMITS.overviewChars: cut, in order, the source texts (to 600, then
 * 300 characters), the tables' column lists, the APIs' request fields and error codes (pr_api has them), the commit
 * sources from the end, the tables from the end, then the APIs from the end; every cut listed. */
function overviewOf(review: Review): { overview: PacketOverview; cut: string[] } | undefined {
  if (review.apis === undefined) return undefined;
  const apisAll = review.apis;
  const tablesAll = review.prTables ?? [];
  const sourcesAll = review.sources ?? [];
  const state = { sourceChars: PACKET_LIMITS.stringChars * 5, columns: true, apiFacts: true, sources: sourcesAll.length, tables: tablesAll.length, apis: apisAll.length };
  const clipTo = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  const build = (): PacketOverview => ({
    sources: sourcesAll.slice(0, state.sources).map((x) => ({ id: clip(x.id), label: clip(x.label), text: clipTo(String(x.text), state.sourceChars) })),
    apis: apisAll.slice(0, state.apis).map((a) => ({
      id: a.id,
      kind: a.kind,
      name: clip(a.kind === "route" ? `${a.method ?? ""} ${a.path ?? ""}`.trim() : (a.queue ?? a.path ?? "")),
      isNew: a.isNew,
      handler: clip(a.handler),
      at: clip(`${a.repo}/${a.file}:${a.line}`),
      stops: a.stops.length,
      tables: a.tables.map((t) => clip(t.table)),
      ...(state.apiFacts ? { requestFields: a.requestFields.slice(0, 30).map(clip), errorCodes: a.errorCodes.slice(0, 30).map(clip) } : {}),
    })),
    apisMore: (review.apisMore ?? 0) + (apisAll.length - state.apis),
    tables: tablesAll.slice(0, state.tables).map((t) => ({
      name: clip(t.name),
      isNew: t.isNew,
      altered: t.altered,
      ...(state.columns ? { columns: t.columns === null ? null : t.columns.slice(0, 80).map((c) => clip(c.name)) } : {}),
      usedBy: t.usedBy.slice(0, 40),
    })),
    deploy: {
      migrations: (review.deploy?.migrations ?? []).slice(0, L_OVERVIEW).map((m) => clip(`${m.file}${m.tables.length > 0 ? ` (${m.tables.join(", ")})` : ""}`)),
      env: (review.deploy?.env ?? []).slice(0, L_OVERVIEW).map((e) => clip(`${e.name}${e.default !== undefined ? ` (default ${e.default})` : ""} — ${e.file}:${e.line}`)),
    },
  });
  const fits = (): boolean => JSON.stringify(build()).length <= PACKET_LIMITS.overviewChars;
  const cut: string[] = [];
  if (!fits()) state.sourceChars = 600;
  if (!fits()) state.sourceChars = 300;
  if (!fits()) state.columns = false;
  if (!fits()) state.apiFacts = false;
  const isCommit = (i: number): boolean => sourcesAll[i]?.id.startsWith("commit:") === true;
  while (!fits() && state.sources > 0 && isCommit(state.sources - 1)) state.sources--;
  while (!fits() && state.tables > 0) state.tables--;
  while (!fits() && state.apis > 0) state.apis--;
  while (!fits() && state.sources > 0) state.sources--;
  if (state.sourceChars < PACKET_LIMITS.stringChars * 5) cut.push(`overview.sources: texts cut to ${state.sourceChars} characters`);
  if (!state.columns) cut.push("overview.tables: column lists left out (pr_table has them)");
  if (!state.apiFacts) cut.push("overview.apis: request fields and error codes left out (pr_api has them)");
  if (state.sources < sourcesAll.length) cut.push(`overview.sources: kept ${state.sources} of ${sourcesAll.length}`);
  if (state.tables < tablesAll.length) cut.push(`overview.tables: kept ${state.tables} of ${tablesAll.length}`);
  if (state.apis < apisAll.length) cut.push(`overview.apis: kept ${state.apis} of ${apisAll.length}`);
  return { overview: build(), cut };
}

/** Migrations and env vars listed in the overview. */
const L_OVERVIEW = 60;

/** Commit subjects and body lines of base..head (oldest first, blank lines dropped, bodies indented). */
function commitLines(dir: string, base: string, head: string): string[] {
  const raw = git(dir, ["log", "--reverse", "--no-color", "--format=%B%x00", `${base}..${head}`]);
  const lines: string[] = [];
  for (const message of raw.split("\0")) {
    const parts = message.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim() !== "");
    if (parts.length === 0) continue;
    lines.push(parts[0]!.trim(), ...parts.slice(1).map((l) => `  ${l.trim()}`));
  }
  return lines;
}

/** Where the reviewed history lives: the repo (`repoId`), or the workspace root when `repoId` is "". */
export function reviewedDir(start: string, repoId: string): string {
  const ws = loadWorkspace(start);
  if (repoId === "") return ws.root;
  const ref = ws.repos.find((r) => r.id === repoId);
  return ref ? repoAbsPath(ws.root, ref) : ws.root;
}

/** The check packet for an already-built Review: reads its commit messages from the reviewed repo. Read only. */
export function packetForReview(start: string, review: Review): CheckPacket {
  return packetFromReview(review, commitLines(reviewedDir(start, review.repoId), review.base, review.head));
}

/** The check packet for `merge-base(baseRef, HEAD)..HEAD` (0.5 spec §3): builds the Review (as `codeloom
 * review` does, same `--repo` rules) and reads the commit messages. Read only: keeping the packet for
 * save_pr_review is saved.ts's rememberPacket. */
export function buildCheckPacket(start: string, baseRef: string, opts: { repoId?: string } = {}): CheckPacket {
  return buildCheckPacketWithReview(start, baseRef, opts).packet;
}

/** buildCheckPacket, with the Review it was built from (for rememberPacket's story facts). */
export function buildCheckPacketWithReview(start: string, baseRef: string, opts: { repoId?: string } = {}): { packet: CheckPacket; review: Review } {
  const review = buildReview(start, baseRef, opts.repoId !== undefined ? { repoId: opts.repoId } : {});
  return { packet: packetForReview(start, review), review };
}
