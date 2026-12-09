import { relative } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { buildCheckPacketWithReview } from "../../review/packet.js";
import { PrReviewInputShape, rememberPacket, savePrReview } from "../../review/saved.js";
import { prApi, prTable } from "../../review/story-store.js";
import { loadWorkspace } from "../../workspace/repos.js";
import { withErrors } from "../result.js";
import type { ServerOptions } from "../server.js";

// 0.5 spec §3: Claude checks codeloom's PR draft. pr_check_packet hands it the small packet; save_pr_review is
// the trust boundary for what it sends back (review/saved.ts).

/** The check packet for `merge-base(base, HEAD)..HEAD`, kept in .codeloom/reviews/ for save_pr_review. */
export function prCheckPacketTool(start: string, args: { base: string; repo?: string }): Record<string, unknown> {
  const repoId = args.repo?.trim() || undefined;
  const { packet, review } = buildCheckPacketWithReview(start, args.base, repoId !== undefined ? { repoId } : {});
  rememberPacket(start, packet, review);
  return packet as unknown as Record<string, unknown>;
}

export function savePrReviewTool(start: string, input: unknown): Record<string, unknown> {
  const { path, review, warnings } = savePrReview(start, input);
  const { root } = loadWorkspace(start);
  return {
    saved: true,
    head: review.head,
    path: relative(root, path).split(/[\\/]/).join("/"),
    checkedOn: review.savedAt.slice(0, 10),
    ...(review.story !== undefined ? { story: true } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export function prApiTool(start: string, args: { id: string; head?: string }): Record<string, unknown> {
  return prApi(start, { id: args.id, ...(args.head?.trim() ? { head: args.head.trim() } : {}) });
}

export function prTableTool(start: string, args: { name: string; head?: string }): Record<string, unknown> {
  return prTable(start, { name: args.name, ...(args.head?.trim() ? { head: args.head.trim() } : {}) });
}

export function registerPrReviewTools(server: McpServer, opts: ServerOptions): void {
  server.registerTool(
    "pr_check_packet",
    {
      title: "PR check packet",
      description:
        "Everything needed to check codeloom's draft review of a pull request (merge-base(base, HEAD)..HEAD), in at " +
        "most 40,000 characters: the draft as data, the changed hunks of each changed function, the commit messages, " +
        "the journeys the PR touches with their numbered stop ids, " +
        "and `facts` (every name save_pr_review accepts); then `overview` for the story: the PR's own words as " +
        "`sources` (with ids), every new or changed API with its `id` (for pr_api), the tables (for pr_table) and the " +
        "deploy steps. `cut` lists what was left out to fit. Keeps the packet and the story facts in " +
        ".codeloom/reviews/ (local, never committed) so save_pr_review can check names against them.",
      inputSchema: {
        base: z.string().min(1).describe('The ref the pull request is compared against, e.g. "origin/main".'),
        repo: z.string().optional().describe("In a folder of separate repos: the repo id the pull request is in."),
      },
    },
    withErrors((args: { base: string; repo?: string }) => prCheckPacketTool(opts.start, args)),
  );

  server.registerTool(
    "pr_api",
    {
      title: "PR API",
      description:
        "One API (route, queue consumer or page) of the pull request whose check packet was built last (or of `head`): " +
        "its stops in call order with their ids (\"<api id>#<n>\"), the code at each stop (a function's body, at most " +
        "120 lines; a function already shown at an earlier stop says sameAs), the tables it reads or writes with the " +
        "columns it names and each table's columns, the request fields its code reads and the error codes it can send. " +
        "Read only.",
      inputSchema: {
        id: z.string().min(1).describe('An API id from the packet\'s overview.apis, e.g. "put-api-invoices-id".'),
        head: z.string().optional().describe("The packet's head; default: the packet built last."),
      },
    },
    withErrors((args: { id: string; head?: string }) => prApiTool(opts.start, args)),
  );

  server.registerTool(
    "pr_table",
    {
      title: "PR table",
      description:
        "One table of the pull request whose check packet was built last (or of `head`): whether the PR creates or " +
        "alters it, its columns (name, type, nullable, generated, default; null when unknown), the APIs that use it and " +
        "the migration text that defines it. Read only.",
      inputSchema: {
        name: z.string().min(1).describe("A table name from the packet's overview.tables."),
        head: z.string().optional().describe("The packet's head; default: the packet built last."),
      },
    },
    withErrors((args: { name: string; head?: string }) => prTableTool(opts.start, args)),
  );

  server.registerTool(
    "save_pr_review",
    {
      title: "Save PR review",
      description:
        "Save your checked review of a pull request to .codeloom/reviews/<head>.json (local, never committed); " +
        "`codeloom review` then shows it as \"Checked by Claude\". `head` must be the packet's head and still HEAD. " +
        "Every name in whereItMatters, writes, beforeDeploying and codeToCheck — and any Name.member or snake_case " +
        "name in free text — must be in the packet, else nothing is saved and the bad names are listed. Detected " +
        "writes, deploy risks and changed functions always stay: an entry for one adds your note beside it, any " +
        "other entry is added. whereItMatters replaces the draft's list. Leave a section out to keep the draft's lines. " +
        "journeyNames gives a journey (by its packet id) a plain user-action name; stopNotes puts at most 12 plain words " +
        "beside a stop (\"<journey id>#<n>\"); unknown ids are refused and listed. " +
        "`story` (0.7) is the PR's story — problem (quoted from the packet's sources), does, journey, groups, notInJourney, " +
        "one page per API and the tables — and is checked before anything is saved: ids exist, every new API is covered, " +
        "steps follow call order, table fields are real columns, error codes are in the code, the overview has no code " +
        "words, lengths and counts hold; every problem is listed, numbered, and nothing is saved until all are fixed. A " +
        "request example with keys the code does not read is saved with `warnings`.",
      inputSchema: PrReviewInputShape,
    },
    withErrors((args: unknown) => savePrReviewTool(opts.start, args)),
  );
}
