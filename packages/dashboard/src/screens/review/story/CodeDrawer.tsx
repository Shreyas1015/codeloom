import { X } from "lucide-react";
import { useEffect, useMemo, useRef } from "react";
import { useCode } from "@/api/queries";
import { NotInSnapshotError, type SnapshotInfo } from "@/api/static";
import type { ReviewNodeChange, StoryRef } from "@/api/types";
import { cn } from "@/lib/utils";
import { useGithubHref } from "../ReviewCodePanel";
import { diffLines } from "../diff";
import { muted } from "./parts";

// The code drawer (story design §1): code opens on the right, never inline. A changed function shows whole, with
// its new lines green and removed lines red in place; the step's line is marked. Other code is read from the
// snapshot around that line.

export interface DrawerLine {
  type: "context" | "add" | "del";
  /** The head line number (absent on a removed line). */
  n?: number;
  text: string;
}

/** A changed function as one listing: its code at head, each added line marked, each removed line put back where
 * it was cut. A deleted function is all removed lines. */
export function unifiedLines(node: ReviewNodeChange): DrawerLine[] {
  if (!node.after) return (node.before?.text.split("\n") ?? []).map((text) => ({ type: "del", text }));
  const added = new Set<number>();
  // removed lines keyed by the head line they sit before
  const removedBefore = new Map<number, string[]>();
  let pending: string[] = [];
  let lastNew = node.after.start - 1;
  for (const l of diffLines(node.hunks)) {
    if (l.type === "del") {
      pending.push(l.text);
      continue;
    }
    const n = l.newLine!;
    if (l.type === "add") added.add(n);
    if (pending.length > 0) {
      removedBefore.set(n, [...(removedBefore.get(n) ?? []), ...pending]);
      pending = [];
    }
    lastNew = n;
  }
  if (pending.length > 0) removedBefore.set(lastNew + 1, [...(removedBefore.get(lastNew + 1) ?? []), ...pending]);

  const out: DrawerLine[] = [];
  const lines = node.after.text.split("\n");
  lines.forEach((text, i) => {
    const n = node.after!.start + i;
    for (const r of removedBefore.get(n) ?? []) out.push({ type: "del", text: r });
    out.push({ type: added.has(n) ? "add" : "context", n, text });
  });
  for (const r of removedBefore.get(node.after.start + lines.length) ?? []) out.push({ type: "del", text: r });
  return out;
}

const baseName = (file: string) => file.slice(file.lastIndexOf("/") + 1);

function Listing({ lines, focus }: { lines: DrawerLine[]; focus: number }) {
  const focusRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    focusRef.current?.scrollIntoView?.({ block: "center" });
  }, [lines, focus]);
  const width = Math.max(2, ...lines.map((l) => String(l.n ?? "").length));
  return (
    <pre tabIndex={0} aria-label="Code" className="min-w-max py-1.5 font-mono text-xs leading-[1.65] text-foreground [font-variant-ligatures:none]">
      <code className="block">
        {lines.map((l, i) => {
          const Tag = l.type === "add" ? "ins" : l.type === "del" ? "del" : "div";
          const on = l.n !== undefined && l.n === focus;
          return (
            <Tag
              key={i}
              ref={on ? (el: HTMLElement | null) => void (focusRef.current = el) : undefined}
              data-focus={on ? "true" : undefined}
              data-line-type={l.type}
              className={cn(
                "flex pr-3.5 no-underline",
                l.type === "add" && "bg-diff-add",
                l.type === "del" && "bg-diff-delete",
                // the step's line: its number on an ochre tab, with a deep-ochre hairline above and below
                on && "shadow-[inset_0_1px_0_var(--ring),inset_0_-1px_0_var(--ring)]",
              )}
            >
              <span
                className={cn("flex-none pr-2 pl-3 text-right tabular-nums select-none", on ? "bg-accent font-semibold text-accent-foreground" : "text-muted-foreground")}
                style={{ minWidth: `calc(${width}ch + 1.25rem)` }}
              >
                {l.n ?? ""}
              </span>
              <span aria-hidden className={cn("w-4 flex-none text-center select-none", l.type === "add" ? "text-diff-add-ink" : l.type === "del" ? "text-diff-delete-ink" : "text-muted-foreground")}>
                {l.type === "add" ? "+" : l.type === "del" ? "−" : ""}
              </span>
              <span className="whitespace-pre">{l.text === "" ? " " : l.text}</span>
            </Tag>
          );
        })}
      </code>
    </pre>
  );
}

/** Code around `at.line` read from the snapshot (code the PR did not change, or no function of it). */
function FileCode({ at }: { at: StoryRef }) {
  const start = Math.max(1, at.line - 80);
  const code = useCode(at.repo, at.file, start, at.line + 80);
  if (code.error) {
    return (
      <p role="alert" className="px-4 py-3 text-[13px] text-destructive">
        {code.error instanceof NotInSnapshotError ? "This code is not in the snapshot: it keeps only the files the PR's stories reach." : code.error.message}
      </p>
    );
  }
  if (!code.data) return <p className={cn("px-4 py-3 text-[13px]", muted)}>Loading code…</p>;
  const lines: DrawerLine[] = code.data.text.split("\n").map((text, i) => ({ type: "context", n: code.data.startLine + i, text }));
  return <Listing lines={lines} focus={at.line} />;
}

export function CodeDrawer({
  at,
  node,
  fileChanged,
  repoPath,
  snapshot,
  onClose,
}: {
  at: StoryRef;
  /** The changed function `at` is in, when it is one. */
  node: ReviewNodeChange | undefined;
  /** The file is among the PR's changed files. */
  fileChanged: boolean;
  repoPath: string | undefined;
  snapshot: SnapshotInfo | null;
  onClose: () => void;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const lines = useMemo(() => (node ? unifiedLines(node) : undefined), [node]);
  const href = useGithubHref(snapshot, repoPath, at.file);
  useEffect(() => {
    closeRef.current?.focus();
  }, [at]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const mode = node
    ? node.before === null
      ? "New in this PR: every line is new (green)."
      : node.after === null
        ? "Deleted in this PR."
        : "Changed in this PR: green added, red removed."
    : fileChanged
      ? "This file changed in this PR; shown as it is now."
      : "Not changed by this PR.";

  return (
    <aside
      role="dialog"
      aria-modal="false"
      aria-labelledby="code-drawer-title"
      className="fixed inset-y-0 right-0 z-30 flex w-[min(580px,94vw)] animate-in flex-col border-l border-border bg-card shadow-[-8px_0_28px_rgb(20_40_35_/_0.14)] duration-200 slide-in-from-right"
    >
      <header className="flex items-start gap-2.5 border-b border-border px-4 pt-3.5 pb-3">
        <div className="min-w-0 flex-1">
          <h2 id="code-drawer-title" className="text-[14px] font-bold break-all">
            {baseName(at.file)}
          </h2>
          <p className={cn("mt-0.5 font-mono text-[12px] break-all", muted)}>
            {at.repo}/{at.file}:{at.line}
          </p>
          <p className={cn("mt-1 text-[13px]", muted)}>
            {mode}
            {href ? (
              <>
                {" "}
                <a href={href} target="_blank" rel="noreferrer" className="font-semibold text-primary underline-offset-3 hover:underline focus-visible:outline-2 focus-visible:outline-ring">
                  Comment on GitHub ↗
                </a>
              </>
            ) : null}
          </p>
        </div>
        <button
          ref={closeRef}
          type="button"
          aria-label="Close the code"
          onClick={onClose}
          className="grid size-7 flex-none place-items-center rounded-md text-muted-foreground transition-colors outline-offset-2 hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        >
          <X aria-hidden className="size-3.5" />
        </button>
      </header>
      <div className="min-h-0 flex-1 overflow-auto">{lines ? <Listing lines={lines} focus={at.line} /> : <FileCode at={at} />}</div>
    </aside>
  );
}
