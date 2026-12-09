import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import ts from "typescript";
import { z } from "zod";
import { functionLikeName, JS_EXT, parseSource, walk } from "../../adapters/ast.js";
import { buildReport } from "../../commands/check.js";
import { CodeloomError } from "../../errors.js";
import { readJson } from "../../store/json.js";
import { CODELOOM_DIR, FILES } from "../../store/paths.js";
import { type ChainStop, type CheckItem, type CheckItemKind, CheckItemKindSchema, FingerprintsSchema } from "../../store/schemas.js";
import { compare } from "../../util.js";
import {
  type ChangedFile, changedLinesAtBase, changedLinesAtHead, EMPTY_TREE, isGitRepo, resolveCommit, resolveRange,
} from "../../workspace/diff.js";
import { git } from "../../workspace/git.js";
import { withErrors } from "../result.js";
import type { ServerOptions } from "../server.js";
import { formatNodeRef, journeysForChains, loadMapState, type MapState } from "../state.js";

/** Caps on impact_of_diff lists; each capped list has its own `…Truncated` flag beside it. */
const MAX_FILES = 500;
const MAX_NODES = 500;
const MAX_CHAINS = 500;

// ---- check_chains -----------------------------------------------------------------------------

/** Items per kind check_chains shows when no kinds/limit/offset is given. */
export const CHECK_PER_KIND = 20;
const CHECK_LIMIT = 50;

export interface CheckChainsArgs {
  traces?: boolean;
  kinds?: CheckItemKind[];
  limit?: number;
  offset?: number;
}

/** The `codeloom check --json` report with its items bounded (H5). With no kinds/limit/offset: the first
 * CHECK_PER_KIND items of each kind. Otherwise: the items of `kinds` (all kinds when absent), in report
 * order, sliced by offset/limit (limit 50 when absent). `itemTotals` counts every item per kind (kinds with
 * none are left out; keys sorted), `itemsTotal` the items the request matches. */
export async function checkChains(opts: ServerOptions, args: CheckChainsArgs = {}): Promise<Record<string, unknown>> {
  // `traces` is passed through to buildReport, which adds the trace comparison (check/traces/run.ts).
  const report = await buildReport(opts.start, { traces: args.traces ?? false, fetchImpl: opts.fetchImpl, now: opts.now });
  const counts = new Map<string, number>();
  for (const i of report.items) counts.set(i.kind, (counts.get(i.kind) ?? 0) + 1);
  const itemTotals = Object.fromEntries([...counts].sort((a, b) => compare(a[0], b[0])));

  const paged = args.kinds !== undefined || args.limit !== undefined || args.offset !== undefined;
  let items: CheckItem[];
  let matching: number;
  let next: string | undefined;
  if (paged) {
    const want = args.kinds === undefined ? undefined : new Set<string>(args.kinds);
    const hits = want === undefined ? report.items : report.items.filter((i) => want.has(i.kind));
    const offset = args.offset ?? 0;
    const limit = args.limit ?? CHECK_LIMIT;
    items = hits.slice(offset, offset + limit);
    matching = hits.length;
    if (offset + items.length < hits.length) next = `Call again with offset: ${offset + items.length} for the next items.`;
  } else {
    const seen = new Map<string, number>();
    items = report.items.filter((i) => {
      const n = (seen.get(i.kind) ?? 0) + 1;
      seen.set(i.kind, n);
      return n <= CHECK_PER_KIND;
    });
    matching = report.items.length;
    if (items.length < matching) {
      next = `Showing up to ${CHECK_PER_KIND} items per kind. Pass kinds (e.g. ["route-no-caller"]) with limit (up to 500) and offset to read the rest.`;
    }
  }
  return {
    version: report.version,
    summary: report.summary,
    itemTotals,
    itemsTotal: matching,
    kinds: args.kinds ? [...new Set(args.kinds)].sort(compare) : null,
    perKind: paged ? null : CHECK_PER_KIND,
    offset: paged ? (args.offset ?? 0) : 0,
    limit: paged ? (args.limit ?? CHECK_LIMIT) : null,
    items,
    truncated: next !== undefined,
    ...(next !== undefined ? { next } : {}),
    ...(report.traces !== undefined ? { traces: report.traces } : {}),
  };
}

// ---- impact_of_diff ---------------------------------------------------------------------------

export type Range = [number, number];
export const overlaps = (a: Range, b: Range): boolean => a[0] <= b[1] && b[0] <= a[1];

/** Line extents of every function-like node in a JS/TS file as it was at commit `base` (the map's line
 * space), keyed by start line (the widest one starting there). A non-JS file, or one absent at `base`
 * (its change is "all" anyway) → empty map. */
export function functionExtents(repoAbs: string, base: string, file: string): Map<number, number> {
  const out = new Map<number, number>();
  if (!JS_EXT.test(file) || base === EMPTY_TREE) return out;
  let text: string;
  try {
    // "./" makes the path relative to the repo folder, which may be a subfolder of the git repo.
    text = git(repoAbs, ["show", "--end-of-options", `${base}:./${file}`], { maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return out;
  }
  const sf = parseSource(file, text);
  walk(sf, (n) => {
    if (!ts.isFunctionLike(n) || !("body" in n) || !n.body) return;
    const start = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    const end = sf.getLineAndCharacterOfPosition(n.getEnd()).line + 1;
    if ((out.get(start) ?? 0) < end) out.set(start, end);
  });
  return out;
}

/** The start line of the function-like node named `symbol` at `commit` (functionLikeName, adapters/ast.ts
 * — the same naming rule the indexer itself uses to set a function graph node's `name`), or undefined when
 * none matches there (a non-JS file, absent at `commit`, or no function there has that name).
 * review/build.ts's fallback when a node's recorded line can't be mapped across the diff by position alone
 * (e.g. a signature edit merged into a hunk that also shifts surrounding lines). */
export function functionStartBySymbol(repoAbs: string, commit: string, file: string, symbol: string): number | undefined {
  if (!JS_EXT.test(file) || commit === EMPTY_TREE) return undefined;
  let text: string;
  try {
    text = git(repoAbs, ["show", "--end-of-options", `${commit}:./${file}`], { maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return undefined;
  }
  const sf = parseSource(file, text);
  let found: number | undefined;
  walk(sf, (n) => {
    if (found !== undefined || !ts.isFunctionLike(n) || !("body" in n) || !n.body) return;
    if (functionLikeName(n) === symbol) found = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  });
  return found;
}

/** Every named function-like node (with a body) in `file` at `commit`, named as the indexer names function
 * graph nodes (functionLikeName), first one per name, in source order with its line span. Empty for a
 * non-JS file or one absent at `commit`. review/build.ts lists a new or deleted file's functions from this
 * when the map was indexed on the other side (so they are not graph nodes there). */
export function functionsAt(repoAbs: string, commit: string, file: string): Array<{ name: string; start: number; end: number }> {
  if (!JS_EXT.test(file) || commit === EMPTY_TREE) return [];
  let text: string;
  try {
    text = git(repoAbs, ["show", "--end-of-options", `${commit}:./${file}`], { maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return [];
  }
  const sf = parseSource(file, text);
  const out: Array<{ name: string; start: number; end: number }> = [];
  const seen = new Set<string>();
  walk(sf, (n) => {
    if (!ts.isFunctionLike(n) || !("body" in n) || !n.body) return;
    const name = functionLikeName(n);
    if (name === undefined || seen.has(name)) return;
    seen.add(name);
    out.push({ name, start: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, end: sf.getLineAndCharacterOfPosition(n.getEnd()).line + 1 });
  });
  return out;
}

/** The commit a repo's map was indexed at (the git-ignored fingerprints cache), or undefined when unknown.
 * A corrupt or missing cache is the same as unknown. */
export function indexedCommit(repoAbs: string): string | undefined {
  try {
    return readJson(join(repoAbs, CODELOOM_DIR, FILES.fingerprints), FingerprintsSchema)?.gitCommitHash || undefined;
  } catch {
    return undefined;
  }
}

const short = (sha: string) => sha.slice(0, 7);

/** True when a stop is touched by the change. A stop at the first line of a function (a handler or code
 * stop) spans that function's body, so an edit anywhere inside the function counts; other stops (a
 * route, a db call, a publish) are their own line. */
function stopTouched(stop: ChainStop, change: ChangedFile, extents: () => Map<number, number>): boolean {
  if (change.lines === "all") return true;
  const end = extents().get(stop.line) ?? stop.line;
  const span: Range = [stop.line, Math.max(end, stop.line)];
  return change.lines.some((r) => overlaps(r, span));
}

export interface ImpactRepoResult extends Record<string, unknown> {
  id: string;
  changedFiles: string[];
  changedFilesTruncated: boolean;
  changedNodes: string[];
  changedNodesTruncated: boolean;
}

export interface ImpactResult extends Record<string, unknown> {
  range: string | null;
  repos: ImpactRepoResult[];
  chains: string[];
  chainsTruncated: boolean;
  journeys: Array<{ id: string; name: string }>;
  tables: string[];
  queues: string[];
  skippedRepos: Array<{ id: string; reason: string }>;
  notes: string[];
  truncated: boolean;
}

export interface ImpactOptions {
  /** Internal only — never set by the impact_of_diff MCP tool, whose default behaviour and output stay
   * exactly as before. When true, per repo: if the repo's indexed commit equals the range's head (the real
   * CI flow, spec §1 — checkout the PR head, `codeloom index`, then review against a merge-base), compare
   * NEW-side diff lines against node.lineRange/stop.line and read function extents at head, since the
   * graph's own line numbers already are head lines; otherwise unchanged (old-side, extents at base). */
  lineSpaceAware?: boolean;
  /** A MapState the caller already loaded (review/build.ts), so the workspace isn't read from disk again. */
  state?: MapState;
  /** Internal only (review/build.ts `--repo`): diff only these repo ids; every other repo is read as it is
   * checked out, never diffed — even a second checkout of the same repo, where the range would resolve. */
  repos?: readonly string[];
  /** Internal only (review/build.ts, 0.7 spec §4): a stop reached only through a guessed hop (a guess anywhere on
   * its way from the chain's entry) never makes its chain touched — a name-only guess onto a changed function
   * must not make an unrelated entry point look changed. */
  exactOnly?: boolean;
}

/** Per stop of a chain: reached from the entry with no guessed hop on the way (its own hop included). A stop
 * with no `from` (chains.json written before it existed) is taken as reached from the stop before it. */
export function reachedWithoutGuess(stops: readonly Pick<ChainStop, "hop" | "from">[]): boolean[] {
  const out: boolean[] = [];
  stops.forEach((s, i) => {
    const prev = s.from ?? (i > 0 ? i - 1 : undefined);
    out.push(s.hop.confidence !== "guess" && (prev === undefined || out[prev] === true));
  });
  return out;
}

/** Changed lines → graph nodes, chains, journeys, tables and queues. Lines are normally compared in the
 * map's own line space: the old side of the diff, and function extents read at the base commit
 * (`opts.lineSpaceAware` switches to the new side/head per repo when that repo was reindexed at the
 * range's head — see ImpactOptions).
 * `range` absent = the repo's indexed commit (else HEAD) vs the working tree, plus untracked files; a repo
 * that is not a git repo is skipped. With a range, base = its base commit; when the map was indexed at a
 * different commit, `notes` says line matches are approximate. A range that resolves in some repos but not
 * others skips the others (listed in `skippedRepos`); one that resolves in none, or is option-like, is a
 * data error. */
export function impactOfDiff(start: string, range?: string, opts: ImpactOptions = {}): ImpactResult {
  const state = opts.state ?? loadMapState(start);
  const repos: ImpactRepoResult[] = [];
  const skippedRepos: Array<{ id: string; reason: string }> = [];
  const notes: string[] = [];
  const changesByRepo = new Map<string, Map<string, ChangedFile>>();
  const extentCommitByRepo = new Map<string, string>();
  let firstError: CodeloomError | undefined;
  let truncated = false;

  const considered = state.ws.repos.filter((r) => opts.repos === undefined || opts.repos.includes(r.ref.id));
  for (const repo of [...considered].sort((a, b) => compare(a.ref.id, b.ref.id))) {
    const indexed = indexedCommit(repo.abs);
    let changed: ChangedFile[];
    let extentCommit: string;
    if (range === undefined) {
      if (!isGitRepo(repo.abs)) {
        skippedRepos.push({ id: repo.ref.id, reason: `${repo.abs} is not a git repository` });
        continue;
      }
      const at = indexed === undefined ? undefined : resolveCommit(repo.abs, indexed);
      if (indexed !== undefined && at === undefined) {
        notes.push(`${repo.ref.id}: map indexed at ${short(indexed)}, which git cannot find; compared with HEAD, line matches are approximate`);
      }
      const base = at ?? resolveCommit(repo.abs, "HEAD") ?? EMPTY_TREE;
      extentCommit = base;
      changed = changedLinesAtBase(repo.abs, base);
    } else {
      let base: string;
      let head: string;
      try {
        ({ base, head } = resolveRange(repo.abs, range));
      } catch (err) {
        if (!(err instanceof CodeloomError)) throw err;
        firstError ??= err;
        skippedRepos.push({ id: repo.ref.id, reason: err.message });
        continue;
      }
      if (opts.lineSpaceAware && indexed === head) {
        extentCommit = head;
        changed = changedLinesAtHead(repo.abs, base, head);
      } else {
        if (indexed !== base) {
          notes.push(`${repo.ref.id}: map indexed at ${indexed ? short(indexed) : "unknown"}, not at ${short(base)}; line matches are approximate`);
        }
        extentCommit = base;
        changed = changedLinesAtBase(repo.abs, base, head);
      }
    }
    // .codeloom/ holds the map itself, not code.
    changed = changed.filter((f) => !f.file.startsWith(".codeloom/"));
    extentCommitByRepo.set(repo.ref.id, extentCommit);
    if (changed.length === 0) continue;
    changesByRepo.set(repo.ref.id, new Map(changed.map((f) => [f.file, f])));

    const nodes: string[] = [];
    for (const node of repo.graph.nodes) {
      const change = node.filePath === undefined ? undefined : changesByRepo.get(repo.ref.id)!.get(node.filePath);
      if (!change) continue;
      const hit =
        change.lines === "all"
          ? node.type === "file"
          : node.lineRange !== undefined && node.lineRange !== null && change.lines.some((r) => overlaps(r, node.lineRange as Range));
      if (hit) nodes.push(formatNodeRef({ repo: repo.ref.id, nodeId: node.id }));
    }
    nodes.sort(compare);
    const files = changed.map((f) => f.file);
    const filesCut = files.length > MAX_FILES;
    const nodesCut = nodes.length > MAX_NODES;
    truncated ||= filesCut || nodesCut;
    repos.push({
      id: repo.ref.id,
      changedFiles: files.slice(0, MAX_FILES),
      changedFilesTruncated: filesCut,
      changedNodes: nodes.slice(0, MAX_NODES),
      changedNodesTruncated: nodesCut,
    });
  }
  if (range !== undefined && skippedRepos.length === considered.length && firstError) throw firstError;

  const extentCache = new Map<string, Map<number, number>>();
  const extentsFor = (repoId: string, file: string) => () => {
    const key = `${repoId}\0${file}`;
    let e = extentCache.get(key);
    if (!e) {
      const abs = state.ws.repos.find((r) => r.ref.id === repoId)!.abs;
      e = functionExtents(abs, extentCommitByRepo.get(repoId)!, file);
      extentCache.set(key, e);
    }
    return e;
  };

  const chainIds = new Set<string>();
  const tables = new Set<string>();
  const queues = new Set<string>();
  for (const chain of state.chains) {
    const sure = opts.exactOnly ? reachedWithoutGuess(chain.stops) : undefined;
    const touched = chain.stops.some((s, i) => {
      if (sure !== undefined && !sure[i]) return false;
      const change = changesByRepo.get(s.repo)?.get(s.file);
      return change !== undefined && stopTouched(s, change, extentsFor(s.repo, s.file));
    });
    if (!touched) continue;
    chainIds.add(chain.id);
    for (const s of chain.stops) {
      if (s.lane === "db" && s.label) tables.add(s.label);
      if (s.lane === "queue" && s.label) queues.add(s.label);
    }
  }
  const chains = [...chainIds].sort(compare);
  const chainsCut = chains.length > MAX_CHAINS;
  truncated ||= chainsCut;

  return {
    range: range ?? null,
    repos,
    chains: chains.slice(0, MAX_CHAINS),
    chainsTruncated: chainsCut,
    journeys: journeysForChains(state, chainIds).map((j) => ({ id: j.id, name: j.name })),
    tables: [...tables].sort(compare),
    queues: [...queues].sort(compare),
    skippedRepos,
    notes: notes.sort(compare),
    truncated,
  };
}

// ---- registrar --------------------------------------------------------------------------------

export function registerCheckTools(server: McpServer, opts: ServerOptions): void {
  server.registerTool(
    "check_chains",
    {
      title: "Check the map",
      description:
        "The same report as `codeloom check --json`: how many request chains run complete UI → API → DB, which " +
        "run API → DB only (no UI caller), which miss the DB step or break between UI and API, how many routes " +
        "have a UI caller, unresolved calls, and guessed links. " +
        "`traces: true` adds the runtime trace check (`codeloom check --traces`): it compares the map with the " +
        "workspace's `traces` source in codeloom.workspace.json, an OTLP file or a Tempo URL, so it may call the " +
        "user's own Tempo server. An unreachable source is reported as skipped. " +
        `Items are bounded: by default the first ${CHECK_PER_KIND} of each kind, with \`itemTotals\` per kind; pass ` +
        "`kinds` (item kinds) and/or `limit` (1-500, default 50) and `offset` to page through them in report order.",
      inputSchema: {
        traces: z.boolean().default(false),
        kinds: z.array(CheckItemKindSchema).min(1).optional(),
        limit: z.number().int().min(1).max(500).optional(),
        offset: z.number().int().min(0).optional(),
      },
    },
    withErrors(
      (args: CheckChainsArgs) => checkChains(opts, args),
      "Pass kinds with a smaller limit and offset to page through the items.",
    ),
  );

  server.registerTool(
    "impact_of_diff",
    {
      title: "Impact of a diff",
      description:
        "What a code change touches in the map. Without `range`: everything since the map was indexed (commits " +
        'since, staged, unstaged and untracked files). With `range`: "base..head", or one commit/branch meaning base..HEAD. Returns the changed ' +
        "files and graph nodes per repo, the request chains with a stop in a changed line (an edit anywhere in a " +
        "handler's body counts), the journeys holding those chains, and the tables and queues those chains reach. " +
        "`notes` flags repos whose map was indexed at another commit than the range's base.",
      inputSchema: { range: z.string().max(200).optional() },
    },
    withErrors((args: { range?: string }) => impactOfDiff(opts.start, args.range), "Pass a range that covers fewer commits."),
  );
}
