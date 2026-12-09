import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { dataError } from "../errors.js";
import { functionExtents } from "../mcp/tools/check.js";
import { writeJsonAtomic } from "../store/json.js";
import { CODELOOM_DIR } from "../store/paths.js";
import { git } from "../workspace/git.js";
import { repoAbsPath } from "../workspace/registry.js";
import { loadWorkspace } from "../workspace/repos.js";
import type { PrApi, PrSource, PrTableFacts, Review } from "./types.js";

// 0.7 story §3: the facts Claude's story is checked against, kept beside the check packet in .codeloom/reviews/
// (<head>.story.json, local, never committed): every API with its stops and the code around each, every table with
// its columns and migration text, every source. pr_api and pr_table read it; save_pr_review checks a story against it.

export const STORY_LIMITS = {
  /** Lines of one function shown at a stop. */
  stopLines: 120,
  /** Lines of every stop's code together, for one API. */
  apiLines: 1200,
  /** Lines of a migration shown for a table. */
  migrationLines: 200,
} as const;

const HEAD_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export interface StopCode {
  /** The stop id ("<api id>#<n>"). */
  stop: string;
  repo: string;
  file: string;
  /** The lines shown (1-based, inclusive). */
  start: number;
  end: number;
  /** "  12| code" lines; empty when the code is shown at an earlier stop (`sameAs`) or could not be read. */
  text: string;
  sameAs?: string;
}

export interface StoryFacts {
  version: 1;
  head: string;
  base: string;
  repoId: string;
  apis: Array<PrApi & { code: StopCode[] }>;
  apisMore: number;
  tables: Array<PrTableFacts & { migration?: { file: string; text: string } }>;
  sources: PrSource[];
}

const StoryFactsSchema = z.object({ version: z.literal(1), head: z.string().regex(HEAD_RE), repoId: z.string() }).loose();

const storyPath = (root: string, head: string): string => join(root, CODELOOM_DIR, "reviews", `${head}.story.json`);

function splitLines(text: string): string[] {
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  return lines;
}

const numbered = (lines: string[], start: number): string => lines.map((l, i) => `${String(start + i).padStart(5)}| ${l}`).join("\n");

/** Reads repo files at a commit (the head for a diffed repo, else HEAD of what is checked out), cached. */
function reader(start: string, review: Review) {
  const ws = loadWorkspace(start);
  const abs = new Map(ws.repos.map((r) => [r.id, repoAbsPath(ws.root, r)]));
  const commitOf = (repo: string): string => (review.repoId === "" || review.repoId === repo ? review.head : "HEAD");
  const texts = new Map<string, string[] | null>();
  const extents = new Map<string, Map<number, number>>();
  return {
    lines(repo: string, file: string): string[] | null {
      const key = `${repo}\0${file}`;
      if (!texts.has(key)) {
        const dir = abs.get(repo);
        let lines: string[] | null = null;
        if (dir !== undefined) {
          try {
            lines = splitLines(git(dir, ["show", "--end-of-options", `${commitOf(repo)}:./${file}`], { maxBuffer: 64 * 1024 * 1024 }));
          } catch {
            lines = null;
          }
        }
        texts.set(key, lines);
      }
      return texts.get(key)!;
    },
    extents(repo: string, file: string): Map<number, number> {
      const key = `${repo}\0${file}`;
      if (!extents.has(key)) {
        const dir = abs.get(repo);
        extents.set(key, dir !== undefined ? functionExtents(dir, commitOf(repo), file) : new Map());
      }
      return extents.get(key)!;
    },
    repos: [...abs.keys()],
  };
}

const FUNCTION_KINDS = new Set(["handler", "function", "middleware", "page", "consume"]);

/** The code shown at each stop of `api`: a function-like stop's own function (≤ 120 lines), a route, call, table or
 * queue stop's line with 2 lines around it; the response back none. A function shown at an earlier stop is not shown
 * again (`sameAs`). At most STORY_LIMITS.apiLines lines in all. */
function codeOf(api: PrApi, read: ReturnType<typeof reader>): StopCode[] {
  const out: StopCode[] = [];
  const shown = new Map<string, string>();
  let budget = STORY_LIMITS.apiLines;
  for (const s of api.stops) {
    if (s.kind === "back") continue;
    const lines = read.lines(s.repo, s.file);
    let span: [number, number] = [Math.max(1, s.line - 2), s.line + 2];
    if (FUNCTION_KINDS.has(s.kind)) {
      const ext = read.extents(s.repo, s.file);
      let best: [number, number] | undefined = ext.has(s.line) ? [s.line, ext.get(s.line)!] : undefined;
      if (best === undefined) for (const [a, b] of ext) if (a <= s.line && b >= s.line && (best === undefined || b - a < best[1] - best[0])) best = [a, b];
      if (best !== undefined) span = [best[0], Math.min(best[1], best[0] + STORY_LIMITS.stopLines - 1)];
    }
    const key = `${s.repo}\0${s.file}\0${span[0]}\0${span[1]}`;
    const base = { stop: s.id, repo: s.repo, file: s.file, start: span[0], end: span[1] };
    if (shown.has(key)) {
      out.push({ ...base, text: "", sameAs: shown.get(key)! });
      continue;
    }
    if (lines === null || budget <= 0) {
      out.push({ ...base, text: "" });
      continue;
    }
    const end = Math.min(span[1], lines.length, span[0] + budget - 1);
    const slice = lines.slice(span[0] - 1, end);
    budget -= slice.length;
    shown.set(key, s.id);
    out.push({ ...base, end: Math.max(span[0], end), text: numbered(slice, span[0]) });
  }
  return out;
}

/** The story facts of `review`, with the code read from the repos. */
export function buildStoryFacts(start: string, review: Review): StoryFacts {
  const read = reader(start, review);
  const apis = (review.apis ?? []).map((a) => ({ ...a, code: codeOf(a, read) }));
  const tables = (review.prTables ?? []).map((t) => {
    if (t.file === undefined) return t;
    const repos = review.repoId === "" ? read.repos : [review.repoId, ...read.repos.filter((r) => r !== review.repoId)];
    for (const repo of repos) {
      const lines = read.lines(repo, t.file);
      if (lines === null) continue;
      const from = Math.max(1, (t.line ?? 1) - 5);
      return { ...t, migration: { file: `${repo}/${t.file}`, text: numbered(lines.slice(from - 1, from - 1 + STORY_LIMITS.migrationLines), from) } };
    }
    return t;
  });
  return { version: 1, head: review.head, base: review.base, repoId: review.repoId, apis, apisMore: review.apisMore ?? 0, tables, sources: review.sources ?? [] };
}

/** Keeps the story facts for `review.head` beside its packet (rememberPacket's folder must exist). */
export function rememberStoryFacts(start: string, review: Review): string {
  const { root } = loadWorkspace(start);
  const path = storyPath(root, review.head);
  writeJsonAtomic(path, buildStoryFacts(start, review));
  return path;
}

/** The kept story facts for `head`, or — with no head — the newest kept ones; null when none. */
export function loadStoryFacts(start: string, head?: string): StoryFacts | null {
  const { root } = loadWorkspace(start);
  let path: string | undefined;
  if (head !== undefined) {
    if (!HEAD_RE.test(head)) return null;
    path = storyPath(root, head);
  } else {
    const dir = join(root, CODELOOM_DIR, "reviews");
    if (!existsSync(dir)) return null;
    path = readdirSync(dir)
      .filter((n) => /^[0-9a-f]+\.story\.json$/.test(n))
      .map((n) => join(dir, n))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  }
  if (path === undefined || !existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return StoryFactsSchema.safeParse(raw).success ? (raw as StoryFacts) : null;
  } catch {
    return null;
  }
}

const NO_FACTS = "No story facts yet: build the check packet first (the pr_check_packet tool, the check-pr prompt or \"codeloom review --packet\").";

/** pr_api: one API's facts and the code at each of its stops. */
export function prApi(start: string, args: { id: string; head?: string }): Record<string, unknown> {
  const facts = loadStoryFacts(start, args.head);
  if (facts === null) throw dataError(NO_FACTS);
  const api = facts.apis.find((a) => a.id === args.id);
  if (!api) throw dataError(`No API "${args.id}" in this PR. Its APIs: ${facts.apis.map((a) => a.id).join(", ") || "(none)"}.`);
  const columns = new Map(facts.tables.map((t) => [t.name, t.columns]));
  return {
    head: facts.head,
    ...api,
    tables: api.tables.map((t) => ({ ...t, tableColumns: (columns.get(t.table) ?? null)?.map((c) => ({ name: c.name, ...(c.type !== undefined ? { type: c.type } : {}) })) ?? null })),
  };
}

/** pr_table: one table's columns, the APIs that use it and its migration text. */
export function prTable(start: string, args: { name: string; head?: string }): Record<string, unknown> {
  const facts = loadStoryFacts(start, args.head);
  if (facts === null) throw dataError(NO_FACTS);
  const t = facts.tables.find((x) => x.name === args.name);
  if (!t) throw dataError(`No table "${args.name}" in this PR. Its tables: ${facts.tables.map((x) => x.name).join(", ") || "(none)"}.`);
  return { head: facts.head, ...t };
}
