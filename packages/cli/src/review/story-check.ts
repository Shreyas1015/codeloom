import { z } from "zod";
import { bareTable } from "./apis.js";
import type { PrApi, PrSource, PrTableFacts } from "./types.js";

// 0.7 story §3: the words Claude writes for a PR (problem, what it does, the journey, one page per API, the tables)
// and the 8 checks that hold every word to the facts before it is saved. Pure: the facts come in as data.

/** Word and count limits of §3. */
export const STORY_WORDS = {
  problemSentences: 3, problemWords: 70,
  doesMin: 2, doesMax: 5, doesWords: 20,
  journeyMin: 3, journeyMax: 8, who: 6, what: 10, happens: 40, before: 40,
  notInJourneyWhy: 20, groupName: 12, groupNote: 25,
  title: 8, apiWho: 20, exampleLines: 30, exampleNote: 25,
  stepsMin: 2, stepsMax: 8, stepWords: 25, stepData: 12,
  fieldExample: 12, fieldMeaning: 20, replyText: 25, replyLines: 30, errorMeaning: 20,
  tableAbout: 25,
  changedSentences: 2, changedWords: 40,
  pageTitle: 10,
} as const;

/** C0/C1 control characters; `block` text may keep newlines and tabs. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const CONTROL_BLOCK = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
const line = (max: number) => z.string().max(max).refine((v) => !CONTROL.test(v), "must not contain a control character (newline, escape, …)");
const block = (max: number) => z.string().max(max).refine((v) => !CONTROL_BLOCK.test(v), "must not contain a control character other than a newline or tab");
const Id = z.string().max(300);

export const StorySchema = z
  .object({
    title: line(300).optional()
      .describe("The page's title: what this PR does for people, ≤ 10 plain words. No ticket keys (ABC-123), no commit prefix (feat(x):)."),
    problem: z.object({ text: z.array(line(800)).max(10), from: z.array(Id).max(20) }).strict().optional()
      .describe("What was painful before this PR: ≤ 3 sentences (one per item), ≤ 70 words, quoted from the sources in `from` (source ids, at least one)."),
    does: z.array(line(400)).max(10).optional().describe("What this PR does: 2–5 bullets of ≤ 20 plain words."),
    journey: z
      .array(
        z.object({
          who: line(200), what: line(300), happens: line(800),
          before: line(800).optional(), beforeFrom: z.array(Id).max(20).optional(),
          apis: z.array(Id).max(60), auto: z.boolean().optional(),
        }).strict(),
      )
      .max(20)
      .optional()
      .describe("3–8 steps of made-up people using the feature, in plain words (who ≤ 6, what ≤ 10, happens ≤ 40 words); apis = the API ids the step calls; auto = the server does it on its own."),
    notInJourney: z.array(z.object({ api: Id, why: line(300) }).strict()).max(60).optional().describe("New APIs no journey step calls, each with why (≤ 20 words)."),
    groups: z.array(z.object({ name: line(200), note: line(400).optional(), apis: z.array(Id).max(60) }).strict()).max(40).optional()
      .describe("The APIs grouped as a person meets them, e.g. \"Opening the invoices screen\"."),
    apis: z
      .record(
        Id,
        z.object({
          title: line(200), who: line(400),
          changed: line(600).optional().describe("Only for an API that existed before this PR (required for those): what this PR changes in it, 1–2 plain sentences."),
          example: z.object({ request: block(4000), note: line(400).optional() }).strict().optional(),
          steps: z.array(z.object({ stops: z.array(Id).max(16), text: line(400), data: line(200).optional() }).strict()).max(20),
          db: z.array(z.object({ table: line(300), op: line(40), fields: z.array(z.object({ name: line(300), example: line(300), meaning: line(400) }).strict()).max(100) }).strict()).max(30).optional(),
          reply: z.object({ example: block(4000).optional(), text: line(400).optional() }).strict().optional(),
          errors: z.array(z.object({ code: line(100), meaning: line(400) }).strict()).max(60).optional(),
        }).strict(),
      )
      .optional()
      .describe("One page per API id: title ≤ 8 words, who calls it ≤ 20, a made-up example request (≤ 30 lines), 2–8 steps of ≤ 25 words each citing its stop ids in call order, the fields of each table it uses (an entry for each table a new API writes), the reply (an example or a text, always), and its error codes."),
    tables: z.record(Id, z.object({ about: line(400), fields: z.record(Id, line(400)) }).strict()).optional()
      .describe("Per table name: a one-line `about` and the meaning of its columns."),
  })
  .strict();
export type Story = z.infer<typeof StorySchema>;

/** What a story is checked against (the kept story facts). */
export interface StoryCheckFacts {
  apis: PrApi[];
  tables: PrTableFacts[];
  sources: PrSource[];
}

const words = (s: string): number => s.trim().split(/\s+/).filter(Boolean).length;
const q = (s: string): string => JSON.stringify(s);

const HTTP_VERB = /\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g;
const PATH = /(?:^|[\s("'`])(\/[A-Za-z0-9_:{}.*-]+(?:\/[A-Za-z0-9_:{}.*-]*)*)/g;
const FILE_NAME = /\b[\w-]+\.(?:[cm]?[jt]sx?|py|rb|go|java|kt|php|sql|json|ya?ml|md|vue|svelte|cs|rs|sh|prisma|env)\b/gi;
const SNAKE = /\b[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+\b/g;
const CAMEL = /\b[a-z]+[A-Z][A-Za-z0-9]*\b/g;
const MEMBER = /\b[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+\(?/g;
const CALL = /\(\)/g;
/** Words only a developer uses: a plain-words field says what they mean instead. */
const TECH_WORD = /\b(?:end-?points?|middlewares?|payloads?|idempoten(?:t|cy)|race[- ]safe|race conditions?|back-?channel|mutex(?:es)?|upserts?|refactor(?:s|ed|ing)?|regex(?:es)?|callbacks?|async|stack ?traces?)\b/gi;
/** A ticket key (ABC-123) or a conventional-commit prefix (feat(auth):, fix:) — not a title for people. */
const TICKET_KEY = /\b[A-Z][A-Z0-9]+-\d+\b/;
const COMMIT_PREFIX = /^\s*(?:feat|fix|chore|docs|refactor|perf|test|build|ci|style|revert|release)(?:\([^)]*\))?!?:/i;

/** A fact name that cannot pass as a plain word (it has a digit, an underscore, a dot or an inner capital): one of
 * those in the overview is code. A plain word ("invoices", "status") is never refused for being a name too. */
const looksLikeCode = (name: string): boolean => /[\d_.$]|[a-z][A-Z]/.test(name);

/** The jargon in `text` (§3 check 6), each quoted once. */
export function jargonIn(text: string, factNames: readonly string[]): string[] {
  const found: string[] = [];
  const add = (s: string): void => {
    if (!found.includes(s)) found.push(s);
  };
  for (const m of text.matchAll(HTTP_VERB)) add(m[0]);
  for (const m of text.matchAll(PATH)) add(m[1]!);
  for (const m of text.matchAll(FILE_NAME)) add(m[0]);
  for (const m of text.matchAll(SNAKE)) add(m[0]);
  for (const m of text.matchAll(CAMEL)) add(m[0]);
  for (const m of text.matchAll(MEMBER)) if (!/^(?:e\.g|i\.e|etc)\b/i.test(m[0]) && /[a-z]\.[a-zA-Z]{2,}/.test(m[0])) add(m[0]);
  if (CALL.test(text)) add("()");
  CALL.lastIndex = 0;
  for (const m of text.matchAll(TECH_WORD)) add(m[0]);
  for (const n of factNames) {
    if (!looksLikeCode(n)) continue;
    const escaped = n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`).test(text)) add(n);
  }
  return found;
}

/** Every problem of `story` against `facts` (§3 checks 1–7), each tagged with its check, and the warnings of check 8.
 * `extra.whatItDoes` (the line under the page's title, saved beside the story) is held to the plain words too.
 * An empty `problems` list means the story may be saved. */
export function checkStory(story: Story, facts: StoryCheckFacts, extra: { whatItDoes?: string } = {}): { problems: string[]; warnings: string[] } {
  const problems: string[] = [];
  const warnings: string[] = [];
  const p = (check: string, where: string, what: string): void => {
    problems.push(`[${check}] ${where}: ${what}`);
  };
  const apiById = new Map(facts.apis.map((a) => [a.id, a]));
  const sourceIds = new Set(facts.sources.map((s) => s.id));
  const tableByName = new Map(facts.tables.map((t) => [bareTable(t.name), t]));
  const W = STORY_WORDS;

  // 1. Ids.
  const knownApi = (where: string, id: string): void => {
    if (!apiById.has(id)) p("ids", where, `no API ${q(id)} in this PR (use the ids of the packet's apis)`);
  };
  const knownSources = (where: string, ids: readonly string[]): void => {
    for (const id of ids) if (!sourceIds.has(id)) p("ids", where, `no source ${q(id)} (use the ids of the packet's sources)`);
  };
  if (story.problem) knownSources("problem.from", story.problem.from);
  (story.journey ?? []).forEach((j, i) => {
    j.apis.forEach((a) => knownApi(`journey[${i}].apis`, a));
    knownSources(`journey[${i}].beforeFrom`, j.beforeFrom ?? []);
  });
  (story.notInJourney ?? []).forEach((n, i) => knownApi(`notInJourney[${i}].api`, n.api));
  (story.groups ?? []).forEach((g, i) => g.apis.forEach((a) => knownApi(`groups[${i}].apis`, a)));
  for (const [id, page] of Object.entries(story.apis ?? {})) {
    const api = apiById.get(id);
    if (!api) {
      knownApi(`apis`, id);
      continue;
    }
    const stopIds = new Set(api.stops.map((s) => s.id));
    page.steps.forEach((st, i) => {
      for (const s of st.stops) if (!stopIds.has(s)) p("ids", `apis.${id}.steps[${i}].stops`, `no stop ${q(s)} in this API (its stops are ${api.stops[0]?.id ?? "?"} to ${api.stops.at(-1)?.id ?? "?"}; see pr_api)`);
    });
  }

  // 2. Coverage.
  if (story.journey !== undefined && (story.title ?? "").trim() === "") p("coverage", "title", "give the page a title: what this PR does for people, ≤ 10 plain words");
  if (story.journey !== undefined) {
    const covered = new Set([...story.journey.flatMap((j) => j.apis), ...(story.notInJourney ?? []).filter((n) => n.why.trim() !== "").map((n) => n.api)]);
    for (const a of facts.apis) if (a.isNew && !covered.has(a.id)) p("coverage", "journey", `the new API ${q(a.id)} is in no journey step and not in notInJourney (add it to the step that calls it, or to notInJourney with why)`);
  }
  for (const [id, page] of Object.entries(story.apis ?? {})) if (page.steps.length === 0) p("coverage", `apis.${id}.steps`, "an API page needs its steps");
  for (const [id, page] of Object.entries(story.apis ?? {})) {
    const api = apiById.get(id);
    if (api && !api.isNew && (page.changed ?? "").trim() === "") p("coverage", `apis.${id}.changed`, "this API existed before: say in 1–2 plain sentences what this PR changes in it");
  }
  const noReply = Object.entries(story.apis ?? {})
    .filter(([, page]) => (page.reply?.example ?? "").trim() === "" && (page.reply?.text ?? "").trim() === "")
    .map(([id]) => id);
  if (noReply.length > 0) p("coverage", "apis", `give a reply (example or text) for ${noReply.map(q).join(", ")}`);
  // The pages and the tables: every new API has its page; every API page has a db entry for each table it writes; every new table
  // has its about and a meaning for every column.
  if (story.apis !== undefined || story.tables !== undefined) {
    const pages = story.apis ?? {};
    for (const a of facts.apis) {
      if (a.isNew && story.apis !== undefined && !Object.hasOwn(pages, a.id)) {
        p("coverage", "apis", `the new API ${q(a.id)} needs its page (title, who, steps, db, reply)`);
        continue;
      }
      if (!Object.hasOwn(pages, a.id)) continue;
      const described = new Set((pages[a.id]!.db ?? []).map((d) => bareTable(d.table)));
      for (const t of a.tables) {
        const writes = t.ops.filter((o) => o === "insert" || o === "update" || o === "delete");
        if (writes.length === 0 || described.has(bareTable(t.table))) continue;
        p("coverage", `apis.${a.id}.db`, `this ${a.isNew ? "new " : ""}API ${writes.map((o) => (o === "insert" ? "inserts into" : `${o}s`)).join(" and ")} ${q(t.table)}: add a db entry for it with the fields it writes`);
      }
    }
    const given = new Map(Object.entries(story.tables ?? {}).map(([name, t]) => [bareTable(name), t]));
    for (const t of facts.tables) {
      if (!t.isNew) continue;
      const cols = (t.columns ?? []).map((c) => c.name);
      const mine = given.get(bareTable(t.name));
      if (mine === undefined) {
        p("coverage", "tables", `the new table ${q(t.name)} needs tables[${q(t.name)}] with its about and a meaning for every column${cols.length > 0 ? ` (${cols.map(q).join(", ")})` : ""}`);
        continue;
      }
      const missing = cols.filter((c) => !Object.hasOwn(mine.fields, c) || mine.fields[c]!.trim() === "");
      if (missing.length > 0) p("coverage", `tables.${t.name}`, `the new table ${q(t.name)} needs a meaning for every column; missing: ${missing.map(q).join(", ")}`);
    }
  }

  // 3. Order.
  for (const [id, page] of Object.entries(story.apis ?? {})) {
    const api = apiById.get(id);
    if (!api) continue;
    const at = new Map(api.stops.map((s, i) => [s.id, i]));
    let last = -1;
    page.steps.forEach((st, i) => {
      const first = Math.min(...st.stops.map((s) => at.get(s) ?? Infinity));
      if (!Number.isFinite(first)) return;
      if (first < last) p("order", `apis.${id}.steps[${i}]`, `cites ${q(api.stops[first]!.id)}, which comes before a stop an earlier step cites: put the steps in call order`);
      last = Math.max(last, first);
    });
  }

  // 4. Database.
  const columnsOf = (table: string): Set<string> | null => {
    const cols = tableByName.get(bareTable(table))?.columns;
    return cols === null || cols === undefined ? null : new Set(cols.map((c) => c.name));
  };
  for (const [id, page] of Object.entries(story.apis ?? {})) {
    const api = apiById.get(id);
    if (!api) continue;
    const touched = new Set(api.tables.map((t) => bareTable(t.table)));
    (page.db ?? []).forEach((d, i) => {
      if (!touched.has(bareTable(d.table))) {
        p("database", `apis.${id}.db[${i}].table`, `this API does not touch ${q(d.table)} (it touches ${[...touched].map(q).join(", ") || "no table"})`);
        return;
      }
      const cols = columnsOf(d.table);
      if (cols === null) return;
      for (const f of d.fields) if (!cols.has(f.name)) p("database", `apis.${id}.db[${i}].fields`, `${q(f.name)} is not a column of ${q(d.table)}`);
    });
  }
  for (const [name, t] of Object.entries(story.tables ?? {})) {
    if (!tableByName.has(bareTable(name))) {
      p("database", "tables", `no table ${q(name)} in this PR (its tables: ${facts.tables.map((x) => q(x.name)).join(", ") || "none"})`);
      continue;
    }
    const cols = columnsOf(name);
    if (cols === null) continue;
    for (const f of Object.keys(t.fields)) if (!cols.has(f)) p("database", `tables.${name}.fields`, `${q(f)} is not a column of ${q(name)}`);
  }

  // 5. Errors.
  for (const [id, page] of Object.entries(story.apis ?? {})) {
    const api = apiById.get(id);
    if (!api) continue;
    const codes = new Set(api.errorCodes);
    (page.errors ?? []).forEach((e, i) => {
      if (!codes.has(e.code.trim())) p("errors", `apis.${id}.errors[${i}].code`, `${q(e.code)} is not in this API's code (its codes: ${api.errorCodes.map(q).join(", ") || "none"})`);
    });
  }

  // 6. Plain words.
  const factNames = [
    ...facts.tables.flatMap((t) => [t.name, ...(t.columns ?? []).map((c) => c.name)]),
    ...facts.apis.flatMap((a) => a.tables.flatMap((t) => [t.table, ...t.columns])),
  ];
  const plain = (where: string, text: string | undefined): void => {
    if (text === undefined) return;
    const bad = jargonIn(text, factNames);
    if (bad.length > 0) p("plain words", where, `say it without code words: ${bad.map(q).join(", ")}`);
  };
  plain("title", story.title);
  plain("whatItDoes", extra.whatItDoes);
  if (story.title !== undefined && (TICKET_KEY.test(story.title) || COMMIT_PREFIX.test(story.title))) {
    p("plain words", "title", "no ticket key or commit prefix: say what the PR does for people");
  }
  (story.problem?.text ?? []).forEach((t, i) => plain(`problem.text[${i}]`, t));
  (story.does ?? []).forEach((t, i) => plain(`does[${i}]`, t));
  for (const [id, page] of Object.entries(story.apis ?? {})) plain(`apis.${id}.changed`, page.changed);
  (story.journey ?? []).forEach((j, i) => {
    plain(`journey[${i}].who`, j.who);
    plain(`journey[${i}].what`, j.what);
    plain(`journey[${i}].happens`, j.happens);
    plain(`journey[${i}].before`, j.before);
  });

  // 7. Lengths and counts.
  const len = (where: string, text: string | undefined, max: number): void => {
    if (text === undefined) return;
    if (text.trim() === "") p("length", where, "is empty");
    else if (words(text) > max) p("length", where, `${words(text)} words, at most ${max}`);
  };
  const count = (where: string, n: number, min: number, max: number): void => {
    if (n < min || n > max) p("count", where, `${n} given, ${min === max ? `exactly ${min}` : `${min}–${max}`} expected`);
  };
  const lines = (where: string, text: string | undefined, max: number): void => {
    if (text === undefined) return;
    if (text.trim() === "") p("length", where, "is empty");
    else if (text.split("\n").length > max) p("length", where, `${text.split("\n").length} lines, at most ${max}`);
  };
  len("title", story.title, W.pageTitle);
  if (story.problem) {
    count("problem.text (sentences)", story.problem.text.length, 1, W.problemSentences);
    story.problem.text.forEach((t, i) => len(`problem.text[${i}]`, t, W.problemWords));
    const total = story.problem.text.reduce((n, t) => n + words(t), 0);
    if (total > W.problemWords) p("length", "problem.text", `${total} words, at most ${W.problemWords}`);
    if (story.problem.from.length === 0) p("count", "problem.from", "name at least one source the problem is quoted from");
  }
  if (story.does) {
    count("does", story.does.length, W.doesMin, W.doesMax);
    story.does.forEach((t, i) => len(`does[${i}]`, t, W.doesWords));
  }
  if (story.journey) {
    count("journey", story.journey.length, W.journeyMin, W.journeyMax);
    story.journey.forEach((j, i) => {
      len(`journey[${i}].who`, j.who, W.who);
      len(`journey[${i}].what`, j.what, W.what);
      len(`journey[${i}].happens`, j.happens, W.happens);
      len(`journey[${i}].before`, j.before, W.before);
      if (j.before !== undefined && (j.beforeFrom ?? []).length === 0) p("count", `journey[${i}].beforeFrom`, "\"before\" needs the source ids it comes from");
    });
  }
  (story.notInJourney ?? []).forEach((n, i) => len(`notInJourney[${i}].why`, n.why, W.notInJourneyWhy));
  (story.groups ?? []).forEach((g, i) => {
    len(`groups[${i}].name`, g.name, W.groupName);
    len(`groups[${i}].note`, g.note, W.groupNote);
    if (g.apis.length === 0) p("count", `groups[${i}].apis`, "a group needs at least one API");
  });
  for (const [id, page] of Object.entries(story.apis ?? {})) {
    const at = `apis.${id}`;
    len(`${at}.title`, page.title, W.title);
    len(`${at}.who`, page.who, W.apiWho);
    if (page.changed !== undefined) {
      len(`${at}.changed`, page.changed, W.changedWords);
      const sentences = page.changed.split(/[.!?]+(?:\s+|$)/).filter((x) => x.trim() !== "").length;
      if (sentences > W.changedSentences) p("count", `${at}.changed`, `${sentences} sentences, at most ${W.changedSentences}`);
    }
    if (page.example) {
      lines(`${at}.example.request`, page.example.request, W.exampleLines);
      len(`${at}.example.note`, page.example.note, W.exampleNote);
    }
    if (page.steps.length > 0) count(`${at}.steps`, page.steps.length, W.stepsMin, W.stepsMax);
    page.steps.forEach((st, i) => {
      len(`${at}.steps[${i}].text`, st.text, W.stepWords);
      len(`${at}.steps[${i}].data`, st.data, W.stepData);
      if (st.stops.length === 0) p("count", `${at}.steps[${i}].stops`, "a step needs at least one stop id");
    });
    (page.db ?? []).forEach((d, i) => {
      len(`${at}.db[${i}].op`, d.op, 3);
      d.fields.forEach((f, k) => {
        len(`${at}.db[${i}].fields[${k}].name`, f.name, 1);
        len(`${at}.db[${i}].fields[${k}].example`, f.example, W.fieldExample);
        len(`${at}.db[${i}].fields[${k}].meaning`, f.meaning, W.fieldMeaning);
      });
    });
    if (page.reply) {
      lines(`${at}.reply.example`, page.reply.example, W.replyLines);
      len(`${at}.reply.text`, page.reply.text, W.replyText);
    }
    (page.errors ?? []).forEach((e, i) => {
      len(`${at}.errors[${i}].code`, e.code, 1);
      len(`${at}.errors[${i}].meaning`, e.meaning, W.errorMeaning);
    });
  }
  for (const [name, t] of Object.entries(story.tables ?? {})) {
    len(`tables.${name}.about`, t.about, W.tableAbout);
    for (const [f, m] of Object.entries(t.fields)) len(`tables.${name}.fields.${f}`, m, W.fieldMeaning);
  }

  // 8. Request example (a warning only).
  for (const [id, page] of Object.entries(story.apis ?? {})) {
    const api = apiById.get(id);
    if (!api || api.requestFields.length === 0 || !page.example) continue;
    // the JSON body: the whole example, or what follows its request line (and header lines)
    const lines = page.example.request.split("\n");
    const at = lines.findIndex((l) => /^\s*[[{]/.test(l));
    if (at === -1) continue;
    let body: unknown;
    try {
      body = JSON.parse(lines.slice(at).join("\n"));
    } catch {
      continue;
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) continue;
    const known = new Set(api.requestFields);
    const extra = Object.keys(body).filter((k) => !known.has(k));
    if (extra.length > 0) warnings.push(`apis.${id}.example.request: ${extra.map(q).join(", ")} ${extra.length === 1 ? "is" : "are"} not among the fields the code reads (${api.requestFields.map(q).join(", ")}).`);
  }
  return { problems, warnings };
}
