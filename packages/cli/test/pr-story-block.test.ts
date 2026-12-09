import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { runIndex } from "../src/commands/index-cmd.js";
import { type PrDeps, type PrResult, runPrCommand } from "../src/commands/pr.js";
import { runReview } from "../src/commands/review.js";
import { prCheckPacketTool } from "../src/mcp/tools/pr-review.js";
import { buildReview } from "../src/review/build.js";
import { codeSpan, deployNotes, NO_PROBLEM_LINE, NOT_CHECKED_LINE, renderReviewDraft } from "../src/review/markdown.js";
import { END, START } from "../src/review/pr-body.js";
import { stripCodeloomBlock } from "../src/review/pr-info.js";
import type { CheckPacket } from "../src/review/packet.js";
import { loadPrReview, savePrReview } from "../src/review/saved.js";
import type { Review } from "../src/review/types.js";
import { serveStaticSite } from "../src/web/static-site.js";
import { invoicesStory, makeInvoicesPr, setUpFolder, setUpInvoicesPr } from "./review-pr-fixture.js";

// 0.7 §1 "The PR block" and "Without Claude": Problem → What this PR does → The journey → APIs → Tables → Before
// deploying, the 0.5 sections folded under "For reviewers"; and the PR description as a source (--body-file, gh).

describe("the story PR block", () => {
  let root: string;
  let review: Review;
  let packet: CheckPacket;

  beforeAll(async () => {
    root = await setUpInvoicesPr();
    review = buildReview(join(root, "api"), "main", { repoId: "api" });
    packet = prCheckPacketTool(join(root, "api"), { base: "main", repo: "api" }) as unknown as CheckPacket;
  }, 120_000);

  it("without Claude: says so, lists the new APIs and tables, the deploy steps, and folds the old sections", () => {
    const md = renderReviewDraft(review);
    const at = (s: string): number => {
      const i = md.indexOf(s);
      expect(i, s).toBeGreaterThan(-1);
      return i;
    };
    expect(md).toContain(`**The problem**\n\n${NOT_CHECKED_LINE}`);
    expect(md).toContain("**What this PR does**\n\n- Adds 2 APIs\n- Adds 1 table: ` invoices `");
    expect(md).not.toContain("**The journey**");
    expect(md).toContain("**APIs**\n\n- 🆕 ` POST /api/invoices `\n- 🆕 ` PUT /api/invoices/:id `");
    expect(md).toContain("**Tables:** ` invoices ` (new)");
    expect(md).toContain("- Run the new migrations, in this order:\n  1. ` api/database/migrations/1730000000003_create_invoices_table.ts `");
    expect(md).toContain("- Set ` INVOICE_PREFIX ` (default ` INV `) — read in ` api/app/services/invoice_service.ts:12 `");
    expect(at("**The problem**")).toBeLessThan(at("**What this PR does**"));
    expect(at("**What this PR does**")).toBeLessThan(at("**APIs**"));
    expect(at("**APIs**")).toBeLessThan(at("**Tables:**"));
    expect(at("**Tables:**")).toBeLessThan(at("**Before deploying**"));
    expect(at("**Before deploying**")).toBeLessThan(at("<details>\n<summary>For reviewers</summary>"));
    expect(at("<summary>For reviewers</summary>")).toBeLessThan(at("**Journeys:**"));
    expect(at("**Code to check:**")).toBeLessThan(at("</details>"));
  });

  it("with Claude's story: the problem and its source, the bullets, the numbered journey, the APIs by title", () => {
    const sources = packet.overview!.sources.filter((s) => s.id.startsWith("doc:")).map((s) => s.id);
    savePrReview(root, { head: packet.head, story: invoicesStory(sources) });
    const md = renderReviewDraft(review, { checked: loadPrReview(root, review.head) });
    expect(md).toMatch(/^### .*\n\n_Checked by Claude \d{4}-\d{2}-\d{2}\._/);
    expect(md).toContain("**The problem**\n\nCustomers asked for an invoice after every order, and the team typed each one by hand. Two changes to the same total at once lost the later one. _(from: docs/invoices.md — Problem)_");
    expect(md).toContain("**What this PR does**\n\n- Lets the shop create an invoice for a customer in one step\n");
    expect(md).toContain("**The journey**\n\n1. **Asha from Billing** creates an invoice for a customer — The shop saves");
    expect(md).toContain("_Before this PR: The later change silently replaced the earlier one._");
    expect(md).toContain("- 🆕 Change an invoice total — ` PUT /api/invoices/:id `");
    expect(md).toContain("**What it does:** Lets the shop create an invoice");
  });

  it("fix round: Before deploying lists each migration and env var once, Claude's note on its line; other risks stay", () => {
    const sources = packet.overview!.sources.filter((s) => s.id.startsWith("doc:")).map((s) => s.id);
    const mig = review.deploy!.migrations[0]!.file;
    const env = review.deploy!.env[0]!;
    savePrReview(root, {
      head: packet.head,
      story: invoicesStory(sources),
      beforeDeploying: [{ file: mig, note: "Run it before the API starts." }, { file: env.file, note: "Set the prefix per shop." }, { note: "Tell support about invoices." }],
    });
    const md = renderReviewDraft(review, { checked: loadPrReview(root, review.head) });
    const story = md.slice(md.indexOf("**Before deploying**"), md.indexOf("<details>"));
    expect(story).toBe(
      [
        "**Before deploying**",
        "",
        "- Run the new migrations, in this order:",
        `  1. ${codeSpan(mig)} — Claude: Run it before the API starts.`,
        `- Set ${codeSpan(env.name)} (default ${codeSpan(String(env.default))}) — read in ${codeSpan(`${env.file}:${env.line}`)} — Claude: Set the prefix per shop.`,
        "- Claude: Tell support about invoices.",
        "",
        "",
      ].join("\n"),
    );
  });

  it("fix round: deployNotes puts an env note on the vars it names; a risk with no fact keeps its line only with a note", () => {
    const st = { deploy: { migrations: ["demo-api/m1.ts"], env: [{ name: "INVOICE_A", file: "demo-api/env.ts", line: 1 }, { name: "INVOICE_B", file: "demo-api/env.ts", line: 2 }] } };
    const risk = (kind: "env" | "migration" | "docker", file: string, notes: string[], detail?: string) => ({ kind, file, detected: true, notes, ...(detail ? { detail } : {}) });
    const docker = risk("docker", "demo-api/Dockerfile", []);
    const kept = risk("env", "demo-api/start/env.ts", ["Validate it."]);
    const out = deployNotes(st, [risk("env", "demo-api/env.ts", ["B is new."], "new env read: INVOICE_B"), risk("env", "demo-api/start/env.ts", []), kept, risk("migration", "demo-api/m1.ts", ["First."]), docker]);
    expect(out.env).toEqual([[], ["B is new."]]);
    expect(out.migrations).toEqual([["First."]]);
    expect(out.others).toEqual([kept, docker]);
  });

  it("checked without a problem says to add one to the PR description", () => {
    savePrReview(root, { head: packet.head, story: { does: ["Adds invoices", "Guards totals"] } });
    expect(renderReviewDraft(review, { checked: loadPrReview(root, review.head) })).toContain(`**The problem**\n\n${NO_PROBLEM_LINE}`);
  });

  it("--body-file is a source (without codeloom's own block); --format full is unchanged", () => {
    const body = join(mkdtempSync(join(tmpdir(), "codeloom-body-")), "body.md");
    writeFileSync(body, `Invoices were typed by hand.\n\n${START}\n### codeloom\nold block\n${END}\n`);
    const { review: r } = runReview(join(root, "api"), { base: "main", repo: "api", bodyFile: body, format: "json" });
    expect(r.sources!.at(-1)).toEqual({ id: "pr:body", label: "PR description", text: "Invoices were typed by hand." });
    const full = runReview(join(root, "api"), { base: "main", repo: "api", format: "full" }).output;
    expect(full).not.toContain("**The problem**");
    expect(stripCodeloomBlock(`a\n${START}\nx\n${END}\nb`)).toBe("a\n\nb");
  });
});

describe("codeloom pr: the PR's title and description from deps.prInfo (gh on GitHub)", () => {
  const running: PrResult[] = [];
  afterEach(async () => {
    for (const r of running.splice(0)) await r.close();
  });

  it("uses the title and body it finds; the page's story carries the title", async () => {
    const root = await setUpFolder();
    makeInvoicesPr(root);
    const asked: string[] = [];
    const deps: PrDeps = {
      claude: null, interactive: false, confirm: async () => false, run: async () => ({ exitCode: 0, output: "" }),
      print: () => {}, warn: () => {}, index: async (s) => void (await runIndex(s)), open: () => {},
      serve: (dir, port) => serveStaticSite(dir, { port }),
      prInfo: (dir) => {
        asked.push(dir);
        return { title: "Invoices for every order", body: "Customers wanted invoices.", number: 42 };
      },
    };
    const result = await runPrCommand(join(root, "api"), { base: "main", repo: "api", open: false }, deps);
    running.push(result);
    expect(asked).toEqual([join(root, "api")]);
    expect(result.summary.story?.title).toBe("Invoices for every order");
    expect(result.summary.story?.number).toBe(42);
    expect(result.summary.more.apis).toBe(0);
  }, 120_000);
});
