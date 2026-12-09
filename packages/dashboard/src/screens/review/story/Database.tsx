import { ChevronRight, Info } from "lucide-react";
import { useEffect, useState } from "react";
import type { PrStory, StoryApi, StoryRef, StoryTable } from "@/api/types";
import { cn } from "@/lib/utils";
import { FileLink, muted, tbody, td, th } from "./parts";

// Database (story design §1): every table the PR creates or alters and every table its APIs touch — one card
// each with what it is for, the APIs that use it, and what each column means (type and "generated" quietly).
// The PR's own tables (new or altered) come first; the existing tables its APIs only use are folded below them.

/** The PR creates or alters it: one of the tables the Database tab counts. */
export const ownTable = (t: StoryTable) => t.isNew || t.altered === true;

export const tableAnchor = (name: string) => `story-table-${name.replace(/[^A-Za-z0-9_-]/g, "_")}`;

function quietType(c: { type?: string; generated?: boolean }): string {
  return [c.type, c.generated ? "generated" : undefined].filter(Boolean).join(" · ");
}

function Columns({ columns }: { columns: NonNullable<StoryTable["columns"]> }) {
  // without Claude there are no meanings: names and types
  const words = columns.some((c) => c.meaning);
  return (
    <div className="overflow-x-auto border-t border-border">
      <table className="w-full border-collapse text-[13px]">
        <thead>
          <tr>
            <th className={th}>Field</th>
            <th className={th}>{words ? "What it means" : "Type"}</th>
          </tr>
        </thead>
        <tbody className={tbody}>
          {columns.map((c, i) => {
            const type = quietType(c);
            return (
              <tr key={i}>
                <td className={cn(td, "w-[38%]")}>
                  <span className="block font-mono text-[12px] break-all">{c.name}</span>
                  {words && type ? <span className={cn("block font-mono text-[11.5px]", muted)}>{type}</span> : null}
                </td>
                <td className={cn(td, !words && cn("font-mono text-[12px]", muted))}>{words ? (c.meaning ?? "") : type}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Card({
  table,
  apiById,
  repoOf,
  onOpenApi,
  onOpenCode,
}: {
  table: StoryTable;
  apiById: Map<string, StoryApi>;
  repoOf: (file: string) => string;
  onOpenApi: (id: string) => void;
  onOpenCode: (at: StoryRef, from: HTMLElement) => void;
}) {
  const id = tableAnchor(table.name);
  const used = table.usedBy.map((u) => apiById.get(u)).filter((a): a is StoryApi => a !== undefined);
  return (
    <section id={id} aria-labelledby={`${id}-name`} className="scroll-mt-4 overflow-hidden rounded-xl border border-border bg-card">
      <div className="flex flex-wrap items-center gap-2 bg-lane-db-soft px-3 py-2 text-lane-db">
        <h3 id={`${id}-name`} className="font-mono text-[13.5px] font-bold break-all">
          {table.name}
        </h3>
        {table.isNew || table.altered ? (
          <span className="rounded-[4px] bg-card px-1.5 text-[10.5px] leading-[1.6] font-semibold shadow-[inset_0_0_0_1px_currentColor]">{table.isNew ? "new" : "altered"}</span>
        ) : null}
        {table.file ? (
          <span className="ml-auto">
            <FileLink at={{ repo: repoOf(table.file), file: table.file, line: table.line ?? 1, fn: table.name, ref: "" }} onOpen={onOpenCode} />
          </span>
        ) : null}
      </div>
      {table.about ? <p className="px-3 pt-2.5 pb-1.5 text-[13.5px]">{table.about}</p> : null}
      {used.length > 0 ? (
        <div className={cn("flex flex-wrap items-center gap-1.5 px-3 pb-2.5 text-[12px]", !table.about && "pt-2.5")}>
          <span className={cn("mr-0.5 font-semibold", muted)}>Used by</span>
          {used.map((a) => (
            <button
              key={a.id}
              type="button"
              aria-label={`Used by: ${a.title}`}
              onClick={() => onOpenApi(a.id)}
              className="rounded-[4px] border border-border px-1.5 py-px text-[11.5px] font-semibold transition-colors outline-offset-2 hover:border-muted-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              {a.title}
            </button>
          ))}
        </div>
      ) : null}
      {table.columns === null ? (
        <p className={cn("border-t border-border px-3 py-2.5 text-[13px]", muted)}>Columns unknown: codeloom could not read this table's definition.</p>
      ) : table.columns.length === 0 ? (
        <p className={cn("border-t border-border px-3 py-2.5 text-[13px]", muted)}>No columns found.</p>
      ) : (
        <Columns columns={table.columns} />
      )}
    </section>
  );
}

export function DatabaseTab({
  story,
  focusTable,
  repoOf,
  onOpenApi,
  onOpenCode,
}: {
  story: PrStory;
  focusTable: string | undefined;
  repoOf: (file: string) => string;
  onOpenApi: (id: string) => void;
  onOpenCode: (at: StoryRef, from: HTMLElement) => void;
}) {
  const apiById = new Map(story.apis.map((a) => [a.id, a]));
  const own = story.tables.filter(ownTable);
  const existing = story.tables.filter((t) => !ownTable(t));
  // a link to an existing table opens the fold first
  const [openExisting, setOpenExisting] = useState(() => existing.some((t) => t.name === focusTable));
  useEffect(() => {
    if (!focusTable) return;
    if (existing.some((t) => t.name === focusTable)) setOpenExisting(true);
    // after the fold opens
    const frame = window.requestAnimationFrame(() => document.getElementById(tableAnchor(focusTable))?.scrollIntoView?.({ block: "start" }));
    return () => window.cancelAnimationFrame(frame);
  }, [focusTable]);
  if (story.tables.length === 0) return <p className={cn("text-[13.5px]", muted)}>This PR creates, alters and touches no table.</p>;
  const grid = "grid grid-cols-1 items-start gap-3.5 @min-[860px]:grid-cols-2";
  const cards = (tables: StoryTable[]) => tables.map((t) => <Card key={t.name} table={t} apiById={apiById} repoOf={repoOf} onOpenApi={onOpenApi} onOpenCode={onOpenCode} />);
  return (
    <div className="flex flex-col gap-3.5">
      {story.unitTip ? (
        <p className={cn("flex items-start gap-2 text-[13px]", muted)}>
          <Info aria-hidden className="mt-0.5 size-3.75 flex-none" />
          <span>{story.unitTip}</span>
        </p>
      ) : null}
      {own.length > 0 ? <div className={grid}>{cards(own)}</div> : <p className={cn("text-[13.5px]", muted)}>This PR creates and alters no table.</p>}
      {existing.length > 0 ? (
        <details open={openExisting} onToggle={(e) => setOpenExisting(e.currentTarget.open)} className="group mt-1">
          <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 rounded-md text-[14px] font-bold outline-offset-2 focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
            <ChevronRight aria-hidden className="size-4 transition-transform group-open:rotate-90" />
            Existing tables these APIs use ({existing.length})
          </summary>
          <div className={cn(grid, "mt-3")}>{cards(existing)}</div>
        </details>
      ) : null}
    </div>
  );
}
