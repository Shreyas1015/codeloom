import type { Alias } from "../indexer/resolve-imports.js";
import { resolveImport } from "../indexer/resolve-imports.js";
import type { Confidence } from "../store/schemas.js";
import { compare } from "../util.js";
import type { Callee, CallSite, CodeSymbol, FileCodeIndex, ImportBinding, RepoCodeIndex } from "./code-index.js";
import { rtkHookEndpoint } from "./code-index.js";

export interface SymbolRef {
  repo: string;
  file: string;
  symbol: string;
}

export interface ResolvedCall {
  site: CallSite;
  target: SymbolRef;
  /** "exact" for import/new/this/DI/object; "guess" for the unique-method fallback; "param" for a
   * JSX reference (`via: "jsx-ref"`), a function handed over as a call argument (`via: "fn-arg"`), and for a handler read off a hook's result (`via: "hook"`, H10).
   * v0.2a §4, all "param": a class component's lifecycle method (`via: "lifecycle"`), a prop the component is given
   * at its JSX sites (`via: "jsx-prop"`), a connect()ed component's mapDispatchToProps entry (`via: "redux"`), an RTK
   * Query generated hook (`via: "rtk-hook"`), and any call to a createAsyncThunk payload creator. */
  confidence: Confidence;
  via: "local" | "import" | "barrel" | "new" | "this" | "di" | "object" | "unique-method" | "jsx-ref" | "fn-arg" | "hook"
    | "lifecycle" | "jsx-prop" | "redux" | "rtk-hook";
  /** Set when the target is an inline function a hook returns (H10): `target` is the hook, these are the
   * function's own lines inside it. */
  lines?: [number, number];
}

export interface RepoResolveInput {
  repo: string;
  index: RepoCodeIndex;
  files: Set<string>;
  aliases: Alias[];
}

export interface CallResolver {
  resolve(file: string, site: CallSite): ResolvedCall | null;
  callsFrom(ref: SymbolRef): ResolvedCall[];
  callersOf(ref: SymbolRef): Array<{ from: SymbolRef; call: ResolvedCall }>;
  resolveExport(file: string, exportedName: string): SymbolRef | null;
  /** What a plain identifier `name` binds to in `file`: a local function/class declared there, else a
   * named/default import chased through barrels. Null when it is neither (a global, a dotted name). */
  resolveName(file: string, name: string): SymbolRef | null;
  /** The cached per-file index this resolver was built over (used by linkUi / findHandler with symbolAt). */
  fileIndex(file: string): FileCodeIndex | undefined;
  /** Every file in the code index, in code-point order. */
  indexedFiles(): string[];
}

export const MAX_DEPTH = 6;
const BARREL_MAX_HOPS = 3;

export interface WalkStep {
  ref: SymbolRef;
  depth: number;
  via?: ResolvedCall;
  parent?: SymbolRef;
}

interface ExportHit {
  file: string;
  symbol: string;
  /** Number of export-* / export{}-from hops crossed to find this symbol (0 = declared in the start file). */
  hops: number;
  /** Reached through a default export wrapped by a call that is not a known HOC: at best "param". */
  param?: true;
}

/** Per-resolver state: the repo input plus caches built once (method-name map) or filled lazily
 * (resolveExportIn memo). */
interface Ctx extends RepoResolveInput {
  /** Method-name suffix -> the single method/object-method carrying it, or null when ambiguous. */
  methods: Map<string, { file: string; symbol: string } | null>;
  exportMemo: Map<string, ExportHit | null>;
  /** v0.2a §4: JSX attribute sites on component tags, by attribute name (built on first use). */
  jsxProps?: Map<string, Array<{ file: string; site: CallSite }>>;
  /** v0.2a §4: `<file>#<component>|<prop>` -> what the component is given as that prop (null: nothing / ambiguous;
   * also the in-progress mark that stops a prop handed on in a cycle). */
  propMemo: Map<string, SymbolRef | null>;
  /** Folder names a bare import may start from (built on first use). */
  localRoots?: Set<string>;
  /** Names some repo file exports (built on first use). */
  exportNames?: Set<string>;
}

function splitDotted(name: string): { base: string; rest: string } {
  const dot = name.indexOf(".");
  return dot < 0 ? { base: name, rest: "" } : { base: name.slice(0, dot), rest: name.slice(dot) };
}

/** Is `s` a function/class importable under `exportedName` (one of its recorded export names)? */
function exportedUnder(s: CodeSymbol, exportedName: string): boolean {
  return (s.kind === "function" || s.kind === "class") && !!s.exportNames?.includes(exportedName);
}

/** The class importable under `exportedName` (its own name, an alias, or "default"). */
function exportedClass(fi: FileCodeIndex, exportedName: string): CodeSymbol | undefined {
  return fi.symbols.find((s) => s.kind === "class" && exportedUnder(s, exportedName));
}

/** Object-literal names an export `base` can stand for: `export default {…}` methods are keyed
 * `default.*`, `module.exports = {…}` ones `exports.*` (which is also the CommonJS default export), and
 * `module.exports = obj` ones `obj.*` (recorded as the file's defaultObject). */
function objectBases(fi: FileCodeIndex, base: string): string[] {
  if (base !== "default") return [base];
  return fi.defaultObject !== undefined ? ["default", "exports", fi.defaultObject] : ["default", "exports"];
}

/** A dotted member ("Class.method" / "obj.method") declared in `fi` and reachable via an export.
 * The code index marks class methods `exported: false` (exported-ness lives on the class symbol),
 * while object-literal methods carry their own export flag. */
function exportedMember(fi: FileCodeIndex, base: string, rest: string): CodeSymbol | undefined {
  const cls = exportedClass(fi, base);
  if (cls) {
    const m = fi.symbols.find((s) => s.kind === "method" && s.name === cls.name + rest);
    if (m) return m;
  }
  // An exported instance (`export default new Lookup()`): its method is the class's.
  for (const ob of objectBases(fi, base)) {
    const m = instanceMethod(fi, ob, rest);
    if (m) return m;
  }
  for (const ob of objectBases(fi, base)) {
    const m = fi.symbols.find((s) => s.kind === "object-method" && s.exported && s.name === ob + rest);
    if (m) return m;
  }
  // v0.2a §4: `customersApi.useGetCustomerQuery` on an imported RTK Query api.
  return rest.indexOf(".", 1) < 0 ? rtkEndpointSymbol(fi, base, rest.slice(1)) : undefined;
}

/** `rest` (".find") on the class instance `fi` exports as `exportName`, when it declares that method. */
function instanceMethod(fi: FileCodeIndex, exportName: string, rest: string): CodeSymbol | undefined {
  const inst = fi.instances?.find((i) => i.export === exportName);
  return inst ? fi.symbols.find((s) => s.kind === "method" && s.name === inst.className + rest) : undefined;
}

/** A non-dotted export: a function/class exported under exactly that name (`export { a as b }` /
 * `module.exports = { b: impl }` map `b` to `a` / `impl`, never `a` / `impl` themselves), else a
 * CommonJS default-object member: `module.exports = { name() {} }` (`exports.name`) or
 * `module.exports = obj` (`obj.name`). */
function exportedPlain(fi: FileCodeIndex, exportedName: string): CodeSymbol | undefined {
  const plain = fi.symbols.find((s) => exportedUnder(s, exportedName));
  if (plain) return plain;
  // v0.2a §4: `export default connect(…)(Customer)` stands for Customer.
  if (exportedName === "default") {
    const w = fi.defaultWraps;
    return w === undefined ? undefined : fi.symbols.find((s) => s.name === w && s.binding && (s.kind === "class" || s.kind === "function"));
  }
  // v0.2a §4: `export const { useGetCustomerQuery } = api` -> the endpoint's query function.
  const hook = fi.rtkHooks?.find((h) => h.exported && h.local === exportedName);
  if (hook) {
    const ep = rtkEndpointSymbol(fi, hook.api, hook.key ?? hook.local);
    if (ep) return ep;
  }
  const bases = fi.defaultObject !== undefined ? ["exports", fi.defaultObject] : ["exports"];
  for (const b of bases) {
    const m = fi.symbols.find((s) => s.kind === "object-method" && s.exported && s.name === `${b}.${exportedName}`);
    if (m) return m;
  }
  // `require("./lookup").find()` on `module.exports = new Lookup()`.
  return instanceMethod(fi, "exports", `.${exportedName}`);
}

/** v0.2a §4: the `query` function of the RTK Query endpoint that generated hook `hook` of api `api` stands for. */
function rtkEndpointSymbol(fi: FileCodeIndex, api: string, hook: string): CodeSymbol | undefined {
  const want = rtkHookEndpoint(hook);
  if (!want || !fi.rtkEndpoints?.some((e) => e.api === api && e.endpoint === want.endpoint && e.kind === want.kind)) return undefined;
  return fi.symbols.find((s) => s.name === `${api}.${want.endpoint}` && s.factory === "rtk-query");
}

/** Follow `exportedName` (possibly dotted, e.g. "CustomerService.create") through `export *` / named
 * re-exports starting at `file`, up to BARREL_MAX_HOPS files beyond the start. Direct declarations
 * always win before any re-export is followed. `export *` never forwards `default`. Memoized per
 * (file, name, hops). */
function resolveExportIn(ctx: Ctx, file: string, exportedName: string, hops: number): ExportHit | null {
  const key = `${hops}\0${file}\0${exportedName}`;
  const memo = ctx.exportMemo.get(key);
  if (memo !== undefined) return memo;
  ctx.exportMemo.set(key, null); // cycle guard while computing
  const hit = resolveExportUncached(ctx, file, exportedName, hops);
  ctx.exportMemo.set(key, hit);
  return hit;
}

function resolveExportUncached(ctx: Ctx, file: string, exportedName: string, hops: number): ExportHit | null {
  const { index, files, aliases } = ctx;
  const fi = index.get(file);
  if (!fi) return null;
  const { base, rest } = splitDotted(exportedName);
  const direct = rest ? exportedMember(fi, base, rest) : exportedPlain(fi, exportedName);
  if (direct) {
    const viaUnknownWrap = exportedName === "default" && fi.defaultWrapsConfidence === "param" && !exportedUnder(direct, "default");
    return viaUnknownWrap ? { file, symbol: direct.name, hops, param: true } : { file, symbol: direct.name, hops };
  }
  if (hops >= BARREL_MAX_HOPS) return null;
  for (const re of fi.reExports) {
    if (re.kind === "all") {
      if (base === "default") continue;
      const target = resolveImport(file, re.from, files, aliases);
      if (!target) continue;
      const hit = resolveExportIn(ctx, target, exportedName, hops + 1);
      if (hit) return hit;
    } else if (re.exported === base) {
      const target = resolveImport(file, re.from, files, aliases);
      if (!target) continue;
      const hit = resolveExportIn(ctx, target, re.imported + rest, hops + 1);
      if (hit) return hit;
    }
  }
  return null;
}

function symbolKind(ctx: Ctx, hit: ExportHit): CodeSymbol["kind"] | undefined {
  return ctx.index.get(hit.file)?.symbols.find((s) => s.name === hit.symbol)?.kind;
}

/** Class name of a caller symbol ("Class.method" -> "Class"); undefined for top-level functions. */
function classOfCaller(caller: string): string | undefined {
  const dot = caller.indexOf(".");
  return dot < 0 ? undefined : caller.slice(0, dot);
}

/** The export name an import binding stands for: named -> its imported name; default and
 * namespace (`const X = require("./x")`, i.e. `module.exports = X`) -> "default". */
function importedName(imp: ImportBinding): string {
  return imp.kind === "named" ? imp.imported : "default";
}

/** Resolve `<localClassName>.<method>` starting at `file`: a method declared directly in `file` wins;
 * otherwise `localClassName` must be an import binding (named, default, or a require() namespace),
 * chased through barrels via resolveExportIn. Only class methods are accepted. */
function resolveClassMethod(ctx: Ctx, file: string, localClassName: string, method: string): ExportHit | null {
  const fi = ctx.index.get(file);
  if (!fi) return null;
  const name = `${localClassName}.${method}`;
  const direct = fi.symbols.find((s) => s.name === name && s.kind === "method");
  if (direct) return { file, symbol: direct.name, hops: 0 };
  const imp = fi.imports.find((i) => i.local === localClassName);
  if (!imp) return null;
  const target = resolveImport(file, imp.from, ctx.files, ctx.aliases);
  if (!target) return null;
  const hit = resolveExportIn(ctx, target, `${importedName(imp)}.${method}`, 0);
  return hit && symbolKind(ctx, hit) === "method" ? hit : null;
}

/** Resolve `<objectLocal>.<prop>` as an object-literal service method or a static class method:
 * declared locally, or imported (named / default / require namespace) from a file that declares it. */
function resolveObjectLiteral(ctx: Ctx, file: string, objectLocal: string, prop: string): ExportHit | null {
  const fi = ctx.index.get(file);
  if (!fi) return null;
  const name = `${objectLocal}.${prop}`;
  const local = fi.symbols.find((s) => (s.kind === "object-method" || s.kind === "method") && s.name === name);
  if (local) return { file, symbol: local.name, hops: 0 };
  const imp = fi.imports.find((i) => i.local === objectLocal && i.kind !== "namespace");
  if (!imp) return null;
  const target = resolveImport(file, imp.from, ctx.files, ctx.aliases);
  return target ? resolveExportIn(ctx, target, `${importedName(imp)}.${prop}`, 0) : null;
}

/** Every method / object-method, keyed on each dot-suffix of its name ("A.b" -> "b"); a key seen
 * twice maps to null (ambiguous). Built once per resolver. */
function buildMethodMap(index: RepoCodeIndex): Map<string, { file: string; symbol: string } | null> {
  const map = new Map<string, { file: string; symbol: string } | null>();
  for (const [file, fi] of index) {
    if (isTestFile(file)) continue;
    for (const s of fi.symbols) {
      if (s.kind !== "method" && s.kind !== "object-method") continue;
      for (let i = s.name.indexOf("."); i >= 0; i = s.name.indexOf(".", i + 1)) {
        const key = s.name.slice(i + 1);
        map.set(key, map.has(key) ? null : { file, symbol: s.name });
      }
    }
  }
  return map;
}

/** Well-known built-in (Array/Map/Set/String/Promise/Object) and ORM/query-builder method names. A call
 * to one of these on an unknown receiver is almost always the library's method, so the unique-method
 * guess never fires for them (H4). */
export const BUILTIN_METHOD_NAMES: ReadonlySet<string> = new Set([
  // Array / iterable
  "map", "filter", "forEach", "reduce", "reduceRight", "find", "findIndex", "findLast", "findLastIndex", "some", "every",
  "includes", "indexOf", "lastIndexOf", "push", "pop", "shift", "unshift", "slice", "splice", "sort", "reverse", "join",
  "concat", "flat", "flatMap", "fill", "at", "keys", "values", "entries",
  // Map / Set / WeakMap
  "get", "set", "has", "add", "delete", "clear",
  // Promise
  "then", "catch", "finally",
  // Object / Function
  "toString", "toJSON", "valueOf", "toLocaleString", "hasOwnProperty", "bind", "call", "apply",
  // String
  "trim", "trimStart", "trimEnd", "split", "replace", "replaceAll", "startsWith", "endsWith", "toLowerCase", "toUpperCase",
  "padStart", "padEnd", "match", "matchAll", "charAt", "substring", "repeat", "normalize", "localeCompare",
  // ORM / query builder (Lucid, knex, TypeORM, Prisma, Mongoose, Sequelize)
  "load", "loadCount", "preload", "related", "merge", "fill", "save", "create", "createMany", "update", "updateOrCreate",
  "firstOrCreate", "first", "firstOrFail", "query", "where", "whereIn", "andWhere", "orWhere", "orderBy", "limit", "offset",
  "select", "insert", "del", "exec", "findOrFail", "findBy", "findByOrFail", "findMany", "findOne", "findAll", "findById",
  "paginate", "count", "refresh", "serialize", "destroy", "remove", "upsert", "populate", "lean", "transaction",
]);

/** Folders that hold tests, test data or mocks: unit and acceptance tests, e2e suites (Cypress, Playwright), load
 * scripts, fixtures, mocks. */
const TEST_DIR_RE = /(^|\/)(test|tests|__tests__|spec|specs|e2e|cypress|playwright|load-tests?|fixtures|__fixtures__|__mocks__|mocks)\//;
const TEST_FILE_RE = /\.(test|spec|e2e|cy)\.[^/]+$/;

/** Test, fixture and mock files: never a resolution target for production code (H4), never a chain's entry and
 * never counted by check or the gaps (0.6: their calls and routes are left out of endpoints.json). */
export function isTestFile(file: string): boolean {
  return TEST_DIR_RE.test(file) || TEST_FILE_RE.test(file);
}

/** Repo-wide fallback for member calls: a method/object-method named exactly `method` on exactly one
 * class/object anywhere in the repo (test files excluded). More than one candidate (or zero), or a
 * built-in method name, means no guess is made. A class method is guessed only with a second signal
 * (0.7 spec §4) — see hasGuessSignal: the method name alone (`request.params()` onto some class's `params`)
 * is not enough. `receiver`: the name the call is made on (`svc` in `svc.m()`, the field in `this.svc.m()`). */
function guessUniqueMethod(ctx: Ctx, file: string, site: CallSite, method: string, receiver?: string): ResolvedCall | null {
  if (BUILTIN_METHOD_NAMES.has(method)) return null;
  const hit = ctx.methods.get(method);
  if (!hit) return null;
  if (!hasGuessSignal(ctx, file, hit, receiver)) return null;
  return { site, target: { repo: ctx.repo, file: hit.file, symbol: hit.symbol }, confidence: "guess", via: "unique-method" };
}

/** Is a unique-method guess from `file` onto `hit` backed by more than the method's name? Always for an
 * object-literal method (unchanged); for a class method only when the class is in the caller's own file, the
 * caller's file imports the class or its file (a type-only import counts), the receiver is named like the
 * class (`customerService` / `_customerService` for CustomerService), or the receiver is itself imported from
 * a repo path codeloom cannot place (it may well be that class). */
function hasGuessSignal(ctx: Ctx, file: string, hit: { file: string; symbol: string }, receiver: string | undefined): boolean {
  const kind = ctx.index.get(hit.file)?.symbols.find((s) => s.name === hit.symbol)?.kind;
  if (kind !== "method" || hit.file === file) return true;
  const cls = hit.symbol.slice(0, hit.symbol.lastIndexOf("."));
  if (receiver !== undefined && receiver.replace(/^[_$]+/, "").toLowerCase() === cls.toLowerCase()) return true;
  const imports = ctx.index.get(file)?.imports ?? [];
  return imports.some((i) => {
    if (i.kind === "named" ? i.imported === cls : i.local === cls) return true;
    const target = resolveImport(file, i.from, ctx.files, ctx.aliases);
    return target === hit.file || (target === null && receiver !== undefined && i.local === receiver);
  });
}

function exact(ctx: Ctx, site: CallSite, hit: ExportHit, via: ResolvedCall["via"]): ResolvedCall {
  return { site, target: { repo: ctx.repo, file: hit.file, symbol: hit.symbol }, confidence: hit.param ? "param" : "exact", via };
}

/** Bare identifier calls (`helper()`, `fetch()`) resolve to a local function or an import, or not at
 * all: a global like `fetch` / a callback param like `next` must never be guessed onto a method.
 * Only names that really bind in the file count as local: `exports.fetch = function () { fetch() }`
 * must not link the global `fetch` (or an imported `find`) onto the export itself. */
function resolveIdent(ctx: Ctx, file: string, site: CallSite, callee: Extract<Callee, { kind: "ident" }>): ResolvedCall | null {
  const fi = ctx.index.get(file);
  if (!fi) return null;
  // Bound to a key of a hook's result: that is the only thing the name can mean here.
  if (callee.hook) return resolveHookKey(ctx, file, site, callee.hook.hook, callee.hook.key);
  const local = fi.symbols.find((s) => s.name === callee.name && s.kind === "function" && s.binding);
  if (local) return exact(ctx, site, { file, symbol: local.name, hops: 0 }, "local");
  const hook = fi.rtkHooks?.find((h) => h.local === callee.name);
  const ep = hook ? rtkEndpointSymbol(fi, hook.api, hook.key ?? hook.local) : undefined;
  if (ep) return rtkHop(ctx, site, { file, symbol: ep.name, hops: 0 });
  const imp = fi.imports.find((i) => i.local === callee.name && i.kind !== "namespace");
  if (imp) {
    const target = resolveImport(file, imp.from, ctx.files, ctx.aliases);
    const hit = target ? resolveExportIn(ctx, target, importedName(imp), 0) : null;
    if (hit) return isRtkEndpoint(ctx, hit) ? rtkHop(ctx, site, hit) : exact(ctx, site, hit, hit.hops > 0 ? "barrel" : "import");
  }
  return null;
}

function targetSymbol(ctx: Ctx, hit: { file: string; symbol: string }): CodeSymbol | undefined {
  return ctx.index.get(hit.file)?.symbols.find((s) => s.name === hit.symbol);
}

function isRtkEndpoint(ctx: Ctx, hit: ExportHit): boolean {
  return targetSymbol(ctx, hit)?.factory === "rtk-query";
}

/** A generated RTK Query hook used by a component stands for the endpoint's HTTP call (at best "param"). */
function rtkHop(ctx: Ctx, site: CallSite, hit: ExportHit): ResolvedCall {
  return { site, target: { repo: ctx.repo, file: hit.file, symbol: hit.symbol }, confidence: "param", via: "rtk-hook" };
}

/** What a plain name means in `file`: the one function declared there under that name (a name declared
 * twice — e.g. a `submit` inside two hooks — is ambiguous: null), else a named/default import. */
function functionByName(ctx: Ctx, file: string, name: string): ExportHit | null {
  const fi = ctx.index.get(file);
  if (!fi) return null;
  const dot = name.indexOf(".");
  if (dot >= 0) {
    // `ns.useX`: only through a namespace import (`import * as ns` / `const ns = require(…)`).
    const ns = fi.imports.find((i) => i.local === name.slice(0, dot) && i.kind === "namespace");
    const target = ns ? resolveImport(file, ns.from, ctx.files, ctx.aliases) : null;
    const hit = target ? resolveExportIn(ctx, target, name.slice(dot + 1), 0) : null;
    return hit && symbolKind(ctx, hit) === "function" ? hit : null;
  }
  const locals = fi.symbols.filter((s) => s.name === name && s.kind === "function" && s.binding);
  if (locals.length > 0) return locals.length === 1 ? { file, symbol: name, hops: 0 } : null;
  const imp = fi.imports.find((i) => i.local === name && i.kind !== "namespace");
  if (!imp) return null;
  const target = resolveImport(file, imp.from, ctx.files, ctx.aliases);
  return target ? resolveExportIn(ctx, target, importedName(imp), 0) : null;
}

/** A handler read off hook `hook`'s result under `key` (H10): the hook is resolved like a plain call from
 * `file`, then its recorded return under `key` — a named function in the hook's file (or one it imports), or
 * an inline function (the hook itself, with that function's lines). At best "param": the handler is handed
 * over and may never run. An unknown hook, key or name stays unresolved. */
function resolveHookKey(ctx: Ctx, file: string, site: CallSite, hook: string, key: string): ResolvedCall | null {
  const hookHit = functionByName(ctx, file, hook);
  if (!hookHit || isRtkEndpoint(ctx, hookHit)) {
    // v0.2a §4: `const [addCustomer] = useAddCustomerMutation()` / `useLazyGetCustomerQuery()`: the trigger.
    const own = hook.slice(hook.lastIndexOf(".") + 1);
    const rtk = rtkHookEndpoint(own);
    if (key !== "[0]" || !rtk || (rtk.kind === "query" && !own.startsWith("useLazy"))) return null;
    if (hookHit) return rtkHop(ctx, site, hookHit);
    const ep = resolveCallee(ctx, file, { ...site, callee: rtkHookCallee(hook) });
    return ep && ep.via === "rtk-hook" ? { ...ep, site } : null;
  }
  const ret = ctx.index.get(hookHit.file)?.hookReturns?.find((r) => r.hook === hookHit.symbol && r.key === key);
  if (!ret) return null;
  if (ret.target.kind === "inline") {
    return { site, target: { repo: ctx.repo, file: hookHit.file, symbol: hookHit.symbol }, confidence: "param", via: "hook", lines: ret.target.lines };
  }
  const hit = functionByName(ctx, hookHit.file, ret.target.name);
  return hit ? { site, target: { repo: ctx.repo, file: hit.file, symbol: hit.symbol }, confidence: "param", via: "hook" } : null;
}

/** The callee a hook call `useX()` / `ns.useX()` has, to resolve the hook name itself. */
function rtkHookCallee(hook: string): Callee {
  const dot = hook.indexOf(".");
  return dot < 0 ? { kind: "ident", name: hook } : { kind: "member", object: hook.slice(0, dot), prop: hook.slice(dot + 1) };
}

function resolveMember(ctx: Ctx, file: string, site: CallSite, callee: Extract<Callee, { kind: "member" }>): ResolvedCall | null {
  const fi = ctx.index.get(file);
  if (!fi) return null;
  // `props.onRemove()` in a function component: what the component is given as `onRemove`.
  if (callee.props !== undefined) {
    const given = resolveProp(ctx, file, site, callee.props, callee.prop);
    if (given) return given;
  }
  // `customersApi.useGetCustomerQuery()` on an api of this file.
  const ownHook = rtkEndpointSymbol(fi, callee.object, callee.prop);
  if (ownHook) return rtkHop(ctx, site, { file, symbol: ownHook.name, hops: 0 });
  // `form.handleSubmit` with `const form = useCustomerForm()`: the hook's key, never a guess.
  if (callee.hook !== undefined) {
    return resolveHookKey(ctx, file, site, callee.hook, callee.hookKey !== undefined ? `${callee.hookKey}.${callee.prop}` : callee.prop);
  }

  const ns = fi.imports.find((i) => i.local === callee.object && i.kind === "namespace");
  if (ns) {
    const target = resolveImport(file, ns.from, ctx.files, ctx.aliases);
    const hit = target ? resolveExportIn(ctx, target, callee.prop, 0) : null;
    if (hit) return isRtkEndpoint(ctx, hit) ? rtkHop(ctx, site, hit) : exact(ctx, site, hit, "import");
  }

  // The caller's own `const x = new C()` first; else a module-level singleton used inside a function.
  const localNew =
    fi.localNews.find((n) => n.caller === site.caller && n.local === callee.object) ??
    fi.localNews.find((n) => n.caller === "<module>" && n.local === callee.object);
  if (localNew) {
    const hit = resolveClassMethod(ctx, file, localNew.className, callee.prop);
    if (hit) return exact(ctx, site, hit, "new");
  }

  const obj = resolveObjectLiteral(ctx, file, callee.object, callee.prop);
  if (obj && isRtkEndpoint(ctx, obj)) return rtkHop(ctx, site, obj);
  if (obj) {
    // A static call on a class (`Util.make()`) is labelled like any other import ("barrel" when a
    // re-export was crossed; "local" when declared in this file); "object" stays for object literals.
    if (symbolKind(ctx, obj) === "method") {
      const via = obj.file === file && obj.hops === 0 && !fi.imports.some((i) => i.local === callee.object)
        ? "local" : obj.hops > 0 ? "barrel" : "import";
      return exact(ctx, site, obj, via);
    }
    return exact(ctx, site, obj, "object");
  }

  // A receiver known to be a literal, a built-in, or a library type: its method is not a repo method.
  // A field destructured from a library type (`const { response } = ctx`) is the library's too, unless the repo
  // exports something of that name (`const { customerService } = req` on a Request the app decorates).
  if (callee.recvType !== undefined && isExternalType(ctx, file, callee.recvType)
    && !(callee.recvField && repoExports(ctx).has(callee.object))) return null;
  // A receiver imported from a package (`Event.emit()` from "@ioc:Adonis/Core/Event", `Mail.send()`).
  const recvImport = callee.local ? undefined : fi.imports.find((i) => i.local === callee.object);
  if (recvImport && isPackageSpecifier(ctx, file, recvImport.from)) return null;
  // `Promise.all()`, `JSON.parse()`, `window.open()`: a global object the file does not declare or import (v0.2a §4).
  if (callee.recvType === undefined && GLOBAL_OBJECTS.has(callee.object)
    && !fi.imports.some((i) => i.local === callee.object) && !fi.symbols.some((s) => s.name === callee.object)) return null;
  return guessUniqueMethod(ctx, file, site, callee.prop, callee.object);
}

/** Built-in classes a field type / `new X()` may name without importing them. */
const GLOBAL_CLASSES = new Set([
  "Array", "ArrayBuffer", "Blob", "Buffer", "DataView", "Date", "Error", "EventEmitter", "EventTarget", "FormData",
  "Headers", "Intl", "Map", "Object", "Promise", "Proxy", "ReadableStream", "RegExp", "Request", "Response", "Set",
  "String", "Number", "TextDecoder", "TextEncoder", "URL", "URLSearchParams", "WeakMap", "WeakRef", "WeakSet",
  "WritableStream", "Boolean", "AbortController", "BroadcastChannel", "MessageChannel", "Worker", "WebSocket",
]);

/** Global objects a member call may be made on without a declaration: built-in classes plus namespaces/hosts. */
const GLOBAL_OBJECTS = new Set([
  ...GLOBAL_CLASSES, "JSON", "Math", "Reflect", "Atomics", "Intl", "console", "window", "document", "globalThis",
  "localStorage", "sessionStorage", "navigator", "location", "history",
]);

/** Is the type `name` (as written in `file`) known to live outside the repo? An import from a module that
 * does not resolve to a repo file (a package), or a built-in global class. A local / repo-imported class
 * or interface, or a name we know nothing about, is not: those keep the unique-method guess. */
function isExternalType(ctx: Ctx, file: string, name: string): boolean {
  const fi = ctx.index.get(file);
  if (!fi) return false;
  if (fi.symbols.some((s) => s.kind === "class" && s.name === name)) return false;
  const imp = fi.imports.find((i) => i.local === name);
  if (imp) return resolveImport(file, imp.from, ctx.files, ctx.aliases) === null;
  return GLOBAL_CLASSES.has(name);
}

/** A bare package specifier that resolves to no repo file ("stripe", "@ioc:Adonis/Core/Event"): not a
 * relative path, not a path alias (`@/x`, `~/x`, `#x`, or any configured alias prefix) codeloom failed to place. */
function isPackageSpecifier(ctx: Ctx, file: string, spec: string): boolean {
  if (spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("#") || /^[@~]\//.test(spec)) return false;
  for (const a of ctx.aliases) {
    if (a.prefix === "") continue;
    // The repo's own package (`@demo/shared`, `@demo/shared/x`), or a configured alias.
    if (a.kind === "workspace" ? spec === a.prefix || spec.startsWith(`${a.prefix}/`) : spec.startsWith(a.prefix)) return false;
  }
  // A bare path into a folder of the repo (`services/customer`, resolved by a bundler setting codeloom does not read).
  if (localRoots(ctx).has(spec.split("/")[0]!)) return false;
  return resolveImport(file, spec, ctx.files, ctx.aliases) === null;
}

/** Every name some repo file exports (functions, classes, instances, object literals' bases). */
function repoExports(ctx: Ctx): Set<string> {
  if (ctx.exportNames) return ctx.exportNames;
  const names = new Set<string>();
  for (const fi of ctx.index.values()) {
    for (const sym of fi.symbols) {
      for (const n of sym.exportNames ?? []) names.add(n);
      if (sym.kind === "object-method" && sym.exported) names.add(sym.name.split(".")[0]!);
    }
    for (const i of fi.instances ?? []) names.add(i.export);
  }
  names.delete("default");
  ctx.exportNames = names;
  return names;
}

/** Folder names a bare import may start from: top-level folders and those directly under any `src/`. */
function localRoots(ctx: Ctx): Set<string> {
  if (ctx.localRoots) return ctx.localRoots;
  const roots = new Set<string>();
  for (const f of ctx.files) {
    const segs = f.split("/");
    if (segs.length > 1) roots.add(segs[0]!);
    for (let i = 0; i < segs.length - 2; i++) if (segs[i] === "src") roots.add(segs[i + 1]!);
  }
  ctx.localRoots = roots;
  return roots;
}

function resolveNewMember(ctx: Ctx, file: string, site: CallSite, callee: Extract<Callee, { kind: "new-member" }>): ResolvedCall | null {
  const hit = resolveClassMethod(ctx, file, callee.className, callee.prop);
  if (hit) return exact(ctx, site, hit, "new");
  // `new Client().findOne()` on a library / built-in class: a same-named repo method is a false link.
  if (isExternalType(ctx, file, callee.className)) return null;
  return guessUniqueMethod(ctx, file, site, callee.prop, callee.className);
}

function resolveThis(ctx: Ctx, file: string, site: CallSite, callee: Extract<Callee, { kind: "this" }>): ResolvedCall | null {
  const fi = ctx.index.get(file);
  const owner = callee.rebound ? undefined : classOfCaller(site.caller);
  if (fi && owner) {
    // `this.m()` inside an object-literal method: the sibling method of the same object.
    if (fi.symbols.some((s) => s.name === site.caller && s.kind === "object-method")) {
      const sib = fi.symbols.find((s) => s.kind === "object-method" && s.name === `${owner}.${callee.prop}`);
      if (sib) return exact(ctx, site, { file, symbol: sib.name, hops: 0 }, "this");
    } else {
      const hit = resolveClassMethod(ctx, file, owner, callee.prop);
      if (hit) return exact(ctx, site, hit, "this");
    }
  }
  return guessUniqueMethod(ctx, file, site, callee.prop);
}

function resolveThisField(ctx: Ctx, file: string, site: CallSite, callee: Extract<Callee, { kind: "this-field" }>): ResolvedCall | null {
  const fi = ctx.index.get(file);
  const cls = callee.rebound ? undefined : classOfCaller(site.caller);
  // `this.props.onRemove()` in a class component: what the class is given as `onRemove`.
  if (cls && callee.field === "props" && fi?.symbols.some((s) => s.name === cls && s.kind === "class")) {
    const given = resolveProp(ctx, file, site, cls, callee.prop);
    if (given) return given;
  }
  if (fi && cls) {
    const field = fi.classFields.find((f) => f.className === cls && f.field === callee.field);
    if (field) {
      const hit = resolveClassMethod(ctx, file, field.typeName, callee.prop);
      if (hit) return exact(ctx, site, hit, "di");
      // `private repo: Repository<User>` from a package: `this.repo.findOne()` is the library's method.
      if (isExternalType(ctx, file, field.typeName)) return null;
    }
  }
  return guessUniqueMethod(ctx, file, site, callee.prop, callee.field);
}


/** v0.2a §4: what component `component` (declared in `file`) is given as prop `prop`, at best "param":
 * - when the file `connect()`s it, its mapDispatchToProps entry (`via: "redux"`): a key a mapDispatchToProps
 *   function returns (an inline arrow stands for that function, with its lines), or a plain name in an object form;
 * - otherwise the one function every resolvable JSX site of the component passes as that attribute
 *   (`<CustomerRow onRemove={this.remove} />`, `via: "jsx-prop"`). Two different functions, or none, give null. */
function resolveProp(ctx: Ctx, file: string, site: CallSite, component: string, prop: string): ResolvedCall | null {
  const fi = ctx.index.get(file);
  if (!fi) return null;
  for (const c of fi.reduxConnects ?? []) {
    if (c.component !== component) continue;
    if (c.dispatch.kind === "fn") {
      const rc = resolveHookKey(ctx, file, site, c.dispatch.name, prop);
      if (rc) return { ...rc, confidence: "param", via: "redux" };
    } else {
      const entry = c.dispatch.props.find((p) => p.key === prop);
      const hit = entry ? functionByName(ctx, file, entry.name) : null;
      if (hit) return { site, target: { repo: ctx.repo, file: hit.file, symbol: hit.symbol }, confidence: "param", via: "redux" };
    }
  }
  const target = givenProp(ctx, file, component, prop);
  return target ? { site, target, confidence: "param", via: "jsx-prop" } : null;
}

function givenProp(ctx: Ctx, file: string, component: string, prop: string): SymbolRef | null {
  const key = `${file}#${component}|${prop}`;
  if (ctx.propMemo.has(key)) return ctx.propMemo.get(key)!;
  ctx.propMemo.set(key, null); // in progress: a cycle resolves to nothing
  ctx.jsxProps ??= jsxPropSites(ctx.index);
  const targets = new Map<string, SymbolRef>();
  for (const { file: f, site } of ctx.jsxProps.get(prop) ?? []) {
    const tag = resolveTag(ctx, f, site.jsxProp!.tag);
    if (!tag || tag.file !== file || tag.symbol !== component) continue;
    const rc = resolveOne(ctx, f, site);
    if (rc) targets.set(`${rc.target.file}#${rc.target.symbol}`, rc.target);
  }
  const result = targets.size === 1 ? [...targets.values()][0]! : null;
  ctx.propMemo.set(key, result);
  return result;
}

/** Every jsx-ref site that is an attribute on a component tag, by attribute name. */
function jsxPropSites(index: RepoCodeIndex): Map<string, Array<{ file: string; site: CallSite }>> {
  const out = new Map<string, Array<{ file: string; site: CallSite }>>();
  for (const [file, fi] of index) {
    if (isTestFile(file)) continue;
    for (const site of fi.calls) {
      if (!site.jsxProp) continue;
      const arr = out.get(site.jsxProp.attr) ?? [];
      arr.push({ file, site });
      out.set(site.jsxProp.attr, arr);
    }
  }
  return out;
}

/** The component a JSX tag name means in `file`: a local function/class, or an import (a HOC-wrapped default
 * export stands for the component it wraps). */
function resolveTag(ctx: Ctx, file: string, tag: string): { file: string; symbol: string } | null {
  const fi = ctx.index.get(file);
  if (!fi) return null;
  const local = fi.symbols.find((s) => s.name === tag && (s.kind === "function" || s.kind === "class") && s.binding);
  if (local) return { file, symbol: local.name };
  const imp = fi.imports.find((i) => i.local === tag && i.kind !== "namespace");
  const target = imp ? resolveImport(file, imp.from, ctx.files, ctx.aliases) : null;
  return imp && target ? resolveExportIn(ctx, target, importedName(imp), 0) : null;
}

/** Where the object a receiver name stands for lives: a local named object literal (`const agent =
 * {…}` carrying methods or identifier properties), else a default import whose target file has a default
 * object (`export default {…}` / `module.exports = {…}` / `module.exports = obj`). */
function receiverObject(ctx: Ctx, file: string, base: string): { file: string; names: string[] } | null {
  const fi = ctx.index.get(file);
  if (!fi) return null;
  const imp = fi.imports.find((i) => i.local === base);
  if (!imp) {
    const isLocalObject = fi.objectRefs?.some((r) => r.object === base)
      || fi.symbols.some((s) => s.kind === "object-method" && s.binding && s.name.startsWith(`${base}.`));
    return isLocalObject ? { file, names: [base] } : null;
  }
  if (imp.kind !== "default") return null;
  const target = resolveImport(file, imp.from, ctx.files, ctx.aliases);
  const tfi = target ? ctx.index.get(target) : undefined;
  return target && tfi ? { file: target, names: objectBases(tfi, "default") } : null;
}

/** A chained receiver (`agent.Articles.all()`, H3b): the receiver's base object (local or default
 * import), then one or two identifier properties naming object literals bound in that same file
 * (`export default { Articles }` / `{ Labels: Tags }`), then the object-method. Any other chained or
 * computed receiver (`prisma.emailLog.create()`, `make().run()`, `o["x"].run()`) gets no guess: on a
 * chain the receiver is usually a library object (an ORM delegate, a client), and a same-named method
 * in the repo is a false link. */
function resolveOther(ctx: Ctx, file: string, site: CallSite, callee: Extract<Callee, { kind: "other" }>): ResolvedCall | null {
  if (!callee.receiver || callee.prop === undefined) return null;
  const [base, ...props] = callee.receiver;
  const start = receiverObject(ctx, file, base!);
  if (!start) return null;
  const fi = ctx.index.get(start.file)!;
  let names = start.names;
  for (const prop of props) {
    const ref = fi.objectRefs?.find((r) => names.includes(r.object) && r.prop === prop);
    if (!ref) return null;
    names = [ref.local];
  }
  const m = fi.symbols.find((s) => s.kind === "object-method" && names.some((n) => s.name === `${n}.${callee.prop}`)
    && s.binding);
  return m ? exact(ctx, site, { file: start.file, symbol: m.name, hops: 0 }, "object") : null;
}

/** A JSX reference (`onSubmit={submitData}`, `<PostDetails />`) resolves like a call, but the function
 * is only handed over, so the hop is at best "param"; a guessed target is dropped (precision first:
 * `className={styles.button}` must never land on some `x.button` method). */
function resolveOne(ctx: Ctx, file: string, site: CallSite): ResolvedCall | null {
  let rc = resolveCallee(ctx, file, site);
  // Production code never resolves into a test/fixture/mock file.
  if (rc && isTestFile(rc.target.file) && !isTestFile(file)) return null;
  // A createAsyncThunk payload creator / RTK Query endpoint runs only through Redux: at best "param".
  if (rc && rc.confidence === "exact" && targetSymbol(ctx, rc.target)?.factory !== undefined) rc = { ...rc, confidence: "param" };
  if (!rc || site.kind === undefined) return rc;
  return rc.confidence === "guess" ? null : { ...rc, confidence: "param", via: rc.via === "hook" ? "hook" : site.kind };
}

function resolveCallee(ctx: Ctx, file: string, site: CallSite): ResolvedCall | null {
  const callee = site.callee;
  if (site.kind === "lifecycle") {
    // React runs `<Class>.<method>`: the caller is the class itself, the method declared in this file.
    const hit = callee.kind === "this" ? resolveClassMethod(ctx, file, site.caller, callee.prop) : null;
    return hit && hit.file === file ? exact(ctx, site, hit, "lifecycle") : null;
  }
  switch (callee.kind) {
    case "ident": return resolveIdent(ctx, file, site, callee);
    case "member": return resolveMember(ctx, file, site, callee);
    case "new-member": return resolveNewMember(ctx, file, site, callee);
    case "this": return resolveThis(ctx, file, site, callee);
    case "this-field": return resolveThisField(ctx, file, site, callee);
    case "other": return resolveOther(ctx, file, site, callee);
  }
}

type Caller = { from: SymbolRef; call: ResolvedCall };

/** callersOf order: caller file, caller symbol, call line (code-point compare), so walkCallers'
 * parents/vias never depend on index insertion order. */
function compareCallers(a: Caller, b: Caller): number {
  return compare(a.from.file, b.from.file) || compare(a.from.symbol, b.from.symbol) || a.call.site.line - b.call.site.line;
}

export function createCallResolver(input: RepoResolveInput): CallResolver {
  const ctx: Ctx = { ...input, methods: buildMethodMap(input.index), exportMemo: new Map(), propMemo: new Map() };
  let reverse: Map<string, Caller[]> | null = null;

  function buildReverse(): Map<string, Caller[]> {
    const map = new Map<string, Caller[]>();
    for (const [file, fi] of input.index) {
      for (const site of fi.calls) {
        const rc = resolveOne(ctx, file, site);
        if (!rc) continue;
        const key = `${rc.target.file}#${rc.target.symbol}`;
        const from: SymbolRef = { repo: input.repo, file, symbol: site.caller };
        const arr = map.get(key) ?? [];
        arr.push({ from, call: rc });
        map.set(key, arr);
      }
    }
    for (const arr of map.values()) arr.sort(compareCallers);
    return map;
  }

  return {
    resolve: (file, site) => resolveOne(ctx, file, site),
    callsFrom(ref) {
      const fi = input.index.get(ref.file);
      if (!fi) return [];
      const out: ResolvedCall[] = [];
      for (const site of fi.calls) {
        if (site.caller !== ref.symbol) continue;
        const rc = resolveOne(ctx, ref.file, site);
        if (rc) out.push(rc);
      }
      return out.sort((a, b) => a.site.line - b.site.line);
    },
    callersOf(ref) {
      reverse ??= buildReverse();
      return reverse.get(`${ref.file}#${ref.symbol}`) ?? [];
    },
    resolveExport(file, exportedName) {
      const hit = resolveExportIn(ctx, file, exportedName, 0);
      return hit ? { repo: input.repo, file: hit.file, symbol: hit.symbol } : null;
    },
    resolveName(file, name) {
      const fi = input.index.get(file);
      if (!fi) return null;
      const local = fi.symbols.find((s) => s.name === name && (s.kind === "function" || s.kind === "class") && s.binding);
      if (local) return { repo: input.repo, file, symbol: local.name };
      const imp = fi.imports.find((i) => i.local === name && i.kind !== "namespace");
      if (!imp) return null;
      const target = resolveImport(file, imp.from, ctx.files, ctx.aliases);
      const hit = target ? resolveExportIn(ctx, target, importedName(imp), 0) : null;
      return hit ? { repo: input.repo, file: hit.file, symbol: hit.symbol } : null;
    },
    fileIndex: (file) => input.index.get(file),
    indexedFiles: () => [...input.index.keys()].sort(compare),
  };
}

function stepKey(ref: SymbolRef): string {
  return `${ref.file}#${ref.symbol}`;
}

function walk(
  neighbors: (step: WalkStep) => Array<{ target: SymbolRef; call: ResolvedCall }>,
  start: SymbolRef,
  maxDepth: number,
): WalkStep[] {
  const seen = new Set<string>([stepKey(start)]);
  const first: WalkStep = { ref: start, depth: 0 };
  const steps: WalkStep[] = [first];
  const queue: WalkStep[] = [first];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur.depth >= maxDepth) continue;
    for (const { target, call } of neighbors(cur)) {
      const k = stepKey(target);
      if (seen.has(k)) continue;
      seen.add(k);
      const step: WalkStep = { ref: target, depth: cur.depth + 1, via: call, parent: cur.ref };
      steps.push(step);
      queue.push(step);
    }
  }
  return steps.sort((a, b) => a.depth - b.depth || compare(a.ref.file, b.ref.file) || compare(a.ref.symbol, b.ref.symbol));
}

export function walkCalls(resolver: CallResolver, start: SymbolRef, maxDepth = MAX_DEPTH): WalkStep[] {
  return walk((step) => resolver.callsFrom(step.ref).map((call) => ({ target: call.target, call })), start, maxDepth);
}

/** `follow` (default: every edge) decides which caller edges the walk may cross. A caller edge onto an inline
 * function inside a symbol (a hook's or mapDispatchToProps' returned arrow: the call carries `lines`) is crossed
 * only when the symbol makes its next hop from inside those lines (v0.2a §4) — the line of its call towards the
 * start, or `startLine` (e.g. the HTTP call's own line) for the start symbol itself. */
export function walkCallers(
  resolver: CallResolver, start: SymbolRef, maxDepth = MAX_DEPTH, follow: (call: ResolvedCall) => boolean = () => true,
  startLine?: number,
): WalkStep[] {
  return walk((step) => {
    const outLine = step.via ? step.via.site.line : startLine;
    return resolver.callersOf(step.ref)
      .filter(({ call }) => follow(call) && (!call.lines || outLine === undefined || (outLine >= call.lines[0] && outLine <= call.lines[1])))
      .map(({ from, call }) => ({ target: from, call }));
  }, start, maxDepth);
}
