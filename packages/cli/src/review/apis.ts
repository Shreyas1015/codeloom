// 0.7 story §2c: the per-API facts of a PR (Review.apis, prTables, deploy, sources), built from the PR's entry
// journeys (journeys.ts buildEntryJourneys) and the code at head. Deterministic: every fact is read from the code or
// the PR's own text, nothing guessed. The pure parts live here; build.ts feeds them file text and git facts.

import type { ColumnDef, TableDef } from "../store/schemas.js";
import { compare } from "../util.js";
import type { EntryJourney } from "./journeys.js";
import type { PrApi, PrDeployFacts, PrJourneyStop, PrSource, PrTableFacts } from "./types.js";

export const API_LIMITS = {
  apis: 40,
  /** Characters of one source's text. */
  sourceChars: 1500,
  /** Lines of a doc section kept as a source. */
  sectionLines: 30,
  docSources: 20,
  commitSources: 40,
  /** Characters of the PR description kept as a source. */
  bodyChars: 4000,
} as const;

// ---- ids ----------------------------------------------------------------------------------------------------------

/** "PUT /api/invoices/:id" → "put-api-invoices-id"; lowercase letters, digits and single dashes. */
export function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** An API's id from its entry: "<method>-<path>", "consume-<queue>", "page-<path>"; never empty. */
export function apiIdOf(kind: PrApi["kind"], label: string): string {
  if (kind === "route") return slug(label) || "route";
  if (kind === "consumer") return `consume-${slug(label) || "queue"}`;
  return `page-${slug(label) || "root"}`;
}

// ---- code facts ---------------------------------------------------------------------------------------------------

const IDENT = "[A-Za-z_$][\\w$]*";

/** Literal request fields read in `code`: request.input('x') (and ctx.request…), request.only(['a', 'b']),
 * request.body().x, req.body.x / req.body['x'], req.query.x, `const { a, b } = req.body` / request.body(). */
export function requestFieldsIn(code: string): string[] {
  const out = new Set<string>();
  const lit = (s: string): string | undefined => /^["'`]([\w.-]+)["'`]$/.exec(s.trim())?.[1];
  for (const m of code.matchAll(/\brequest\.(?:input|param)\(\s*(["'`][\w.-]+["'`])/g)) {
    const v = lit(m[1]!);
    if (v !== undefined) out.add(v);
  }
  for (const m of code.matchAll(/\brequest\.(?:only|except)\(\s*\[([^\]]*)\]/g)) {
    for (const part of m[1]!.split(",")) {
      const v = lit(part);
      if (v !== undefined) out.add(v);
    }
  }
  for (const m of code.matchAll(new RegExp(`\\b(?:req|request)\\.(?:body|query)(?:\\(\\))?\\.(${IDENT})`, "g"))) out.add(m[1]!);
  for (const m of code.matchAll(/\b(?:req|request)\.(?:body|query)(?:\(\))?\[\s*["'`]([\w.-]+)["'`]\s*\]/g)) out.add(m[1]!);
  for (const m of code.matchAll(/(?:const|let|var)\s*\{([^}]*)\}\s*=\s*(?:await\s+)?(?:ctx\.)?(?:req|request)\.(?:body|all|query)\b/g)) {
    for (const part of m[1]!.split(",")) {
      const name = /^\s*(?:\.\.\.)?([A-Za-z_$][\w$]*)/.exec(part)?.[1];
      if (name !== undefined && !part.trim().startsWith("...")) out.add(name);
    }
  }
  return [...out].sort(compare);
}

/** The top-level keys of the first `vine.object({ … })` / `schema.create({ … })` / `z.object({ … })` in `code`. */
export function validatorKeysIn(code: string): string[] {
  const m = /\b(?:vine\.object|schema\.create|z\.object|Joi\.object|yup\.object)\(\s*\{/.exec(code);
  if (!m) return [];
  const body = balanced(code, m.index + m[0].length - 1, "{", "}");
  if (body === undefined) return [];
  return topLevelKeys(body).sort(compare);
}

/** The text between the bracket at `open` (an `o`) and its match, or undefined when unbalanced. Strings are skipped. */
function balanced(code: string, open: number, o: string, c: string): string | undefined {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < code.length; i++) {
    const ch = code[i]!;
    if (quote !== null) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === o) depth++;
    else if (ch === c) {
      depth--;
      if (depth === 0) return code.slice(open + 1, i);
    }
  }
  return undefined;
}

/** `a: …, b: …, 'c': …` at depth 0 of an object literal's body → its keys. */
function topLevelKeys(body: string): string[] {
  const keys: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  const take = (part: string): void => {
    const k = /^\s*(?:["'`]([\w.-]+)["'`]|([A-Za-z_$][\w$]*))\s*[:?(]/.exec(part) ?? /^\s*([A-Za-z_$][\w$]*)\s*$/.exec(part);
    const key = k?.[1] ?? k?.[2];
    if (key !== undefined && !part.trim().startsWith("...")) keys.push(key);
  };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (quote !== null) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "{" || ch === "(" || ch === "[") depth++;
    else if (ch === "}" || ch === ")" || ch === "]") depth--;
    else if (ch === "," && depth === 0) {
      take(body.slice(start, i));
      start = i + 1;
    }
  }
  take(body.slice(start));
  return [...new Set(keys)];
}

const UPPER_CODE = /["'`]([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)["'`]/g;
const STATUS = /(?<![\w.])([45]\d\d)(?![\w.])/g;
/** Where an error starts: a throw, an exception/error constructed, a response helper, an abort. */
const ERROR_OPENERS = /\bthrow\s+(?:new\s+)?[A-Za-z_$][\w$.]*\s*\(|\bnew\s+[A-Z][\w$]*(?:Exception|Error)\s*\(|\b(?:response|res|reply|ctx\.response)\.\w+\s*\(|\babort(?:If|Unless)?\s*\(/g;

/** Literal error codes in `code`: UPPER_SNAKE string literals and 4xx/5xx numbers in the arguments of a throw, an
 * exception or error constructed, a response helper (`response.status(409)`, `res.status(404).json({ code })`)
 * or an abort; and `code: 'X'` / `status: 409` / `statusCode: 409` anywhere. Sorted, codes before numbers. */
export function errorCodesIn(code: string): string[] {
  const codes = new Set<string>();
  const statuses = new Set<string>();
  const scan = (text: string): void => {
    for (const m of text.matchAll(UPPER_CODE)) codes.add(m[1]!);
    for (const m of text.matchAll(STATUS)) statuses.add(m[1]!);
  };
  for (const m of code.matchAll(ERROR_OPENERS)) {
    const open = m.index + m[0].length - 1;
    const args = balanced(code, open, "(", ")");
    if (args !== undefined) scan(args);
    // A chained `.json({ … })` / `.send(…)` after `res.status(409)`.
    const after = code.slice(open + (args?.length ?? 0) + 2, open + (args?.length ?? 0) + 2 + 200);
    const chained = /^\s*\.(?:json|send)\s*\(/.exec(after);
    if (chained) {
      const more = balanced(after, chained[0].length - 1, "(", ")");
      if (more !== undefined) scan(more);
    }
  }
  for (const m of code.matchAll(/\b(?:code|errorCode)\s*:\s*["'`]([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)["'`]/g)) codes.add(m[1]!);
  for (const m of code.matchAll(/\b(?:status|statusCode)\s*:\s*([45]\d\d)\b/g)) statuses.add(m[1]!);
  return [...[...codes].sort(compare), ...[...statuses].sort(compare)];
}

// ---- the APIs -----------------------------------------------------------------------------------------------------

/** A function-like stop in a middleware file or named like one. */
export function isMiddlewareStop(s: Pick<PrJourneyStop, "file" | "fn" | "kind">): boolean {
  if (s.kind !== "function" && s.kind !== "handler") return false;
  return /(?:^|\/)middlewares?\//i.test(s.file) || /(?:^|[/._-])middlewares?\.[cm]?[jt]sx?$/i.test(s.file) || /Middleware\b/.test(s.fn);
}

export interface ApiInput {
  entries: EntryJourney[];
  /** The columns the DbAccess at this place names, when known. */
  columnsAt: (repo: string, file: string, line: number, table: string) => string[] | undefined;
  /** The code of the function that starts at (or holds) this line, at head; undefined when it cannot be read. */
  bodyAt: (repo: string, file: string, line: number) => string | undefined;
  /** Validator keys a body refers to (`request.validateUsing(x)`), looked up in the repo; [] when none. */
  validatorKeys?: (repo: string, body: string) => string[];
}

const KIND_OF: Record<string, PrApi["kind"]> = { route: "route", consumer: "consumer", page: "page" };

/** Every new or changed entry point as an API (0.7 story §2c): new ones first, then by repo, the entry's own file and
 * line (so a routes file reads in its own order), then label. At most API_LIMITS.apis (`more` counts the rest). */
export function buildApis(input: ApiInput): { apis: PrApi[]; more: number } {
  const rows = input.entries
    .filter((e) => e.entry !== undefined && Object.hasOwn(KIND_OF, e.entry.kind))
    .map((e) => {
      const entryStop = e.stops.find((s) => s.kind === "route" || s.kind === "consume" || s.kind === "page") ?? e.stops[0]!;
      return { e, entryStop };
    })
    .sort(
      (a, b) =>
        Number(b.e.isNew) - Number(a.e.isNew) ||
        compare(a.entryStop.repo, b.entryStop.repo) ||
        compare(a.entryStop.file, b.entryStop.file) ||
        a.entryStop.line - b.entryStop.line ||
        compare(a.e.entry!.label, b.e.entry!.label) ||
        compare(a.e.id, b.e.id),
    );
  const used = new Set<string>();
  const apis: PrApi[] = [];
  for (const { e } of rows.slice(0, API_LIMITS.apis)) {
    const kind = KIND_OF[e.entry!.kind]!;
    const label = e.entry!.label;
    let id = apiIdOf(kind, label);
    for (let n = 2; used.has(id); n++) id = `${apiIdOf(kind, label)}-${n}`;
    used.add(id);
    const stops = e.stops.map((s, i) => ({ ...s, id: `${id}#${i + 1}`, ...(isMiddlewareStop(s) ? { kind: "middleware" } : {}) }));
    const handler = e.stops.find((s) => s.kind === "handler") ?? e.stops.find((s) => s.kind === "function" || s.kind === "page") ?? e.stops[0]!;
    const space = label.indexOf(" ");
    const where = kind === "route" && space > 0 ? { method: label.slice(0, space), path: label.slice(space + 1) } : kind === "consumer" ? { queue: label } : { path: label };

    const tables = new Map<string, { table: string; ops: Set<string>; columns: Set<string>; stop: string }>();
    for (const d of e.dbStops) {
      const t = tables.get(d.table) ?? { table: d.table, ops: new Set<string>(), columns: new Set<string>(), stop: stops[d.shownAt]?.id ?? stops[0]!.id };
      if (d.op !== undefined) t.ops.add(d.op);
      for (const c of input.columnsAt(d.repo, d.file, d.line, d.table) ?? []) t.columns.add(c);
      tables.set(d.table, t);
    }
    const fields = new Set<string>();
    const codes: string[] = [];
    const seen = new Set<string>();
    for (const s of e.allStops) {
      if (s.kind !== "handler" && s.kind !== "function" && s.kind !== "consume") continue;
      const key = `${s.repo}\0${s.file}\0${s.line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const body = input.bodyAt(s.repo, s.file, s.line);
      if (body === undefined) continue;
      for (const f of requestFieldsIn(body)) fields.add(f);
      for (const f of validatorKeysIn(body)) fields.add(f);
      for (const f of input.validatorKeys?.(s.repo, body) ?? []) fields.add(f);
      for (const c of errorCodesIn(body)) if (!codes.includes(c)) codes.push(c);
    }
    const isNum = (c: string): boolean => /^\d+$/.test(c);
    apis.push({
      id,
      kind,
      ...where,
      repo: handler.repo,
      file: handler.file,
      line: handler.line,
      handler: handler.fn,
      isNew: e.isNew,
      stops,
      tables: [...tables.values()].map((t) => ({ table: t.table, ops: [...t.ops].sort(compare), columns: [...t.columns].sort(compare), stop: t.stop })),
      requestFields: [...fields].sort(compare),
      errorCodes: [...codes.filter((c) => !isNum(c)).sort(compare), ...codes.filter(isNum).sort(compare)],
    });
  }
  return { apis, more: Math.max(0, rows.length - API_LIMITS.apis) };
}

// ---- tables -------------------------------------------------------------------------------------------------------

/** A table's columns as its definition and later alters give them (an alter's column replaces one of the same name);
 * null when the definition's columns are unknown. */
export function columnsOf(def: TableDef | undefined): ColumnDef[] | null {
  if (def === undefined || def.columns === undefined) return null;
  const out = new Map(def.columns.map((c) => [c.name, c]));
  for (const a of def.alters ?? []) for (const c of a.columns) out.set(c.name, c);
  return [...out.values()];
}

/** The name without a schema ("public.invoices" → "invoices"), for matching an access to its definition. */
export const bareTable = (name: string): string => name.replace(/^["`]?\w+["`]?\.(?=["`]?\w)/, "").replace(/["`]/g, "");

export interface TablesInput {
  apis: PrApi[];
  /** Every table definition of the diffed repos (and the APIs' repos). */
  defs: Array<TableDef & { repo: string }>;
  /** Files new in the PR, "<repo>\0<file>". */
  newFiles: ReadonlySet<string>;
  /** Files changed (not new) in the PR, "<repo>\0<file>". */
  changedFiles: ReadonlySet<string>;
  /** Tables the new migrations create or alter (deploy facts), with their file. */
  migrations: Array<{ repo: string; file: string; created: string[]; altered: string[] }>;
}

/** The tables the PR creates or alters (new first), then every other table its APIs touch (by name). */
export function buildPrTables(input: TablesInput): PrTableFacts[] {
  const byName = new Map<string, TableDef & { repo: string }>();
  for (const d of [...input.defs].sort((a, b) => compare(a.file, b.file) || a.line - b.line)) {
    const k = bareTable(d.name);
    // The definition in a migration first (it holds the columns), else a model or schema file.
    const had = byName.get(k);
    if (had === undefined || (had.columns === undefined && d.columns !== undefined)) byName.set(k, d);
  }
  const out = new Map<string, PrTableFacts>();
  const add = (name: string, isNew: boolean, altered: boolean): void => {
    const k = bareTable(name);
    const had = out.get(k);
    if (had) {
      had.isNew ||= isNew;
      had.altered ||= altered && !had.isNew;
      return;
    }
    const def = byName.get(k);
    out.set(k, { name: k, isNew, altered: altered && !isNew, ...(def ? { file: def.file, line: def.line } : {}), columns: columnsOf(def), usedBy: [] });
  };
  for (const d of input.defs) {
    const key = `${d.repo}\0${d.file}`;
    if (input.newFiles.has(key) && d.source === "migration") add(d.name, true, false);
    for (const a of d.alters ?? []) {
      const ak = `${d.repo}\0${a.file}`;
      if (input.newFiles.has(ak) || input.changedFiles.has(ak)) add(d.name, false, true);
    }
  }
  for (const m of input.migrations) {
    for (const t of m.created) add(t, true, false);
    for (const t of m.altered) add(t, false, true);
  }
  for (const api of input.apis) for (const t of api.tables) add(t.table, false, false);
  for (const api of input.apis) {
    for (const t of api.tables) {
      const row = out.get(bareTable(t.table));
      if (row && !row.usedBy.includes(api.id)) row.usedBy.push(api.id);
    }
  }
  const rank = (t: PrTableFacts): number => (t.isNew ? 0 : t.altered ? 1 : 2);
  return [...out.values()].sort((a, b) => rank(a) - rank(b) || compare(a.name, b.name));
}

// ---- deploy -------------------------------------------------------------------------------------------------------

/** The tables a migration's text creates and alters: knex/Lucid `createTable('x'` / `tableName = 'x'` with
 * createTable(this.tableName…), `alterTable('x'` / `table('x'`, raw `CREATE TABLE [IF NOT EXISTS] x`,
 * `ALTER TABLE x`; views (`CREATE [OR REPLACE] VIEW x`) on their own. */
export function migrationTables(text: string): { created: string[]; altered: string[]; views: string[] } {
  const created = new Set<string>();
  const altered = new Set<string>();
  const views = new Set<string>();
  const tableName = /\btableName\s*=\s*["'`]([\w.]+)["'`]/.exec(text)?.[1];
  for (const m of text.matchAll(/\.createTable(?:IfNotExists)?\(\s*(?:["'`]([\w.]+)["'`]|this\.tableName)/g)) {
    const n = m[1] ?? tableName;
    if (n !== undefined) created.add(bareTable(n));
  }
  for (const m of text.matchAll(/\.(?:alterTable|table)\(\s*(?:["'`]([\w.]+)["'`]|this\.tableName)/g)) {
    const n = m[1] ?? tableName;
    if (n !== undefined) altered.add(bareTable(n));
  }
  for (const m of text.matchAll(/\bcreate\s+(?:unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?["`]?([\w.]+)["`]?/gi)) created.add(bareTable(m[1]!));
  for (const m of text.matchAll(/\bcreate\s+(?:or\s+replace\s+)?(?:materialized\s+)?view\s+(?:if\s+not\s+exists\s+)?["`]?([\w.]+)["`]?/gi)) views.add(bareTable(m[1]!));
  for (const m of text.matchAll(/\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?["`]?([\w.]+)["`]?/gi)) altered.add(bareTable(m[1]!));
  for (const c of [...created, ...views]) altered.delete(c);
  return { created: [...created].sort(compare), altered: [...altered].sort(compare), views: [...views].sort(compare) };
}

const ENV_WITH_DEFAULT = [
  /\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]*)(?:\s*(?:\?\?|\|\|)\s*(["'`][^"'`]*["'`]|-?\d[\d.]*|true|false))?/g,
  /\bprocess\.env\[\s*["'`]([A-Za-z_][A-Za-z0-9_]*)["'`]\s*\](?:\s*(?:\?\?|\|\|)\s*(["'`][^"'`]*["'`]|-?\d[\d.]*|true|false))?/g,
  /\bimport\.meta\.env\.([A-Za-z_][A-Za-z0-9_]*)(?:\s*(?:\?\?|\|\|)\s*(["'`][^"'`]*["'`]|-?\d[\d.]*|true|false))?/g,
  /\b[Ee]nv\.get\(\s*["'`]([A-Za-z_][A-Za-z0-9_]*)["'`]\s*(?:,\s*(["'`][^"'`]*["'`]|-?\d[\d.]*|true|false))?/g,
  /\bos\.(?:getenv\(|environ\.get\()\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*(?:,\s*(["'][^"']*["']|-?\d[\d.]*))?/g,
];

/** Env reads on one line, with the literal default when there is one (`env.get('X', 'd')`, `process.env.X ?? 'd'`). */
export function envReadsIn(line: string): Array<{ name: string; default?: string }> {
  const out: Array<{ name: string; default?: string }> = [];
  for (const re of ENV_WITH_DEFAULT) {
    for (const m of line.matchAll(re)) {
      const d = m[2]?.replace(/^["'`]|["'`]$/g, "");
      if (!out.some((x) => x.name === m[1])) out.push({ name: m[1]!, ...(d !== undefined ? { default: d.slice(0, 40) } : {}) });
    }
  }
  return out;
}

export function emptyDeploy(): PrDeployFacts {
  return { migrations: [], env: [] };
}

// ---- sources ------------------------------------------------------------------------------------------------------

/** A heading that reads like the reason for the work. */
const WHY_HEADING = /\b(?:problems?|why|background|goals?|context|motivation)\b/i;

const clipText = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** The sections of a Markdown file whose heading reads like problem / why / background / goal / context /
 * motivation: the heading and the first API_LIMITS.sectionLines lines under it (to the next heading of the same or a
 * higher level). Fenced code is skipped when looking for headings. */
export function whySections(text: string): Array<{ heading: string; text: string }> {
  const lines = text.split(/\r?\n/);
  const heads: Array<{ i: number; level: number; title: string }> = [];
  let fence = false;
  lines.forEach((l, i) => {
    if (/^\s*(?:```|~~~)/.test(l)) fence = !fence;
    if (fence) return;
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(l);
    if (m) heads.push({ i, level: m[1]!.length, title: m[2]!.trim() });
  });
  const out: Array<{ heading: string; text: string }> = [];
  heads.forEach((h, k) => {
    if (!WHY_HEADING.test(h.title)) return;
    const next = heads.slice(k + 1).find((x) => x.level <= h.level);
    const body = lines.slice(h.i + 1, next ? next.i : lines.length);
    while (body.length > 0 && body[0]!.trim() === "") body.shift();
    const kept = body.slice(0, API_LIMITS.sectionLines).join("\n").trimEnd();
    if (kept === "") return;
    out.push({ heading: h.title, text: clipText(kept, API_LIMITS.sourceChars) });
  });
  return out;
}

/** The PR's sources: its doc sections (files in order), its commits (oldest first), then its description. */
export function buildSources(input: {
  docs: Array<{ path: string; text: string }>;
  commits: Array<{ sha: string; message: string }>;
  body?: string;
}): PrSource[] {
  const out: PrSource[] = [];
  const ids = new Set<string>();
  const push = (s: PrSource): void => {
    if (ids.has(s.id)) return;
    ids.add(s.id);
    out.push(s);
  };
  let docs = 0;
  for (const d of [...input.docs].sort((a, b) => compare(a.path, b.path))) {
    for (const sec of whySections(d.text)) {
      if (docs >= API_LIMITS.docSources) break;
      docs++;
      push({ id: `doc:${d.path}#${sec.heading}`, label: `${d.path} — ${sec.heading}`, text: sec.text });
    }
  }
  for (const c of input.commits.slice(0, API_LIMITS.commitSources)) {
    const message = c.message.trim();
    if (message === "") continue;
    const subject = message.split("\n")[0]!.trim();
    push({ id: `commit:${c.sha.slice(0, 7)}`, label: `Commit ${c.sha.slice(0, 7)}: ${clipText(subject, 120)}`, text: clipText(message, API_LIMITS.sourceChars) });
  }
  const body = input.body?.trim();
  if (body) push({ id: "pr:body", label: "PR description", text: clipText(body, API_LIMITS.bodyChars) });
  return out;
}
