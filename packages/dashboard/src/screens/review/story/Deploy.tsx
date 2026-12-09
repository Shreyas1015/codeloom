import type { PrStory, StoryRef, SummaryRisk } from "@/api/types";
import { cn } from "@/lib/utils";
import { FileLink, muted } from "./parts";

// Before deploying (story design §1): the new migrations in order, the new env vars (name, default, where read),
// and the other risk items codeloom found (Docker, CI, schema) — each with Claude's plain note when checked.

const RISK_WORD: Record<string, string> = { migration: "Migration", schema: "Schema", env: "Env", docker: "Docker", ci: "CI" };
const notesOf = (r: SummaryRisk | undefined): string => (r ? r.notes.filter((n) => typeof n === "string" && n !== "").join("; ") : "");

/** Claude's notes per migration and per env var, and the risks left for "Also check" (packages/cli's
 * deployNotes): a migration or env risk is the same item as the fact for its file, so its note goes on that fact
 * (an env risk naming some of the file's vars on theirs, else on the file's first) and it is not listed again; one
 * with no fact stays only when Claude noted it. Docker, CI, schema and Claude's own items always stay. */
export function deployNotes(deploy: PrStory["deploy"], risks: SummaryRisk[]): { migrations: string[][]; env: string[][]; others: SummaryRisk[] } {
  const migrations = deploy.migrations.map((): string[] => []);
  const env = deploy.env.map((): string[] => []);
  const others: SummaryRisk[] = [];
  const sameFile = (file: string, fact: string) => file === fact || file.endsWith(`/${fact}`) || fact.endsWith(`/${file}`);
  for (const r of risks) {
    const file = r.file;
    if (!r.detected || (r.kind !== "migration" && r.kind !== "env") || !file) {
      others.push(r);
      continue;
    }
    const notes = r.notes.filter((n) => typeof n === "string" && n !== "");
    let targets: string[][];
    if (r.kind === "migration") targets = deploy.migrations.flatMap((m, i) => (sameFile(file, m) || file.includes(m) ? [migrations[i]!] : []));
    else {
      const inFile = deploy.env.flatMap((e, i) => (sameFile(file, e.file) ? [{ e, i }] : []));
      const named = inFile.filter(({ e }) => (r.detail ?? "").split(/[^A-Za-z0-9_]+/).includes(e.name));
      targets = (named.length > 0 ? named : inFile.slice(0, 1)).map(({ i }) => env[i]!);
    }
    if (targets.length > 0) for (const t of targets) t.push(...notes);
    else if (notes.length > 0) others.push(r);
  }
  return { migrations, env, others };
}

function ClaudeNote({ text }: { text: string }) {
  return text ? <span className={cn("block font-sans text-[13px]", muted)}>Claude: {text}</span> : null;
}

export function DeployTab({
  story,
  risks,
  repoOf,
  onOpenCode,
}: {
  story: PrStory;
  risks: SummaryRisk[];
  repoOf: (file: string) => string;
  onOpenCode: (at: StoryRef, from: HTMLElement) => void;
}) {
  const { migrations, env } = story.deploy;
  const notes = deployNotes(story.deploy, risks);
  const other = notes.others;
  if (migrations.length === 0 && env.length === 0 && other.length === 0) {
    return <p className={cn("text-[13.5px]", muted)}>Nothing to do before deploying: no new migrations, env vars or other risks found.</p>;
  }
  let n = 0;
  const h = "mb-2 text-[15px] font-bold";
  return (
    <div className="flex max-w-[860px] flex-col gap-4.5 rounded-xl border border-border bg-card px-4.5 py-4">
      {migrations.length > 0 ? (
        <section>
          <h3 className={h}>
            {++n}. Run {migrations.length === 1 ? "1 migration" : `${migrations.length} migrations, in this order`}
          </h3>
          <ol aria-label="Migrations" className="flex flex-col gap-1">
            {migrations.map((m, i) => (
              <li key={i} className="font-mono text-[12px] break-all">
                {m}
                <ClaudeNote text={notes.migrations[i]!.join("; ")} />
              </li>
            ))}
          </ol>
        </section>
      ) : null}
      {env.length > 0 ? (
        <section>
          <h3 className={h}>
            {++n}. {env.length === 1 ? "New env var" : `${env.length} new env vars`}
          </h3>
          <ul aria-label="New env vars" className="flex flex-col gap-1.5">
            {env.map((e, i) => (
              <li key={i} className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 text-[13.5px]">
                <code className="font-mono text-[12.5px] font-semibold break-all">{e.name}</code>
                <span className={muted}>{e.default !== undefined ? `default ${e.default}` : "no default"}</span>
                <span className={cn("flex items-baseline gap-1", muted)}>
                  read in <FileLink at={{ repo: repoOf(e.file), file: e.file, line: e.line, fn: e.name, ref: "" }} onOpen={onOpenCode} />
                </span>
                {notes.env[i]!.length > 0 ? (
                  <span className="basis-full">
                    <ClaudeNote text={notes.env[i]!.join("; ")} />
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {other.length > 0 ? (
        <section>
          <h3 className={h}>{++n}. Also check</h3>
          <ul aria-label="Also check" className="flex flex-col gap-1.5 text-[13.5px]">
            {other.map((r, i) => (
              <li key={i}>
                {r.detected ? (
                  <>
                    {(r.kind && RISK_WORD[r.kind]) ?? "Check"}: <code className="font-mono text-[12.5px] break-all">{r.file}</code>
                    {r.detail ? ` — ${r.detail}` : ""}
                    <ClaudeNote text={notesOf(r)} />
                  </>
                ) : (
                  <>
                    {r.file ? (
                      <>
                        <code className="font-mono text-[12.5px] break-all">{r.file}</code> —{" "}
                      </>
                    ) : null}
                    <span>Claude: {notesOf(r)}</span>
                  </>
                )}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
