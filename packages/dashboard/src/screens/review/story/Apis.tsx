import { ChevronLeft, ChevronRight, UserRound } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { PrStory, StoryApi, StoryField, StoryRef, StoryStep } from "@/api/types";
import { cn } from "@/lib/utils";
import { Block, Example, FileLink, looksLikePath, muted, OpPill, Route, TableHead, tbody, td, th, titleIsRoute, withRequestLine } from "./parts";

// APIs (story design §1): a grouped index on the left; one API at a time on the right, top to bottom — what it
// is, You send, What happens step by step, Database, You get back — with Previous / Next API.

export interface IndexGroup {
  name: string;
  note?: string;
  apis: StoryApi[];
  /** Every API in it is an existing one that changes only through shared functions: "3 existing APIs change only
   * through X — see For reviewers". Such groups come last, folded. */
  quiet?: string;
}

/** The line a folded group of APIs changed only through shared functions shows. */
function quietLine(n: number, via: string[]): string {
  return `${n === 1 ? "1 existing API changes" : `${n} existing APIs change`} only through ${via.join(", ")} — see For reviewers`;
}

/** The story's groups in order (unknown ids dropped, each API once), then "Other" for any API no group names; a
 * group of APIs that change only through shared functions moves last. */
export function indexGroups(story: PrStory): IndexGroup[] {
  const byId = new Map(story.apis.map((a) => [a.id, a]));
  const seen = new Set<string>();
  const out: IndexGroup[] = [];
  for (const g of story.groups) {
    const apis: StoryApi[] = [];
    for (const id of g.apis) {
      const a = byId.get(id);
      if (a && !seen.has(id)) {
        seen.add(id);
        apis.push(a);
      }
    }
    if (apis.length > 0) out.push({ name: g.name, ...(g.note ? { note: g.note } : {}), apis });
  }
  const rest = story.apis.filter((a) => !seen.has(a.id));
  if (rest.length > 0) out.push({ name: "Other", apis: rest });
  const via = new Map((story.throughShared ?? []).flatMap((g) => g.apis.map((id): [string, string[]] => [id, g.via])));
  for (const g of out) {
    if (!g.apis.every((a) => via.has(a.id))) continue;
    g.quiet = quietLine(g.apis.length, [...new Set(g.apis.flatMap((a) => via.get(a.id)!))]);
  }
  return [...out.filter((g) => !g.quiet), ...out.filter((g) => g.quiet)];
}

/** A folded group (APIs changed only through shared functions): closed unless its API is the open one. */
function QuietGroup({ title, open, children }: { title: ReactNode; open: boolean; children: ReactNode }) {
  const [shown, setShown] = useState(open);
  useEffect(() => {
    if (open) setShown(true);
  }, [open]);
  return (
    <details open={shown} onToggle={(e) => setShown(e.currentTarget.open)} className="group/quiet flex flex-col">
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1 rounded-md outline-offset-2 focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
        <ChevronRight aria-hidden className="size-3.5 flex-none transition-transform group-open/quiet:rotate-90" />
        {title}
      </summary>
      {children}
    </details>
  );
}

function Index({ groups, current, more, onPick }: { groups: IndexGroup[]; current: string; more: number; onPick: (id: string) => void }) {
  return (
    <nav aria-label="APIs" className="flex min-w-0 flex-col gap-3.5 pb-3 @min-[860px]:sticky @min-[860px]:top-0 @min-[860px]:max-h-[calc(100dvh-24px)] @min-[860px]:overflow-y-auto">
      {groups.map((g, gi) => {
        const title = (
          <h3 id={`api-group-${gi}`} className={cn("font-bold", looksLikePath(g.name) ? "font-mono text-[12px] break-all" : "text-[13px]")}>
            {g.name}
          </h3>
        );
        const list = (
          <>
            {g.quiet ? <p className={cn("mt-px text-[12.5px] leading-snug", muted)}>{g.quiet}</p> : null}
            {g.note ? <p className={cn("mt-px text-[12.5px] leading-snug", muted)}>{g.note}</p> : null}
            <ul aria-labelledby={`api-group-${gi}`} className="mt-1.5 overflow-hidden rounded-[10px] border border-border bg-card">
              {g.apis.map((a) => {
                const on = a.id === current;
                return (
                  <li key={a.id} className="border-t border-border first:border-t-0">
                    <button
                      type="button"
                      aria-current={on ? "true" : undefined}
                      onClick={() => onPick(a.id)}
                      className={cn(
                        "flex w-full flex-col gap-0.5 px-3 py-2.25 text-left transition-colors outline-offset-[-2px] focus-visible:outline-2 focus-visible:outline-ring",
                        // the open API: ochre wash with an ochre hairline (a selection, never ochre fill)
                        on ? "bg-accent-soft shadow-[inset_0_0_0_1px_var(--accent)]" : "hover:bg-background/60",
                      )}
                    >
                      {titleIsRoute(a) ? (
                        // without Claude the title is the route: show it once
                        <span className="font-semibold">
                          <Route api={a} size="md" />
                        </span>
                      ) : (
                        <>
                          <span className="text-[13.5px] leading-snug font-semibold">{a.title}</span>
                          <span className={muted}>
                            <Route api={a} />
                          </span>
                        </>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          </>
        );
        return g.quiet ? (
          <QuietGroup key={gi} title={title} open={g.apis.some((a) => a.id === current)}>
            {list}
          </QuietGroup>
        ) : (
          <div key={gi} className="flex flex-col">
            {title}
            {list}
          </div>
        );
      })}
      {more > 0 ? <p className={cn("text-[12.5px]", muted)}>+{more} more</p> : null}
    </nav>
  );
}

function Roundel({ shared, n }: { shared: boolean; n: number }) {
  return (
    <span
      aria-hidden
      className={cn(
        "relative z-[1] grid size-6 place-items-center rounded-full border-[1.5px] font-mono text-[11.5px] leading-none font-semibold tabular-nums select-none",
        shared ? "border-dashed border-muted-foreground bg-card text-muted-foreground" : "border-accent bg-accent text-accent-foreground",
      )}
    >
      {shared ? "·" : n}
    </span>
  );
}

function Steps({ steps, onOpenCode }: { steps: StoryStep[]; onOpenCode: (at: StoryRef, from: HTMLElement) => void }) {
  return (
    <ol className="flex flex-col">
      {steps.map((s, i) => {
        const shared = s.n === null;
        const num = s.n ?? 0;
        const last = i === steps.length - 1;
        return (
          <li key={i} data-shared={shared ? "true" : "false"} className="relative grid grid-cols-[24px_minmax(0,1fr)] gap-3 pb-3 last:pb-0">
            {last ? null : <span aria-hidden className="absolute top-[26px] bottom-0 left-[11px] w-0.5 bg-connector" />}
            <Roundel shared={shared} n={num} />
            <div className="min-w-0">
              <p className={cn("pt-0.5 text-[14px]", shared && muted)}>
                <span className="sr-only">{shared ? "Shared checks: " : `Step ${num}: `}</span>
                {s.text}
                {s.mark ? (
                  <>
                    {" "}
                    <span
                      data-testid="step-mark"
                      title={s.mark === "new" ? "This step runs code this PR adds." : "This step runs code this PR changes."}
                      className={cn(
                        "ml-0.5 inline-block rounded-[4px] px-1.25 align-[1px] text-[10.5px] leading-[1.6] font-semibold",
                        s.mark === "new" ? "bg-diff-add text-diff-add-ink" : "bg-accent-soft text-accent-foreground",
                      )}
                    >
                      {s.mark === "new" ? "New" : "Changed"}
                    </span>
                  </>
                ) : null}
              </p>
              {s.data || s.refs.length > 0 ? (
                <div className="mt-0.75 flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
                  {s.data ? <span className="rounded-[4px] bg-accent-soft px-1.5 font-mono text-[11.5px] leading-[1.6] text-accent-foreground">{s.data}</span> : null}
                  {s.refs.map((r, k) => (
                    <FileLink key={k} at={r} onOpen={onOpenCode} />
                  ))}
                </div>
              ) : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function FieldName({ f }: { f: StoryField }) {
  return (
    <span className="flex flex-col">
      <span className="font-mono text-[12px] break-all">{f.name}</span>
      {f.type || !f.checked ? (
        <span className={cn("flex flex-wrap gap-x-1.5 text-[11.5px]", muted)}>
          {f.type ? <span className="font-mono">{f.type}</span> : null}
          {!f.checked ? (
            <span title="Its table's columns are unknown, so this name was not checked against them." className="border-b border-dashed border-muted-foreground">
              not checked
            </span>
          ) : null}
        </span>
      ) : null}
    </span>
  );
}

/** An op that only reads ("read", "select", or a list of those). */
const readsOnly = (op: string) => op.split(/[,\s]+/).filter(Boolean).every((o) => o === "read" || o === "select");

/** The tables an API touches that Claude did not describe for it: one quiet line, each a link to its Database card. */
function AlsoTouches({ tables, onOpenTable }: { tables: StoryApi["db"]; onOpenTable: (name: string) => void }) {
  if (tables.length === 0) return null;
  return (
    <p className={cn("text-[13px]", muted)}>
      {tables.every((t) => readsOnly(t.op)) ? "Also reads" : "Also touches"}:{" "}
      {tables.map((t, i) => (
        <span key={t.table}>
          {i > 0 ? ", " : ""}
          <button
            type="button"
            onClick={() => onOpenTable(t.table)}
            className="rounded-[3px] font-mono text-[12px] underline decoration-border underline-offset-3 transition-colors outline-offset-2 hover:text-foreground hover:decoration-foreground focus-visible:outline-2 focus-visible:outline-ring"
          >
            {t.table}
          </button>
        </span>
      ))}{" "}
      — see Database
    </p>
  );
}

function DbTables({ db, onOpenTable }: { db: StoryApi["db"]; onOpenTable: (name: string) => void }) {
  if (db.length === 0) return <p className={cn("text-[13.5px]", muted)}>This API reads and writes no table.</p>;
  // Claude described some of its tables: those in full, the rest in one line. Without Claude: every table's facts.
  const described = db.some((t) => t.described);
  const full = described ? db.filter((t) => t.described) : db;
  return (
    <div className="flex flex-col gap-2.5">
      {full.map((t, i) => {
        // without Claude there are no examples or meanings: the columns it touches, with their types
        const words = t.fields.some((f) => f.example || f.meaning);
        return (
          <div key={i} className="overflow-hidden rounded-[10px] border border-border">
            <TableHead name={t.table}>
              <OpPill>{t.op}</OpPill>
            </TableHead>
            {t.fields.length === 0 ? (
              <p className={cn("px-3 py-2 text-[13px]", muted)}>No fields known.</p>
            ) : (
              <div className="overflow-x-auto">
                <table aria-label={`${t.table} ${t.op}`} className="w-full border-collapse text-[13px]">
                  <thead>
                    <tr>
                      <th className={th}>Field</th>
                      {words ? (
                        <>
                          <th className={th}>Example</th>
                          <th className={th}>What it means</th>
                        </>
                      ) : (
                        <th className={th}>Type</th>
                      )}
                    </tr>
                  </thead>
                  <tbody className={tbody}>
                    {t.fields.map((f, k) => (
                      <tr key={k}>
                        <td className={cn(td, "w-[28%]")}>{words ? <FieldName f={f} /> : <FieldName f={{ ...f, type: undefined }} />}</td>
                        {words ? (
                          <>
                            <td className={cn(td, "font-mono text-[12px] break-all text-accent-foreground")}>{f.example ?? ""}</td>
                            <td className={td}>{f.meaning ?? ""}</td>
                          </>
                        ) : (
                          <td className={cn(td, "font-mono text-[12px]", muted)}>{f.type ?? ""}</td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        );
      })}
      {described ? <AlsoTouches tables={db.filter((t) => !t.described)} onOpenTable={onOpenTable} /> : null}
    </div>
  );
}

function Detail({
  api,
  group,
  k,
  of,
  prev,
  next,
  onPick,
  onOpenCode,
  onOpenTable,
}: {
  api: StoryApi;
  group: IndexGroup | undefined;
  k: number;
  of: number;
  prev: StoryApi | undefined;
  next: StoryApi | undefined;
  onPick: (id: string) => void;
  onOpenCode: (at: StoryRef, from: HTMLElement) => void;
  onOpenTable: (name: string) => void;
}) {
  let b = 0;
  const btn =
    "inline-flex min-h-8.5 items-center gap-1.5 rounded-md border px-3 py-1.5 text-[13px] font-semibold transition-colors outline-offset-2 focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-default";
  return (
    <article aria-labelledby="api-title" className="flex min-w-0 flex-col gap-3.5">
      <div className={cn("flex flex-wrap items-center gap-2.5 text-[12.5px]", muted)}>
        <span>
          {group?.name}
          {of > 1 ? ` · call ${k + 1} of ${of}` : ""}
        </span>
        <span className="flex-1" />
        <button
          type="button"
          aria-label="Previous API"
          disabled={!prev}
          onClick={() => prev && onPick(prev.id)}
          className={cn(btn, "border-border bg-card text-foreground enabled:hover:border-muted-foreground disabled:text-muted-foreground/70")}
        >
          <ChevronLeft aria-hidden className="size-3.5" />
          Previous
        </button>
        <button
          type="button"
          aria-label="Next API"
          disabled={!next}
          onClick={() => next && onPick(next.id)}
          className={cn(btn, "border-primary bg-primary text-primary-foreground enabled:hover:bg-primary/90 disabled:border-border disabled:bg-card disabled:text-muted-foreground/70")}
        >
          Next API
          <ChevronRight aria-hidden className="size-3.5" />
        </button>
      </div>

      <header className="flex flex-col gap-1">
        <h2 id="api-title" className="text-[28px] leading-[1.15] font-bold tracking-[-0.02em] text-balance break-words">
          {api.title}
        </h2>
        {titleIsRoute(api) ? null : <Route api={api} size="md" />}
        {api.who ? (
          <p className="mt-1.5 flex items-start gap-2 text-[14px]">
            <UserRound aria-hidden className="mt-0.75 size-3.75 flex-none text-muted-foreground" />
            <span>
              <b className="font-bold">Who calls it:</b> {api.who}
            </span>
          </p>
        ) : null}
      </header>

      {!api.isNew && api.changed ? (
        <section aria-labelledby="api-changed" className="rounded-xl border border-accent/50 bg-accent-soft/60 px-4 py-3">
          <h3 id="api-changed" className="mb-1 text-[13px] font-bold">
            What this PR changes here
          </h3>
          <p className="text-[14px] text-pretty">{api.changed}</p>
        </section>
      ) : null}

      {api.example ? (
        <Block id="api-send" n={++b} title="You send">
          <Example text={withRequestLine(api, api.example.request)} label="Example request" />
          <p className={cn("mt-2 text-[13px]", muted)}>
            {api.example.note ? `${api.example.note} ` : ""}Made-up data.
          </p>
        </Block>
      ) : null}

      <Block id="api-steps" n={++b} title="What happens, step by step">
        {api.steps.length === 0 ? <p className={cn("text-[13.5px]", muted)}>No steps known.</p> : <Steps steps={api.steps} onOpenCode={onOpenCode} />}
        {api.steps.some((s) => s.refs.length > 0) ? <p className={cn("mt-2 text-[13px]", muted)}>Click a file name to see its code.</p> : null}
      </Block>

      <Block id="api-db" n={++b} title="Database">
        <DbTables db={api.db} onOpenTable={onOpenTable} />
      </Block>

      <Block id="api-back" n={++b} title="You get back">
        {api.reply?.example ? <Example text={api.reply.example} label="Example reply" /> : null}
        {api.reply?.text ? <p className={cn("text-[14px]", api.reply.example && "mt-2")}>{api.reply.text}</p> : null}
        {!api.reply?.example && !api.reply?.text ? <p className={cn("text-[13.5px]", muted)}>No example reply.</p> : null}
        {api.errors.length > 0 ? (
          <>
            <h4 className="mt-3.5 mb-1.5 text-[13px] font-bold">If it goes wrong</h4>
            <div className="overflow-hidden rounded-[10px] border border-border">
              <table aria-label="If it goes wrong" className="w-full border-collapse text-[13px]">
                <tbody className={tbody}>
                  {api.errors.map((e, i) => (
                    <tr key={i}>
                      {/* oxblood with the code's own words beside it: never colour alone */}
                      <td className={cn(td, "w-[1%] font-mono text-[12px] whitespace-nowrap text-destructive")}>{e.code}</td>
                      <td className={td}>{e.meaning}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : null}
      </Block>
    </article>
  );
}

export function ApisTab({
  story,
  api,
  more,
  onPick,
  onOpenCode,
  onOpenTable,
}: {
  story: PrStory;
  api: string | undefined;
  more: number;
  onPick: (id: string) => void;
  onOpenCode: (at: StoryRef, from: HTMLElement) => void;
  onOpenTable: (name: string) => void;
}) {
  const groups = indexGroups(story);
  const order = groups.flatMap((g) => g.apis);
  const current = order.find((a) => a.id === api) ?? order[0];
  const detailRef = useRef<HTMLDivElement>(null);
  const shown = useRef(current?.id);
  useEffect(() => {
    // a new API was picked: bring its top into view (the index may sit above it on a narrow screen)
    if (current && shown.current !== current.id) detailRef.current?.scrollIntoView?.({ block: "start" });
    shown.current = current?.id;
  }, [current]);

  if (!current) return <p className={cn("text-[13.5px]", muted)}>This PR adds or changes no API, queue consumer or page.</p>;
  const at = order.indexOf(current);
  const group = groups.find((g) => g.apis.includes(current));
  return (
    <div className="flex flex-col gap-3.5">
      <p className={cn("text-[13px]", muted)}>Pick an API on the left. Read it top to bottom: what it does, an example, the steps, the database, the reply.</p>
      <div className="grid grid-cols-1 items-start gap-5.5 @min-[860px]:grid-cols-[290px_minmax(0,1fr)]">
        <Index groups={groups} current={current.id} more={more} onPick={onPick} />
        <div ref={detailRef} className="min-w-0 scroll-mt-4">
          {/* no key: Previous / Next keep their place (and keyboard focus) as the API changes */}
          <Detail
            api={current}
            group={group}
            k={group ? group.apis.indexOf(current) : 0}
            of={group?.apis.length ?? 1}
            prev={order[at - 1]}
            next={order[at + 1]}
            onPick={onPick}
            onOpenCode={onOpenCode}
            onOpenTable={onOpenTable}
          />
        </div>
      </div>
    </div>
  );
}
