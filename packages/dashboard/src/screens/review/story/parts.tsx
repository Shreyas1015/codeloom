import type { ReactNode } from "react";
import type { StoryApi, StoryRef } from "@/api/types";
import { Breakable } from "@/lib/breakable";
import { cn } from "@/lib/utils";

// Small pieces the four story tabs share. Every string is from the PR or from Claude: React text only.

export const muted = "text-muted-foreground";

/** "GET", "PUT", …; a queue consumer is "QUEUE" and a page "PAGE". */
export function verbOf(api: Pick<StoryApi, "kind" | "method">): string {
  if (api.method) return api.method.toUpperCase();
  if (api.kind === "consumer") return "QUEUE";
  if (api.kind === "page") return "PAGE";
  return "API";
}

/** The path, or the queue a consumer reads. */
export function whereOf(api: Pick<StoryApi, "path" | "queue">): string {
  return api.path ?? api.queue ?? "";
}

// Reads stay viridian (the API lane), writes are the UI blue, a delete keeps its word in oxblood on white with
// an oxblood edge (the word is the second cue), a queue sits in the queue lane's wash.
const VERB_TONE: Record<string, string> = {
  GET: "bg-lane-api-soft text-lane-api",
  POST: "bg-lane-ui-soft text-lane-ui",
  PUT: "bg-lane-ui-soft text-lane-ui",
  PATCH: "bg-lane-ui-soft text-lane-ui",
  DELETE: "bg-card text-destructive shadow-[inset_0_0_0_1px_var(--destructive)]",
  QUEUE: "bg-lane-queue-soft text-lane-db",
  PAGE: "bg-lane-ui-soft text-lane-ui",
};

/** The title is only the route itself (no Claude words yet): "PUT /api/invoices/:id", "queue invoice.paid". */
export function titleIsRoute(api: Pick<StoryApi, "title" | "kind" | "method" | "path" | "queue">): boolean {
  const t = api.title.trim();
  return t === `${verbOf(api)} ${whereOf(api)}` || t === `${verbOf(api).toLowerCase()} ${whereOf(api)}` || t === whereOf(api);
}

/** A group named after a file (codeloom's own grouping without Claude) reads as a path. */
export const looksLikePath = (name: string) => /\//.test(name) && /\.[A-Za-z0-9]{1,5}$/.test(name) && !/\s/.test(name);

export function Verb({ api }: { api: Pick<StoryApi, "kind" | "method"> }) {
  const v = verbOf(api);
  return <span className={cn("flex-none rounded-[4px] px-1.25 font-mono text-[10.5px] leading-[1.6] font-semibold", VERB_TONE[v] ?? "bg-muted text-foreground")}>{v}</span>;
}

/** Method pill + path, the way an API is named on every tab. */
export function Route({ api, size = "sm" }: { api: Pick<StoryApi, "kind" | "method" | "path" | "queue">; size?: "sm" | "md" }) {
  return (
    <span className={cn("flex min-w-0 items-baseline gap-1.5", size === "md" ? "text-[12.5px]" : "text-[11.5px]")}>
      <Verb api={api} />
      <span className="min-w-0 font-mono break-words">
        <Breakable text={whereOf(api)} />
      </span>
    </span>
  );
}

const baseName = (file: string) => file.slice(file.lastIndexOf("/") + 1);

/** "invoices_controller.ts:42": opens that code in the drawer. The full repo path is its tooltip. */
export function FileLink({ at, onOpen }: { at: StoryRef; onOpen: (at: StoryRef, from: HTMLElement) => void }) {
  return (
    <button
      type="button"
      title={`${at.repo}/${at.file}:${at.line}`}
      onClick={(e) => onOpen(at, e.currentTarget)}
      className={cn(
        "rounded-[3px] font-mono text-[11.5px] underline decoration-border underline-offset-3 transition-colors outline-offset-2 hover:text-foreground hover:decoration-foreground focus-visible:outline-2 focus-visible:outline-ring",
        muted,
      )}
    >
      {baseName(at.file)}:{at.line}
    </button>
  );
}

/** A numbered white block of one API's page ("1 You send", "2 What happens, step by step", …). */
export function Block({ id, n, title, children }: { id: string; n: number; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="rounded-xl border border-border bg-card px-4 pt-3.5 pb-4">
      <h3 id={id} className="mb-2.5 flex items-center gap-2 text-[15px] font-bold">
        <span aria-hidden className="grid size-5 flex-none place-items-center rounded-full border-[1.5px] border-foreground font-mono text-[11px] leading-none font-semibold">
          {n}
        </span>
        {title}
      </h3>
      {children}
    </section>
  );
}

/** JSON pretty-printed (2 spaces) when `text` parses as a JSON object or array; else undefined. */
function prettyJson(text: string): string | undefined {
  const t = text.trim();
  if (!/^[[{]/.test(t)) return undefined;
  try {
    return JSON.stringify(JSON.parse(t), null, 2);
  } catch {
    return undefined;
  }
}

/** An example as a person reads it: a JSON object or array pretty-printed (2 spaces) — the whole text, or the
 * body after its request line (and any header lines); anything else exactly as written. */
export function prettyExample(text: string): string {
  const whole = prettyJson(text);
  if (whole !== undefined) return whole;
  const lines = text.split("\n");
  for (let i = 1; i < lines.length; i++) {
    if (!/^\s*[[{]/.test(lines[i]!)) continue;
    const body = prettyJson(lines.slice(i).join("\n"));
    if (body !== undefined) return [...lines.slice(0, i), body].join("\n");
    break;
  }
  return text;
}

/** A request example as sent: when it does not start with its own "METHOD /path" line, the API's method and path
 * come first (a route only). */
export function withRequestLine(api: Pick<StoryApi, "kind" | "method" | "path">, text: string): string {
  if (api.kind !== "route" || !api.method || !api.path) return text;
  const first = text.split("\n").find((l) => l.trim() !== "") ?? "";
  if (/^\s*[A-Z]+\s+\S/.test(first)) return text;
  return `${api.method.toUpperCase()} ${api.path}\n${text}`;
}

/** Example code (a request or a reply): mono on a faint ground, scrolls sideways, keeps its lines; JSON is
 * pretty-printed. */
export function Example({ text, label }: { text: string; label: string }) {
  return (
    <pre tabIndex={0} aria-label={label} className="overflow-x-auto rounded-lg border border-border bg-background/60 px-3 py-2.5 font-mono text-xs leading-[1.6] whitespace-pre [font-variant-ligatures:none]">
      {prettyExample(text)}
    </pre>
  );
}

/** The umber table header strip: the table's name in mono, then its operation or a "new" pill. */
export function TableHead({ name, children }: { name: string; children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-2 bg-lane-db-soft px-3 py-2 text-[13px] font-bold text-lane-db">
      <span className="font-mono text-[12.5px] break-all">{name}</span>
      {children}
    </div>
  );
}

export function OpPill({ children }: { children: ReactNode }) {
  return <span className="rounded-[4px] bg-card px-1.5 text-[10.5px] leading-[1.6] font-semibold text-lane-db shadow-[inset_0_0_0_1px_currentColor]">{children}</span>;
}

export const th = "border-b border-border bg-background/40 px-3 py-1.5 text-left text-[12px] font-semibold text-muted-foreground";
export const td = "border-b border-border px-3 py-1.75 align-top";
/** On a <tbody>: the last row drops its bottom hairline (the card edge closes it). */
export const tbody = "[&>tr:last-child>td]:border-b-0";
