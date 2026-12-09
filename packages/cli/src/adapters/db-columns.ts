// 0.7 §2a: the columns of a table, read from what defines it — knex/Lucid migrations, raw SQL DDL, Prisma, Drizzle,
// TypeORM, Lucid models and Mongoose schemas. Precision first: whatever cannot be read makes the columns unknown
// (absent), never a guess.
import ts from "typescript";
import type { ColumnDef, TableDef } from "../store/schemas.js";
import { compare } from "../util.js";
import { lineOf, stringValue } from "./ast.js";
import type { TableChangeDraft } from "./types.js";

/** A column change list, as one migration body states it. */
export type ColumnChange = Pick<TableChangeDraft, "add" | "drop" | "rename" | "modify">;

const DEFAULT_MAX = 40;

/** A default as written, clipped to 40 characters. */
export function clipDefault(text: string): string {
  const t = text.trim().replace(/\s+/g, " ");
  return t.length > DEFAULT_MAX ? `${t.slice(0, DEFAULT_MAX - 1)}…` : t;
}

/** Apply one change to a column list (a new list; the input is not changed). Added columns carry `file`
 * when it is given (a later migration's file). A drop or rename of a column the list does not have is ignored. */
export function applyColumnChange(columns: ColumnDef[], change: ColumnChange, file?: string): ColumnDef[] {
  let out = columns.map((c) => ({ ...c }));
  for (const name of change.drop) out = out.filter((c) => c.name !== name);
  for (const r of change.rename) {
    const c = out.find((x) => x.name === r.from);
    if (c) c.name = r.to;
  }
  for (const m of change.modify) {
    const c = out.find((x) => x.name === m.name);
    if (!c) continue;
    if (m.type !== undefined) c.type = m.type;
    if (m.nullable !== undefined) c.nullable = m.nullable;
    if (m.default !== undefined) c.default = m.default;
  }
  for (const a of change.add) {
    const added = file ? { ...a, file } : { ...a };
    const at = out.findIndex((c) => c.name === a.name);
    if (at >= 0) out[at] = added;
    else out.push(added);
  }
  return out;
}

// ------------------------------------------------------------------------------------------------
// knex / Lucid schema builder
// ------------------------------------------------------------------------------------------------

const KNEX_TYPES = new Set([
  "string", "text", "integer", "bigInteger", "bigint", "tinyint", "smallint", "mediumint", "float", "double", "decimal",
  "boolean", "date", "datetime", "dateTime", "time", "timestamp", "timestamptz", "binary", "json", "jsonb", "uuid",
  "enum", "enu", "specificType", "geometry", "geography", "point", "bit", "integer", "double", "real", "tsvector",
]);
/** Table-level calls that add or drop no column. */
const KNEX_SKIP = new Set([
  "index", "primary", "unique", "foreign", "dropForeign", "dropIndex", "dropUnique", "dropPrimary", "check", "dropChecks",
  "comment", "engine", "charset", "collate", "inherits", "queryContext", "setIndex", "dropFullText", "fullText",
]);

/** A knex default as written: a string's value, `now()` for `this.now()` / `knex.fn.now()`, else the source text. */
function knexDefault(arg: ts.Expression | undefined): string | undefined {
  if (!arg) return undefined;
  const s = stringValue(arg);
  if (s !== undefined) return clipDefault(s);
  if (ts.isCallExpression(arg) && ts.isPropertyAccessExpression(arg.expression) && arg.expression.name.text === "now") return "now()";
  return clipDefault(arg.getText());
}

function numberArg(e: ts.Expression | undefined): string | undefined {
  return e && ts.isNumericLiteral(e) ? e.text : undefined;
}

/** The type a knex column method writes: `string(40)`, `decimal(12,2)`, `enum(a|b)`, `text[]` (specificType). */
function knexType(method: string, args: readonly ts.Expression[]): string {
  if (method === "string") {
    const n = numberArg(args[1]);
    return n ? `string(${n})` : "string";
  }
  if (method === "decimal" || method === "float" || method === "double") {
    const p = numberArg(args[1]);
    const s = numberArg(args[2]);
    return p ? `${method}(${s ? `${p},${s}` : p})` : method;
  }
  if (method === "enum" || method === "enu") {
    const list = args[1];
    if (list && ts.isArrayLiteralExpression(list)) {
      const vals = list.elements.map((e) => stringValue(e));
      if (vals.length && vals.every((v) => v !== undefined)) return `enum(${vals.join("|")})`;
    }
    return "enum";
  }
  if (method === "specificType") return stringValue(args[1]) ?? "specificType";
  return method;
}

/** The calls of a chain `p.a(…).b(…).c(…)` rooted at the identifier `param`, innermost first; undefined when the
 * expression is anything else. */
function chainOn(expr: ts.Expression, param: string): Array<{ name: string; args: readonly ts.Expression[]; node: ts.CallExpression }> | undefined {
  const calls: Array<{ name: string; args: readonly ts.Expression[]; node: ts.CallExpression }> = [];
  let cur: ts.Expression = expr;
  while (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
    calls.push({ name: cur.expression.name.text, args: cur.arguments, node: cur });
    cur = cur.expression.expression;
  }
  if (!ts.isIdentifier(cur) || cur.text !== param || calls.length === 0) return undefined;
  return calls.reverse();
}

/** What a knex `createTable` / `alterTable` callback does to the columns; undefined when any statement in it is
 * something this cannot read (a helper call, a loop, an `if`), so the result is never a partial list. */
export function knexBody(fn: ts.Expression | ts.FunctionDeclaration | undefined, depth = 0): ColumnChange | undefined {
  if (!fn || !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn) || ts.isFunctionDeclaration(fn)) || !fn.body) return undefined;
  const p = fn.parameters[0];
  if (!p || !ts.isIdentifier(p.name)) return ts.isBlock(fn.body) && fn.body.statements.length === 0 ? { add: [], drop: [], rename: [], modify: [] } : undefined;
  const param = p.name.text;
  const exprs: ts.Expression[] = [];
  if (ts.isBlock(fn.body)) {
    for (const st of fn.body.statements) {
      if (ts.isEmptyStatement(st)) continue;
      if (!ts.isExpressionStatement(st)) return undefined;
      exprs.push(st.expression);
    }
  } else {
    exprs.push(fn.body);
  }
  const out: ColumnChange = { add: [], drop: [], rename: [], modify: [] };
  for (const e of exprs) {
    // `helper(table)`: a same-file function given the table builder adds what its own body adds.
    const helper = depth < 2 ? helperCalled(e, param) : undefined;
    if (helper) {
      const inner = knexBody(helper, depth + 1);
      if (!inner) return undefined;
      out.add.push(...inner.add);
      out.drop.push(...inner.drop);
      out.rename.push(...inner.rename);
      out.modify.push(...inner.modify);
      continue;
    }
    const chain = chainOn(e, param);
    if (!chain) return undefined;
    const [head, ...mods] = chain;
    const m = head!.name;
    const a = head!.args;
    if (KNEX_SKIP.has(m)) continue;
    if (m === "dropColumn" || m === "dropColumns") {
      const names = a.map((x) => stringValue(x));
      if (!names.length || names.some((n) => n === undefined)) return undefined;
      out.drop.push(...(names as string[]));
      continue;
    }
    if (m === "renameColumn") {
      const from = stringValue(a[0]);
      const to = stringValue(a[1]);
      if (from === undefined || to === undefined) return undefined;
      out.rename.push({ from, to });
      continue;
    }
    if (m === "dropTimestamps") {
      out.drop.push("created_at", "updated_at");
      continue;
    }
    if (m === "setNullable" || m === "dropNullable") {
      const name = stringValue(a[0]);
      if (name === undefined) return undefined;
      out.modify.push({ name, nullable: m === "setNullable" });
      continue;
    }
    const line = lineOf(head!.node);
    if (m === "timestamps") {
      const tz = a[0]?.kind === ts.SyntaxKind.TrueKeyword;
      const now = a[1]?.kind === ts.SyntaxKind.TrueKeyword;
      const camel = a[2]?.kind === ts.SyntaxKind.TrueKeyword;
      for (const name of camel ? ["createdAt", "updatedAt"] : ["created_at", "updated_at"]) {
        out.add.push({ name, type: tz ? "timestamp" : "datetime", nullable: !now, ...(now ? { default: "now()" } : {}), line });
      }
      continue;
    }
    let col: ColumnDef;
    if (m === "increments" || m === "bigIncrements") {
      const name = a[0] === undefined ? "id" : stringValue(a[0]);
      if (name === undefined) return undefined;
      col = { name, type: m, nullable: false, line };
    } else if (KNEX_TYPES.has(m)) {
      const name = stringValue(a[0]);
      if (name === undefined) return undefined;
      col = { name, type: knexType(m, a), nullable: true, line };
    } else {
      return undefined;
    }
    let alter = false;
    for (const mod of mods) {
      if (mod.name === "notNullable" || mod.name === "primary") col.nullable = false;
      else if (mod.name === "nullable") col.nullable = true;
      else if (mod.name === "defaultTo") {
        const d = knexDefault(mod.args[0]);
        if (d !== undefined) col.default = d;
      } else if (mod.name === "alter") alter = true;
    }
    if (alter) {
      const { line: _l, ...rest } = col;
      out.modify.push(rest);
    } else {
      out.add.push(col);
    }
  }
  return out;
}

/** The same-file function `e` calls with the table builder as its only argument (`stamps(table)`): a function
 * declaration or a `const` arrow / function expression of that name, when exactly one exists in the file. */
function helperCalled(e: ts.Expression, param: string): ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression | undefined {
  if (!ts.isCallExpression(e) || !ts.isIdentifier(e.expression) || e.arguments.length !== 1) return undefined;
  const a = e.arguments[0]!;
  if (!ts.isIdentifier(a) || a.text !== param) return undefined;
  const name = e.expression.text;
  const found: Array<ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression> = [];
  const visit = (n: ts.Node) => {
    if (ts.isFunctionDeclaration(n) && n.name?.text === name) found.push(n);
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name && n.initializer
      && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))) found.push(n.initializer);
    n.forEachChild(visit);
  };
  visit(e.getSourceFile());
  return found.length === 1 ? found[0] : undefined;
}

/** The columns a `createTable` body leaves (its adds, then any drop/rename/alter in the same body). */
export function createdColumns(body: ColumnChange): ColumnDef[] {
  return applyColumnChange(body.add, { add: [], drop: body.drop, rename: body.rename, modify: body.modify });
}

/** True when `node` sits in a migration's `down` (a `down()` method or function, `exports.down = …`,
 * `down: () => …`): what it does undoes `up`, so it never shapes the columns. */
export function inDownMigration(node: ts.Node): boolean {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if ((ts.isMethodDeclaration(cur) || ts.isFunctionDeclaration(cur)) && cur.name && ts.isIdentifier(cur.name) && cur.name.text === "down") return true;
    if (ts.isPropertyAssignment(cur) && ts.isIdentifier(cur.name) && cur.name.text === "down") return true;
    if (ts.isBinaryExpression(cur) && cur.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isPropertyAccessExpression(cur.left) && cur.left.name.text === "down") return true;
  }
  return false;
}

/** Apply every migration's column changes to the tables (0.7 §2a), in file then line order. A change after a
 * table's own definition updates its columns (adds, drops, renames, alters); every change that adds columns is
 * listed in `alters`. A table only changed in the repo (created elsewhere) is added with unknown columns. A
 * model-declared table keeps its model's columns (the model states the current shape). Mutates `tables`. */
export function applyTableChanges(tables: Map<string, TableDef>, changes: readonly TableChangeDraft[]): void {
  const sorted = [...changes].sort((a, b) => compare(a.file, b.file) || a.line - b.line);
  for (const ch of sorted) {
    let def = tables.get(ch.table);
    if (!def) {
      def = { name: ch.table, file: ch.file, line: ch.line, source: "migration" };
      tables.set(ch.table, def);
    } else {
      def = { ...def };
      tables.set(ch.table, def);
    }
    if (ch.add.length) {
      def.alters = [...(def.alters ?? []), { file: ch.file, line: ch.line, columns: ch.add.map((c) => ({ ...c })) }];
    }
    const after = compare(ch.file, def.file) > 0 || (ch.file === def.file && ch.line > def.line);
    if (def.source === "model" || def.columns === undefined || !after) continue;
    if (ch.unknown) delete def.columns;
    else def.columns = applyColumnChange(def.columns, ch, ch.file === def.file ? undefined : ch.file);
  }
}

// ------------------------------------------------------------------------------------------------
// Raw SQL DDL: CREATE TABLE / ALTER TABLE, in .sql files and in raw(...) string and template literals
// ------------------------------------------------------------------------------------------------

/** SQL text with the source line of each character (so an expanded `${STAMPS}` keeps its own lines). */
export interface SqlText {
  text: string;
  lines: number[];
}

/** Stands for an interpolation that could not be read: a table or column it touches is unknown. */
const HOLE = "\u0000";

export function sqlTextOf(text: string, firstLine = 1): SqlText {
  const lines: number[] = new Array(text.length);
  let line = firstLine;
  for (let i = 0; i < text.length; i++) {
    lines[i] = line;
    if (text[i] === "\n") line++;
  }
  return { text, lines };
}

function concat(parts: SqlText[]): SqlText {
  return { text: parts.map((p) => p.text).join(""), lines: parts.flatMap((p) => p.lines) };
}

/** Same-file `const NAME = "…"` / `` const NAME = `…` `` declarations a SQL template may interpolate; a name
 * declared twice is left out (which one is meant cannot be told). */
export function sqlConsts(sf: ts.SourceFile): Map<string, ts.Expression> {
  const out = new Map<string, ts.Expression>();
  const twice = new Set<string>();
  const visit = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && ts.isVariableDeclarationList(n.parent)
      && (n.parent.flags & ts.NodeFlags.Const) !== 0
      && (ts.isStringLiteral(n.initializer) || ts.isNoSubstitutionTemplateLiteral(n.initializer) || ts.isTemplateExpression(n.initializer))) {
      if (out.has(n.name.text)) twice.add(n.name.text);
      out.set(n.name.text, n.initializer);
    }
    n.forEachChild(visit);
  };
  visit(sf);
  for (const n of twice) out.delete(n);
  return out;
}

/** The SQL of a string or template literal, raw as written, each `${NAME}` of a same-file const expanded (up
 * to 3 levels) and each `${this.x}` a class's literal property (via `classValue`); any other interpolation
 * becomes a hole. Undefined for anything but a literal. */
export function sqlTextOfNode(
  node: ts.Expression, consts: Map<string, ts.Expression>, classValue: (e: ts.Expression) => string | undefined, depth = 0,
): SqlText | undefined {
  const sf = node.getSourceFile();
  const lineAt = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const slice = (from: number, to: number) => sqlTextOf(sf.text.slice(from, to), lineAt(from));
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return slice(node.getStart(sf) + 1, node.end - 1);
  if (!ts.isTemplateExpression(node)) return undefined;
  const parts: SqlText[] = [];
  let cursor = node.getStart(sf) + 1;
  for (const span of node.templateSpans) {
    const exprStart = span.expression.getStart(sf);
    const dollar = sf.text.lastIndexOf("${", exprStart);
    parts.push(slice(cursor, dollar));
    const e = span.expression;
    let sub: SqlText | undefined;
    if (ts.isIdentifier(e) && depth < 3) {
      const init = consts.get(e.text);
      if (init) sub = sqlTextOfNode(init, consts, classValue, depth + 1);
    } else {
      const v = classValue(e);
      if (v !== undefined) sub = { text: v, lines: new Array(v.length).fill(lineAt(exprStart)) };
    }
    parts.push(sub ?? { text: HOLE, lines: [lineAt(exprStart)] });
    cursor = span.literal.getStart(sf) + 1;
  }
  parts.push(slice(cursor, node.end - 1));
  return concat(parts);
}

/** Index of the ")" matching the "(" at `open` (quotes skipped); -1 when unbalanced. */
function matchParen(text: string, open: number): number {
  let depth = 0;
  let quote: string | undefined;
  for (let i = open; i < text.length; i++) {
    const ch = text[i]!;
    if (quote !== undefined) {
      if (ch === quote) quote = undefined;
    } else if (ch === "'" || ch === '"' || ch === "`") quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return i;
  }
  return -1;
}

/** The text with everything inside quotes and parentheses blanked (the parentheses themselves kept), so a
 * keyword search sees only the top level. Same length as the input. */
function topLevel(text: string): string {
  let out = "";
  let depth = 0;
  let quote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote !== undefined) {
      out += ch === quote ? ch : " ";
      if (ch === quote) quote = undefined;
    } else if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      out += ch;
    } else if (ch === "(") {
      out += depth === 0 ? "(" : " ";
      depth++;
    } else if (ch === ")") {
      depth--;
      out += depth === 0 ? ")" : " ";
    } else out += depth > 0 && ch !== "\n" ? " " : ch;
  }
  return out;
}

/** Split at top-level occurrences of `sep` (outside quotes and parentheses), with each piece's start offset. */
function splitTop(text: string, sep: string): Array<{ text: string; at: number }> {
  const flat = topLevel(text);
  const out: Array<{ text: string; at: number }> = [];
  let start = 0;
  for (let i = 0; i <= flat.length; i++) {
    if (i === flat.length || flat[i] === sep) {
      out.push({ text: text.slice(start, i), at: start });
      start = i + 1;
    }
  }
  return out;
}

const IDENT = String.raw`(?:"[^"]+"|\`[^\`]+\`|\[[^\]]+\]|[A-Za-z_][\w$]*)`;
const unquote = (s: string) => s.replace(/^["`[]|["`\]]$/g, "");
/** Keywords that end a column's type (at the top level). */
const TYPE_END = /\b(not|null|default|primary|references|check|unique|generated|constraint|collate|auto_increment|autoincrement|comment|on\s+update|identity)\b|\bas\s*\(/i;
const CONSTRAINT_ITEM = /^(constraint|primary\s+key|unique|check|foreign\s+key|exclude|index|key|fulltext|spatial|like|period)\b/i;

/** One column definition (`name type [constraints…]`) as a ColumnDef; "constraint" for a table constraint;
 * undefined when it holds an unreadable interpolation or no name. */
export function sqlColumn(item: string, line: number): ColumnDef | "constraint" | undefined {
  const t = item.trim();
  if (CONSTRAINT_ITEM.test(t)) return "constraint";
  if (t.includes(HOLE)) return undefined;
  const m = t.match(new RegExp(`^(${IDENT})\\s*`));
  if (!m) return undefined;
  const name = unquote(m[1]!);
  const rest = t.slice(m[0].length);
  const flat = topLevel(rest);
  const end = flat.search(TYPE_END);
  const type = (end < 0 ? rest : rest.slice(0, end)).trim().replace(/\s+/g, " ");
  const col: ColumnDef = { name, ...(type ? { type } : {}), line };
  const identity = /\bgenerated\s+(always|by\s+default)\s+as\s+identity\b/i.test(flat);
  col.nullable = !(/\bnot\s+null\b/i.test(flat) || /\bprimary\s+key\b/i.test(flat) || identity);
  if (/\bgenerated\s+always\s+as\s*\(/i.test(flat) || /(^|\s)as\s*\(/i.test(flat.replace(/\bgenerated\s+always\s+as\s*\(/i, ""))) {
    col.generated = true;
  }
  const d = flat.match(/(?<!\bby\s+)\bdefault\s+/i);
  if (d) {
    const from = d.index! + d[0].length;
    const after = flat.slice(from).search(/\b(not\s+null|null|primary|references|check|unique|generated|constraint|collate|on\s+update)\b/i);
    const raw = rest.slice(from, after < 0 ? rest.length : from + after).trim();
    const lit = raw.match(/^'((?:[^']|'')*)'$/);
    if (raw) col.default = clipDefault(lit ? lit[1]!.replace(/''/g, "'") : raw);
  }
  const c = flat.match(/\bcheck\s*\(/i);
  if (c) {
    const open = c.index! + c[0].length - 1;
    const close = matchParen(rest, open);
    const inner = close > 0 ? rest.slice(open + 1, close) : "";
    const e = inner.match(new RegExp(`^\\s*${IDENT}\\s+in\\s*\\(\\s*('(?:[^']|'')*'(?:\\s*,\\s*'(?:[^']|'')*')*)\\s*\\)\\s*$`, "i"));
    const col0 = inner.trim().match(new RegExp(`^(${IDENT})`));
    if (e && col0 && unquote(col0[1]!) === name) {
      const vals = [...e[1]!.matchAll(/'((?:[^']|'')*)'/g)].map((v) => v[1]!.replace(/''/g, "'"));
      col.type = `enum(${vals.join("|")})`;
    }
  }
  return col;
}

/** A table name from DDL: the last dotted part, unquoted; undefined when it holds a hole. */
function ddlName(raw: string): string | undefined {
  if (raw.includes(HOLE)) return undefined;
  return unquote(raw.split(".").pop()!);
}

export interface DdlCreate { name: string; line: number; columns?: ColumnDef[] }
export interface DdlChange extends ColumnChange { table: string; line: number; unknown?: boolean }

/** Every CREATE TABLE and ALTER TABLE in SQL text (comments already blanked, same length). */
export function parseDdl(st: SqlText): { creates: DdlCreate[]; changes: DdlChange[] } {
  const { text, lines } = st;
  const creates: DdlCreate[] = [];
  const changes: DdlChange[] = [];
  const lineAt = (i: number) => lines[Math.min(Math.max(i, 0), lines.length - 1)] ?? 1;
  const firstNonSpace = (s: string, at: number) => at + (s.length - s.trimStart().length);
  const name = `((?:${IDENT}|${HOLE})(?:\\.(?:${IDENT}|${HOLE}))*)`;
  const createRe = new RegExp(`\\bcreate\\s+(?:(?:global\\s+|local\\s+)?(?:temporary|temp)\\s+|unlogged\\s+)?table\\s+(?:if\\s+not\\s+exists\\s+)?${name}\\s*`, "gi");
  for (const m of text.matchAll(createRe)) {
    const table = ddlName(m[1]!);
    if (!table) continue;
    const open = m.index + m[0].length;
    const def: DdlCreate = { name: table, line: lineAt(m.index) };
    if (text[open] === "(") {
      const close = matchParen(text, open);
      if (close > 0) {
        const cols: ColumnDef[] = [];
        let known = true;
        for (const item of splitTop(text.slice(open + 1, close), ",")) {
          if (!item.text.trim()) continue;
          const c = sqlColumn(item.text, lineAt(open + 1 + firstNonSpace(item.text, item.at)));
          if (c === undefined) known = false;
          else if (c !== "constraint") cols.push(c);
        }
        if (known) def.columns = cols;
      }
    }
    creates.push(def);
  }
  const alterRe = new RegExp(`\\balter\\s+table\\s+(?:if\\s+exists\\s+)?(?:only\\s+)?${name}\\s+`, "gi");
  for (const m of text.matchAll(alterRe)) {
    const table = ddlName(m[1]!);
    if (!table) continue;
    const from = m.index + m[0].length;
    const semi = topLevel(text.slice(from)).indexOf(";");
    const body = text.slice(from, semi < 0 ? text.length : from + semi);
    const ch: DdlChange = { table, line: lineAt(m.index), add: [], drop: [], rename: [], modify: [] };
    for (const part of splitTop(body, ",")) {
      const a = part.text.trim();
      if (!a) continue;
      const line = lineAt(from + firstNonSpace(part.text, part.at));
      let x: RegExpMatchArray | null;
      if (/^add\s+(constraint|primary\s+key|unique|check|foreign\s+key|index|key|exclude)\b/i.test(a)) continue;
      if ((x = a.match(/^add\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?/i))) {
        const c = sqlColumn(a.slice(x[0].length), line);
        if (c === undefined) ch.unknown = true;
        else if (c !== "constraint") ch.add.push(c);
      } else if (/^drop\s+(constraint|default|not\s+null|index|primary|foreign|trigger)\b/i.test(a)) {
        continue;
      } else if ((x = a.match(new RegExp(`^drop\\s+(?:column\\s+)?(?:if\\s+exists\\s+)?(${IDENT}|${HOLE})`, "i")))) {
        if (x[1] === HOLE) ch.unknown = true;
        else ch.drop.push(unquote(x[1]!));
      } else if (/^rename\s+(to|constraint)\b/i.test(a)) {
        continue;
      } else if ((x = a.match(new RegExp(`^rename\\s+(?:column\\s+)?(${IDENT}|${HOLE})\\s+to\\s+(${IDENT}|${HOLE})`, "i")))) {
        if (x[1] === HOLE || x[2] === HOLE) ch.unknown = true;
        else ch.rename.push({ from: unquote(x[1]!), to: unquote(x[2]!) });
      } else if ((x = a.match(new RegExp(`^alter\\s+(?:column\\s+)?(${IDENT})\\s+(.*)$`, "is")))) {
        const col = unquote(x[1]!);
        const what = x[2]!.trim();
        let y: RegExpMatchArray | null;
        if ((y = what.match(/^(?:set\s+data\s+)?type\s+(.+?)(?:\s+using\b[\s\S]*)?$/i))) ch.modify.push({ name: col, type: y[1]!.trim().replace(/\s+/g, " ") });
        else if (/^set\s+not\s+null\b/i.test(what)) ch.modify.push({ name: col, nullable: false });
        else if (/^drop\s+not\s+null\b/i.test(what)) ch.modify.push({ name: col, nullable: true });
        else if ((y = what.match(/^set\s+default\s+([\s\S]+)$/i))) {
          const lit = y[1]!.trim().match(/^'((?:[^']|'')*)'$/);
          ch.modify.push({ name: col, default: clipDefault(lit ? lit[1]!.replace(/''/g, "'") : y[1]!) });
        }
      } else if (a.includes(HOLE)) {
        ch.unknown = true;
      }
    }
    if (ch.unknown || ch.add.length || ch.drop.length || ch.rename.length || ch.modify.length) changes.push(ch);
  }
  return { creates, changes };
}

/** True when SQL text may hold DDL this reads (a cheap test before parsing). */
export function looksLikeDdl(text: string): boolean {
  return /\b(create|alter)\s+(?:[a-z]+\s+){0,3}table\b/i.test(text);
}

// ------------------------------------------------------------------------------------------------
// Prisma, Drizzle, TypeORM, Lucid models, Mongoose
// ------------------------------------------------------------------------------------------------

const PRISMA_SCALARS = new Set(["String", "Int", "BigInt", "Float", "Decimal", "Boolean", "DateTime", "Json", "Bytes"]);

/** The `enum X { A B }`, `model X`, `type X` (composite) and `view X` names of a Prisma schema. */
export function prismaNames(content: string): { enums: Map<string, string[]>; models: Set<string>; types: Set<string> } {
  const enums = new Map<string, string[]>();
  for (const m of content.matchAll(/^enum\s+(\w+)\s*\{([\s\S]*?)^\}/gm)) {
    const vals = m[2]!.split("\n").map((l) => l.replace(/\/\/.*$/, "").trim()).filter((l) => l && !l.startsWith("@"))
      .map((l) => l.split(/\s+/)[0]!);
    enums.set(m[1]!, vals);
  }
  const models = new Set([...content.matchAll(/^(?:model|view)\s+(\w+)\s*\{/gm)].map((m) => m[1]!));
  const types = new Set([...content.matchAll(/^type\s+(\w+)\s*\{/gm)].map((m) => m[1]!));
  return { enums, models, types };
}

/** A Prisma model's columns (fields; relation fields are not columns); undefined when a field's type is unknown. */
export function prismaColumns(
  body: string, firstLine: number, names: ReturnType<typeof prismaNames>, fields: Record<string, string> = {},
): ColumnDef[] | undefined {
  const out: ColumnDef[] = [];
  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!.replace(/\/\/.*$/, "").trim();
    if (!l || l.startsWith("@@")) continue;
    const m = l.match(/^(\w+)\s+(\w+(?:\([^)]*\))?)(\[\])?(\?)?\s*(.*)$/);
    if (!m) return undefined;
    const [, field, base, list, opt, attrs] = m as unknown as [string, string, string, string | undefined, string | undefined, string];
    if (names.models.has(base)) continue;
    let type: string;
    if (PRISMA_SCALARS.has(base) || base.startsWith("Unsupported(") || names.types.has(base)) type = base;
    else if (names.enums.has(base)) type = `enum(${names.enums.get(base)!.join("|")})`;
    else return undefined;
    const dbType = attrs.match(/@db\.(\w+(?:\([^)]*\))?)/);
    if (dbType && !names.enums.has(base)) type = dbType[1]!;
    if (list) type += "[]";
    const map = attrs.match(/@map\(\s*"([^"]+)"\s*\)/);
    const col: ColumnDef = { name: map ? map[1]! : field, type, nullable: !!opt, line: firstLine + i };
    fields[field] = col.name;
    const def = attrs.indexOf("@default(");
    if (def >= 0) {
      const open = def + "@default".length;
      const close = matchParen(attrs, open);
      if (close > 0) {
        const raw = attrs.slice(open + 1, close).trim();
        const lit = raw.match(/^"((?:[^"\\]|\\.)*)"$/);
        col.default = clipDefault(lit ? lit[1]! : raw);
      }
    }
    out.push(col);
  }
  return out;
}

/** The value of `{ key: <numeric literal> }` in an options object. */
function numProp(obj: ts.Expression | undefined, key: string): string | undefined {
  if (!obj || !ts.isObjectLiteralExpression(obj)) return undefined;
  for (const p of obj.properties) {
    if (ts.isPropertyAssignment(p) && p.name.getText().replace(/['"]/g, "") === key && ts.isNumericLiteral(p.initializer)) return p.initializer.text;
  }
  return undefined;
}

function propOf(obj: ts.ObjectLiteralExpression | undefined, key: string): ts.Expression | undefined {
  if (!obj) return undefined;
  for (const p of obj.properties) {
    if (ts.isPropertyAssignment(p) && p.name.getText().replace(/['"]/g, "") === key) return p.initializer;
  }
  return undefined;
}

const isTrue = (e: ts.Expression | undefined) => e?.kind === ts.SyntaxKind.TrueKeyword;
const isFalse = (e: ts.Expression | undefined) => e?.kind === ts.SyntaxKind.FalseKeyword;

/** Same-file `const x = pgEnum("name", ["a", "b"])` / `mysqlEnum` values, by const name. */
export function drizzleEnums(sf: ts.SourceFile): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const visit = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && ts.isCallExpression(n.initializer)
      && ts.isIdentifier(n.initializer.expression) && /^(pgEnum|mysqlEnum)$/.test(n.initializer.expression.text)) {
      const arr = n.initializer.arguments[1];
      if (arr && ts.isArrayLiteralExpression(arr)) {
        const vals = arr.elements.map((e) => stringValue(e));
        if (vals.every((v) => v !== undefined)) out.set(n.name.text, vals as string[]);
      }
    }
    n.forEachChild(visit);
  };
  visit(sf);
  return out;
}

/** A Drizzle table object's columns (`{ id: serial("id").primaryKey(), … }`); undefined when a column's name
 * cannot be read (a camelCase key with no name argument depends on the client's `casing` option). */
export function drizzleColumns(obj: ts.Expression | undefined, enums: Map<string, string[]>): ColumnDef[] | undefined {
  if (!obj || !ts.isObjectLiteralExpression(obj)) return undefined;
  const out: ColumnDef[] = [];
  for (const p of obj.properties) {
    if (!ts.isPropertyAssignment(p) || !(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) return undefined;
    const key = p.name.text;
    const mods: Array<{ name: string; args: readonly ts.Expression[] }> = [];
    let cur: ts.Expression = p.initializer;
    while (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
      mods.unshift({ name: cur.expression.name.text, args: cur.arguments });
      cur = cur.expression.expression;
    }
    if (!ts.isCallExpression(cur) || !ts.isIdentifier(cur.expression)) return undefined;
    const builder = cur.expression.text;
    const named = stringValue(cur.arguments[0]);
    const name = named ?? (/[A-Z]/.test(key) ? undefined : key);
    if (name === undefined) return undefined;
    const opts = named !== undefined ? cur.arguments[1] : cur.arguments[0];
    let type = builder;
    if (enums.has(builder)) type = `enum(${enums.get(builder)!.join("|")})`;
    else if (builder === "mysqlEnum" && cur.arguments[1] && ts.isArrayLiteralExpression(cur.arguments[1])) {
      type = `enum(${cur.arguments[1].elements.map((e) => stringValue(e) ?? "?").join("|")})`;
    } else {
      const len = numProp(opts, "length");
      const prec = numProp(opts, "precision");
      const scale = numProp(opts, "scale");
      if (len) type = `${builder}(${len})`;
      else if (prec) type = `${builder}(${scale ? `${prec},${scale}` : prec})`;
    }
    const col: ColumnDef = { name, type, nullable: true, line: lineOf(p) };
    for (const m of mods) {
      if (m.name === "notNull" || m.name === "primaryKey") col.nullable = false;
      else if (m.name === "default") {
        const d = knexDefault(m.args[0]);
        if (d !== undefined) col.default = d;
      } else if (m.name === "defaultNow") col.default = "now()";
      else if (m.name === "generatedAlwaysAs") col.generated = true;
      else if (m.name === "array") col.type = `${col.type}[]`;
    }
    out.push(col);
  }
  return out;
}

const decoratorsOf = (n: ts.Node): readonly ts.Decorator[] => (ts.canHaveDecorators(n) ? (ts.getDecorators(n) ?? []) : []);
/** A decorator's name (`Column`, `column.dateTime`) and arguments (`[]` when it is not a call). */
function decoratorCall(d: ts.Decorator): { name: string; args: readonly ts.Expression[] } {
  const e = d.expression;
  return ts.isCallExpression(e) ? { name: e.expression.getText(), args: e.arguments } : { name: e.getText(), args: [] };
}

const TYPEORM_COLUMNS = new Set([
  "Column", "PrimaryColumn", "PrimaryGeneratedColumn", "CreateDateColumn", "UpdateDateColumn", "DeleteDateColumn",
  "VersionColumn", "ObjectIdColumn",
]);

/** A TypeORM entity's columns; undefined when it extends a class other than BaseEntity, embeds another entity, or
 * owns a relation whose join column has no literal name. */
export function typeormColumns(cls: ts.ClassDeclaration): ColumnDef[] | undefined {
  for (const h of cls.heritageClauses ?? []) {
    if (h.token === ts.SyntaxKind.ExtendsKeyword && h.types.some((t) => t.expression.getText() !== "BaseEntity")) return undefined;
  }
  const out: ColumnDef[] = [];
  for (const m of cls.members) {
    if (!ts.isPropertyDeclaration(m) || !ts.isIdentifier(m.name)) continue;
    const decs = decoratorsOf(m).map(decoratorCall);
    const colDec = decs.find((d) => TYPEORM_COLUMNS.has(d.name));
    const line = lineOf(m);
    if (colDec) {
      const [a0, a1] = colDec.args;
      if (a0 && (ts.isArrowFunction(a0) || ts.isFunctionExpression(a0))) return undefined; // embedded entity
      const opts = [a0, a1].find((x): x is ts.ObjectLiteralExpression => !!x && ts.isObjectLiteralExpression(x));
      const name = stringValue(propOf(opts, "name")) ?? m.name.text;
      let type = colDec.name === "Column" ? (stringValue(a0) ?? stringValue(propOf(opts, "type"))) : undefined;
      const len = numProp(opts, "length");
      if (type && len) type = `${type}(${len})`;
      const primary = colDec.name.startsWith("Primary") || isTrue(propOf(opts, "primary"));
      const col: ColumnDef = { name, ...(type ? { type } : {}), nullable: !primary && isTrue(propOf(opts, "nullable")), line };
      const d = knexDefault(propOf(opts, "default"));
      if (d !== undefined) col.default = d;
      out.push(col);
      continue;
    }
    const rel = decs.find((d) => d.name === "ManyToOne" || d.name === "OneToOne");
    if (!rel) continue;
    const join = decs.find((d) => d.name === "JoinColumn");
    if (!join && rel.name === "OneToOne") continue; // the inverse side owns no column
    const jopts = join?.args[0];
    const name = jopts && ts.isObjectLiteralExpression(jopts) ? stringValue(propOf(jopts, "name")) : undefined;
    if (name === undefined) return undefined;
    const ropts = rel.args.find((x): x is ts.ObjectLiteralExpression => ts.isObjectLiteralExpression(x));
    out.push({ name, nullable: !isFalse(propOf(ropts, "nullable")), line });
  }
  return out;
}

/** Lucid's default naming: snake_case of the property name. */
export function lucidSnake(name: string): string {
  return name.replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2").replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

/** A Lucid model's `@column` columns; undefined unless the class extends BaseModel itself and keeps the default
 * naming strategy (a mixin or another naming could add or rename columns). */
export function lucidColumns(cls: ts.ClassDeclaration): ColumnDef[] | undefined {
  const ext = (cls.heritageClauses ?? []).find((h) => h.token === ts.SyntaxKind.ExtendsKeyword);
  if (!ext || ext.types.length !== 1 || ext.types[0]!.expression.getText() !== "BaseModel") return undefined;
  const out: ColumnDef[] = [];
  for (const m of cls.members) {
    if (ts.isPropertyDeclaration(m) && m.name.getText() === "namingStrategy") return undefined;
    if (!ts.isPropertyDeclaration(m) || !ts.isIdentifier(m.name)) continue;
    const dec = decoratorsOf(m).map(decoratorCall).find((d) => /^column(\.(dateTime|date))?$/.test(d.name));
    if (!dec) continue;
    const opts = dec.args[0] && ts.isObjectLiteralExpression(dec.args[0]) ? dec.args[0] : undefined;
    const name = stringValue(propOf(opts, "columnName")) ?? lucidSnake(m.name.text);
    const type = dec.name === "column.dateTime" ? "datetime" : dec.name === "column.date" ? "date" : undefined;
    out.push({ name, ...(type ? { type } : {}), line: lineOf(m) });
  }
  return out;
}

/** A Mongoose schema's paths (nested objects as `a.b`), plus `_id`, timestamps and the version key as the schema
 * options make them; undefined when a path or an option cannot be read. */
export function mongooseColumns(schema: ts.NewExpression): ColumnDef[] | undefined {
  const [def, opts] = schema.arguments ?? [];
  if (!def || !ts.isObjectLiteralExpression(def)) return undefined;
  if (opts && !ts.isObjectLiteralExpression(opts)) return undefined;
  const out: ColumnDef[] = [];
  const schemaLine = lineOf(schema);
  const optProp = (key: string) => (opts && ts.isObjectLiteralExpression(opts) ? opts.properties.find((p) => p.name?.getText().replace(/['"]/g, "") === key) : undefined);
  const leaf = (name: string, value: ts.Expression, line: number): ColumnDef => {
    if (ts.isObjectLiteralExpression(value)) {
      const type = propOf(value, "type");
      const col: ColumnDef = { name, ...(type ? { type: type.getText().replace(/^(mongoose\.)?Schema\.Types\./, "") } : {}), line };
      const req = propOf(value, "required");
      if (req && (isTrue(req) || ts.isArrayLiteralExpression(req))) col.nullable = false;
      const d = knexDefault(propOf(value, "default"));
      if (d !== undefined) col.default = d;
      return col;
    }
    return { name, type: value.getText().replace(/^(mongoose\.)?Schema\.Types\./, ""), line };
  };
  const walkObj = (obj: ts.ObjectLiteralExpression, prefix: string): boolean => {
    for (const p of obj.properties) {
      if (!ts.isPropertyAssignment(p) || !(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) return false;
      const name = prefix + p.name.text;
      const v = p.initializer;
      if (ts.isObjectLiteralExpression(v) && !propOf(v, "type") && v.properties.length > 0) {
        if (!walkObj(v, `${name}.`)) return false;
      } else out.push(leaf(name, v, lineOf(p)));
    }
    return true;
  };
  const idOpt = optProp("_id");
  if (!(idOpt && ts.isPropertyAssignment(idOpt) && isFalse(idOpt.initializer)) && !def.properties.some((p) => p.name?.getText() === "_id")) {
    out.push({ name: "_id", type: "ObjectId", line: schemaLine });
  }
  if (!walkObj(def, "")) return undefined;
  const ts_ = optProp("timestamps");
  if (ts_) {
    if (!ts.isPropertyAssignment(ts_)) return undefined;
    const v = ts_.initializer;
    if (isTrue(v)) out.push({ name: "createdAt", type: "Date", line: lineOf(ts_) }, { name: "updatedAt", type: "Date", line: lineOf(ts_) });
    else if (ts.isObjectLiteralExpression(v)) {
      for (const [key, dflt] of [["createdAt", "createdAt"], ["updatedAt", "updatedAt"]] as const) {
        const x = propOf(v, key);
        if (x === undefined || isTrue(x)) out.push({ name: dflt, type: "Date", line: lineOf(ts_) });
        else if (stringValue(x) !== undefined) out.push({ name: stringValue(x)!, type: "Date", line: lineOf(ts_) });
        else if (!isFalse(x)) return undefined;
      }
    } else if (!isFalse(v)) return undefined;
  }
  const vk = optProp("versionKey");
  if (!vk) out.push({ name: "__v", type: "Number", line: schemaLine });
  else if (ts.isPropertyAssignment(vk) && stringValue(vk.initializer) !== undefined) out.push({ name: stringValue(vk.initializer)!, type: "Number", line: lineOf(vk) });
  else if (!(ts.isPropertyAssignment(vk) && isFalse(vk.initializer))) return undefined;
  return out;
}

// ------------------------------------------------------------------------------------------------
// 0.7 §2b: the columns one access touches (literal keys only)
// ------------------------------------------------------------------------------------------------

/** Literal property names of an object literal (`{ a: 1, "b": 2, c }`); spreads and computed keys are skipped. */
export function literalKeys(obj: ts.Expression | undefined): string[] {
  if (!obj || !ts.isObjectLiteralExpression(obj)) return [];
  const out: string[] = [];
  for (const p of obj.properties) {
    if ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p)) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) out.push(p.name.text);
    else if (ts.isShorthandPropertyAssignment(p)) out.push(p.name.text);
  }
  return out;
}

/** Keys of an object, or of every object in an array literal (`insert([{ a }, { b }])`). */
export function rowKeys(e: ts.Expression | undefined): string[] {
  if (e && ts.isArrayLiteralExpression(e)) return e.elements.flatMap((x) => literalKeys(x));
  return literalKeys(e);
}

/** String arguments, flattening array literals (`select("a", ["b", "c"])`). */
export function stringArgsOf(args: readonly ts.Expression[]): string[] {
  return args.flatMap((a) => (ts.isArrayLiteralExpression(a) ? a.elements.map((e) => stringValue(e)) : [stringValue(a)]))
    .filter((s): s is string => s !== undefined);
}

const KEY_METHODS = /^(insert|update|where|andWhere|orWhere|whereNot|andWhereNot|orWhereNot|merge|multiInsert)$/;
const FIRST_COL_METHODS = /^(where|andWhere|orWhere|whereNot|andWhereNot|orWhereNot|whereIn|whereNotIn|orWhereIn|orWhereNotIn|whereNull|whereNotNull|orWhereNull|orWhereNotNull|whereBetween|whereNotBetween|orWhereBetween|whereLike|whereILike|orderBy|increment|decrement|max|min|sum|avg|count|countDistinct|sumDistinct|avgDistinct|pluck|onConflict)$/;
const ALL_COL_METHODS = /^(select|columns|column|first|returning|distinct|groupBy)$/;
const JOIN_METHODS = /^(join|innerJoin|leftJoin|leftOuterJoin|rightJoin|rightOuterJoin|fullOuterJoin|crossJoin|joinRaw)$/;

/** A column reference as a bare column of `table` (or its alias): `"i.total as t"` -> "total"; undefined for `*`,
 * an expression, or (when `prefixedOnly`, i.e. a join is on the chain) any column not prefixed with the table. */
export function columnRef(ref: string, table: string | undefined, alias: string | undefined, prefixedOnly: boolean): string | undefined {
  const bare = ref.trim().split(/\s+as\s+/i)[0]!.trim().replace(/["`[\]]/g, "");
  const parts = bare.split(".");
  if (parts.length > 2) return undefined;
  if (parts.length === 2) {
    if (parts[0] !== table && parts[0] !== alias) return undefined;
  } else if (prefixedOnly) return undefined;
  const col = parts[parts.length - 1]!;
  return /^[A-Za-z_][\w$]*$/.test(col) ? col : undefined;
}

/** The columns a query-builder chain names after `start` (`.where("a", …).update({ b })`), in first-seen order. */
export function chainColumns(start: ts.CallExpression, table?: string, alias?: string, key: (k: string) => string = (k) => k): string[] {
  const calls: Array<{ name: string; args: readonly ts.Expression[] }> = [];
  let cur: ts.Node = start;
  while (ts.isPropertyAccessExpression(cur.parent) && ts.isCallExpression(cur.parent.parent) && cur.parent.parent.expression === cur.parent) {
    calls.push({ name: cur.parent.name.text, args: cur.parent.parent.arguments });
    cur = cur.parent.parent;
  }
  const joined = calls.some((c) => JOIN_METHODS.test(c.name));
  const out: string[] = [];
  const add = (ref: string) => {
    const c = columnRef(ref, table, alias, joined);
    if (c !== undefined && !out.includes(key(c))) out.push(key(c));
  };
  for (const c of calls) {
    if (KEY_METHODS.test(c.name)) rowKeys(c.args[0]).forEach(add);
    if (FIRST_COL_METHODS.test(c.name)) stringArgsOf(c.args.slice(0, 1)).forEach(add);
    if (ALL_COL_METHODS.test(c.name)) stringArgsOf(c.args).forEach(add);
  }
  return out;
}

const PRISMA_ARG_KEYS = ["data", "where", "select", "create", "update"];
const PRISMA_LOGIC = new Set(["AND", "OR", "NOT"]);
const PRISMA_RELATION_OPS = new Set([
  "connect", "connectOrCreate", "disconnect", "create", "createMany", "upsert", "update", "updateMany", "delete", "deleteMany",
  "some", "every", "none", "is", "isNot",
]);

/** The field names a Prisma call's argument names in `data` / `where` / `select` (and upsert's `create` / `update`):
 * literal keys, without AND/OR/NOT and nested relation writes or filters. */
export function prismaKeys(arg: ts.Expression | undefined): string[] {
  if (!arg || !ts.isObjectLiteralExpression(arg)) return [];
  const out: string[] = [];
  for (const k of PRISMA_ARG_KEYS) {
    const v = propOf(arg, k);
    const objs = v && ts.isArrayLiteralExpression(v) ? v.elements : v ? [v] : [];
    for (const o of objs) {
      if (!ts.isObjectLiteralExpression(o)) continue;
      for (const p of o.properties) {
        if (!(ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) || !(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) continue;
        const name = p.name.text;
        if (PRISMA_LOGIC.has(name) || out.includes(name)) continue;
        if (ts.isPropertyAssignment(p) && ts.isObjectLiteralExpression(p.initializer)
          && literalKeys(p.initializer).some((x) => PRISMA_RELATION_OPS.has(x))) continue;
        out.push(name);
      }
    }
  }
  return out;
}
