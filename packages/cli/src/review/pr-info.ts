import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dataError } from "../errors.js";
import { git } from "../workspace/git.js";
import { END, START } from "./pr-body.js";

// 0.7 story §2c: the PR's own description, a source Claude may quote for the problem. From `--body-file`, or — on
// GitHub only, when the gh CLI is there and works — `gh pr view`. Never required: any failure means "no description".

export interface PrInfo {
  title?: string;
  body?: string;
  /** The PR's number on GitHub. */
  number?: number;
}

/** The description without codeloom's own block (it is not the author's words). */
export function stripCodeloomBlock(body: string): string {
  let out = body;
  for (;;) {
    const a = out.indexOf(START);
    const b = a === -1 ? -1 : out.indexOf(END, a);
    if (a === -1 || b === -1) return out.trim();
    out = `${out.slice(0, a)}${out.slice(b + END.length)}`;
  }
}

/** The text of `--body-file`, without codeloom's own block (a usage error when it cannot be read). */
export function readBodyFile(path: string): string {
  try {
    return stripCodeloomBlock(readFileSync(path, "utf8"));
  } catch {
    throw dataError(`--body-file ${path} cannot be read.`);
  }
}

/** Whether `dir`'s origin is on github.com. */
function onGitHub(dir: string): boolean {
  try {
    return /github\.com[:/]/i.test(git(dir, ["remote", "get-url", "origin"]).trim());
  } catch {
    return false;
  }
}

/** The open PR of `dir`'s branch from `gh pr view --json title,body,number` — only on GitHub with gh on PATH and signed in;
 * undefined on any failure (no PR, no gh, no network, 10 s timeout). Read only. */
export function ghPrInfo(dir: string): PrInfo | undefined {
  if (!onGitHub(dir)) return undefined;
  try {
    const out = execFileSync("gh", ["pr", "view", "--json", "title,body,number"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000, maxBuffer: 4 * 1024 * 1024 });
    const parsed = JSON.parse(out) as { title?: unknown; body?: unknown; number?: unknown };
    return {
      ...(typeof parsed.title === "string" && parsed.title.trim() !== "" ? { title: parsed.title.trim() } : {}),
      ...(typeof parsed.number === "number" && Number.isSafeInteger(parsed.number) && parsed.number > 0 ? { number: parsed.number } : {}),
      ...(typeof parsed.body === "string" && stripCodeloomBlock(parsed.body) !== "" ? { body: stripCodeloomBlock(parsed.body) } : {}),
    };
  } catch {
    return undefined;
  }
}
