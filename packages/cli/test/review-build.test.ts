import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runIndex } from "../src/commands/index-cmd.js";
import { CodeloomError } from "../src/errors.js";
import { chainId } from "../src/linker/chains.js";
import { saveJourneysTool } from "../src/mcp/tools/journeys.js";
import { renderReviewDraft } from "../src/review/markdown.js";
import { packetForReview } from "../src/review/packet.js";
import { buildReview } from "../src/review/build.js";
import type { Review } from "../src/review/types.js";
import { git } from "../src/workspace/git.js";
import { commitChange, materializeSingleRepo } from "./helpers.js";

const CREATE_CUSTOMER_CHAIN = chainId("page:web:/customers/new", "api:POST /api/customers");
const AUDIT_LOG_LINE = '    await db.table("audit_logs").insert({ action: "customer.created", customer_id: customer.id });\n';
const VALIDATE_LINES = '    if (!payload.email) {\n      throw new Error("email required");\n    }\n';

/** demo-shop as one git repo (web/ and api/ as subfolders), indexed, with the create-customer journey
 * named. Returns the repo root, ready for the caller to branch and edit. */
async function setUp(): Promise<string> {
  const root = materializeSingleRepo("demo-shop");
  writeFileSync(
    join(root, "codeloom.workspace.json"),
    JSON.stringify({ version: 1, name: "demo-shop", repos: [{ id: "api", path: "api" }, { id: "web", path: "web" }], links: [] }),
  );
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "add workspace"]);
  await runIndex(root);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "index"]);
  saveJourneysTool(root, [{ op: "create", name: "Create a customer", chainIds: [CREATE_CUSTOMER_CHAIN] }]);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "name the create-customer journey"]);
  return root;
}

describe("buildReview", () => {
  it("reports the edited function, the journey it is on, and the new unrelated file", async () => {
    const root = await setUp();

    git(root, ["checkout", "-q", "-b", "feature"]);
    commitChange(
      root,
      "api/app/services/customer_service.ts",
      (text) => text.replace(AUDIT_LOG_LINE, VALIDATE_LINES),
      "edit CustomerService.create",
    );
    mkdirSync(join(root, "api/lib"), { recursive: true });
    writeFileSync(join(root, "api/lib/gst.ts"), "export const GST_RATE = 0.18;\n");
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "add gst helper"]);

    const review: Review = buildReview(root, "main");

    expect(review.version).toBe(1);
    expect(review.baseRef).toBe("main");
    expect(review.base).toMatch(/^[0-9a-f]{40}$/);
    expect(review.head).toMatch(/^[0-9a-f]{40}$/);
    expect(review.base).not.toBe(review.head);

    const svc = review.files.find((f) => f.file === "app/services/customer_service.ts" && f.repo === "api");
    expect(svc).toMatchObject({ added: 3, removed: 1, onChain: true });
    const gst = review.files.find((f) => f.file === "lib/gst.ts" && f.repo === "api");
    expect(gst).toMatchObject({ onChain: false });

    expect(review.nodes).toHaveLength(1);
    const node = review.nodes[0]!;
    expect(node.ref).toBe("api::function:app/services/customer_service.ts:CustomerService.create");
    expect(node.repo).toBe("api");
    expect(node.file).toBe("app/services/customer_service.ts");
    expect(node.symbol).toBe("CustomerService.create");
    expect(node.before).not.toBeNull();
    expect(node.after).not.toBeNull();
    // before/after differ EXACTLY by the edit: the full original and edited method bodies, verbatim.
    expect(node.before).toEqual({
      start: 5,
      end: 9,
      text:
        '  async create(payload: { name: string; email: string; city: string }) {\n' +
        '    const customer = await Customer.create(payload);\n' +
        AUDIT_LOG_LINE.trimEnd() +
        '\n    return customer;\n  }',
    });
    expect(node.after).toEqual({
      start: 5,
      end: 11,
      text:
        '  async create(payload: { name: string; email: string; city: string }) {\n' +
        '    const customer = await Customer.create(payload);\n' +
        VALIDATE_LINES.trimEnd() +
        '\n    return customer;\n  }',
    });
    // One hunk: the audit-log line (-1) replaced by the three validation lines (+3), with its surrounding
    // context (±3 lines, clamped to the function's own extent — 2 lines are available on each side here).
    expect(node.hunks).toEqual([
      {
        oldStart: 5,
        oldLines: 5,
        newStart: 5,
        newLines: 7,
        lines: [
          '  async create(payload: { name: string; email: string; city: string }) {',
          '    const customer = await Customer.create(payload);',
          `-${AUDIT_LOG_LINE.trimEnd()}`,
          '+    if (!payload.email) {',
          '+      throw new Error("email required");',
          '+    }',
          '    return customer;',
          '  }',
        ].map((l) => (l.startsWith("-") || l.startsWith("+") ? l : ` ${l}`)),
      },
    ]);
    expect(node.added).toBe(3);
    expect(node.removed).toBe(1);

    expect(review.journeys).toHaveLength(1);
    const journey = review.journeys[0]!;
    expect(journey.name).toBe("Create a customer");
    expect(journey.changedStops).toEqual([node.ref]);
    expect(journey.spec).toBe("unchecked");
    expect(node.journeys).toEqual([journey.id]);

    expect(review.tables).toContain("customers");
  });

  it("resolves base through merge-base when HEAD is two commits ahead of it", async () => {
    const root = await setUp();
    const mainHead = git(root, ["rev-parse", "HEAD"]).trim();

    git(root, ["checkout", "-q", "-b", "feature"]);
    commitChange(root, "api/app/services/customer_service.ts", (t) => `${t}// one\n`, "first");
    commitChange(root, "api/app/services/customer_service.ts", (t) => `${t}// two\n`, "second");

    const review = buildReview(root, "main");
    expect(review.base).toBe(mainHead);
    expect(review.head).toBe(git(root, ["rev-parse", "HEAD"]).trim());
  });

  it("throws a CodeloomError (exit 2) outside a git repository", async () => {
    // Indexed first, so this genuinely reaches the "not a git repository" check (loadMapState itself
    // needs the repo indexed) rather than failing earlier for an unrelated reason.
    const root = await setUp();
    rmSync(join(root, ".git"), { recursive: true, force: true });
    let threw: unknown;
    try {
      buildReview(root, "main");
    } catch (err) {
      threw = err;
    }
    expect(threw).toBeInstanceOf(CodeloomError);
    expect((threw as CodeloomError).exitCode).toBe(2);
    // 0.5 (spec §2): the 0.4 "root must be a git repo" error is replaced — a folder of repos works with
    // --repo; with no git history anywhere, it says so.
    expect((threw as CodeloomError).message).toBe(`${root} is not a git repository, and neither is any repo in it. "codeloom review" needs git history.`);
  });
});

// ---- Fix round 1 (reviewer findings) ------------------------------------------------------------------

describe("buildReview — indexed at HEAD (the real CI flow: checkout PR head, index, then review)", () => {
  it("attributes the edit to create(), not to the new sibling method inserted above it", async () => {
    const root = await setUp();
    git(root, ["checkout", "-q", "-b", "feature"]);
    commitChange(
      root,
      "api/app/services/customer_service.ts",
      (text) =>
        text
          .replace(
            "export default class CustomerService {\n",
            'export default class CustomerService {\n  async validate(payload: { email: string }) {\n    if (!payload.email) {\n      throw new Error("email required");\n    }\n  }\n\n',
          )
          .replace(AUDIT_LOG_LINE, VALIDATE_LINES),
      "add validate() above create(), edit create()",
    );
    // The real flow: checkout the PR head, then `codeloom index` runs there — not at the merge-base.
    // index writes only git-ignored/local files, so HEAD stays this same commit (no extra commit here).
    await runIndex(root);

    const review = buildReview(root, "main");

    const create = review.nodes.find((n) => n.symbol === "CustomerService.create");
    expect(create).toBeDefined();
    expect(create!.before).not.toBeNull();
    expect(create!.before!.text).toContain('await db.table("audit_logs")');
    expect(create!.before!.text).not.toContain("email required");
    expect(create!.after).not.toBeNull();
    expect(create!.after!.text).toContain("email required");
    expect(create!.after!.text).not.toContain('await db.table("audit_logs")');

    const validate = review.nodes.find((n) => n.symbol === "CustomerService.validate");
    expect(validate).toBeDefined();
    expect(validate!.before).toBeNull(); // brand new: did not exist at base

    expect(review.chains.length).toBeGreaterThan(0);
    expect(review.journeys).toHaveLength(1);
    const svc = review.files.find((f) => f.file === "app/services/customer_service.ts");
    expect(svc?.onChain).toBe(true);
  });

  it("does not mark a function touched just because a new sibling was inserted right after its closing brace", async () => {
    const root = await setUp();
    git(root, ["checkout", "-q", "-b", "feature"]);
    commitChange(
      root,
      "api/app/services/customer_service.ts",
      (text) =>
        text.replace(
          "\n  async find(id: number) {",
          '\n  async validate(payload: { email: string }) {\n    if (!payload.email) throw new Error("email required");\n  }\n\n  async find(id: number) {',
        ),
      "add validate() right after create()'s closing brace",
    );
    await runIndex(root);

    const review = buildReview(root, "main");
    expect(review.nodes.find((n) => n.symbol === "CustomerService.create")).toBeUndefined();
    const validate = review.nodes.find((n) => n.symbol === "CustomerService.validate");
    expect(validate).toBeDefined();
    expect(validate!.before).toBeNull();
  });
});

describe("buildReview — hunk content (-U0 parsing must not mistake content for a file header)", () => {
  it("keeps a removed line starting with -- and an added line starting with ++ (no leading indent, so it really does read as ---/+++ in the raw diff)", async () => {
    const root = await setUp();
    // A top-level (column 0, no indentation) line: "-count;"/"+i;" prefixed by the diff's own "-"/"+"
    // produces the literal raw lines "---count;" and "+++i;" — exactly what the file-header guard must
    // not swallow. Establish it as part of base, reindexed so base stays accurate (isolated from the
    // indexed-at-head scenario above).
    commitChange(root, "api/app/services/customer_service.ts", (t) => t.replace("export default class", "--count;\n\nexport default class"), "add --count;");
    await runIndex(root);
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "reindex"]);

    git(root, ["checkout", "-q", "-b", "feature"]);
    commitChange(root, "api/app/services/customer_service.ts", (t) => t.replace("--count;\n", "++i;\n"), "decrement -> increment");

    const review = buildReview(root, "main");
    const svc = review.files.find((f) => f.file === "app/services/customer_service.ts")!;
    expect(svc).toBeDefined();
    expect(svc.removed).toBe(1);
    expect(svc.added).toBe(1);
  });
});

// ---- Fix round 2 (re-review findings) -----------------------------------------------------------------

const SIGNATURE_LINE = "  async create(payload: { name: string; email: string; city: string }) {\n";
const SIGNATURE_LINE_EDITED = "  async create(payload: { name: string; email: string; city: string }, strict = false) {\n";

describe("buildReview — a signature edit (the function's own first line changes)", () => {
  it("is not mistaken for brand-new/deleted when indexed at base (the default)", async () => {
    const root = await setUp();
    git(root, ["checkout", "-q", "-b", "feature"]);
    commitChange(root, "api/app/services/customer_service.ts", (t) => t.replace(SIGNATURE_LINE, SIGNATURE_LINE_EDITED), "add a strict param");

    const review = buildReview(root, "main");
    const create = review.nodes.find((n) => n.symbol === "CustomerService.create");
    expect(create).toBeDefined();
    expect(create!.before).not.toBeNull();
    expect(create!.after).not.toBeNull();
    expect(create!.before!.text).not.toContain("strict = false");
    expect(create!.after!.text).toContain("strict = false");
  });

  it("is not mistaken for brand-new/deleted when indexed at head", async () => {
    const root = await setUp();
    git(root, ["checkout", "-q", "-b", "feature"]);
    commitChange(root, "api/app/services/customer_service.ts", (t) => t.replace(SIGNATURE_LINE, SIGNATURE_LINE_EDITED), "add a strict param");
    await runIndex(root); // reindex at head: the real CI flow

    const review = buildReview(root, "main");
    const create = review.nodes.find((n) => n.symbol === "CustomerService.create");
    expect(create).toBeDefined();
    expect(create!.before).not.toBeNull();
    expect(create!.after).not.toBeNull();
    expect(create!.before!.text).not.toContain("strict = false");
    expect(create!.after!.text).toContain("strict = false");
  });

  it("falls back to finding the same symbol by name when the signature's own hunk is merged with an unrelated shift", async () => {
    const root = await setUp();
    git(root, ["checkout", "-q", "-b", "feature"]);
    // One hunk replaces old line 5 (just the signature) with two new lines (a comment, then the edited
    // signature) — a comment inserted right above create(), merged into the SAME hunk as the signature
    // edit, so simple same-offset mapping lands on the comment line, not on any function's start.
    commitChange(
      root,
      "api/app/services/customer_service.ts",
      (t) => t.replace(SIGNATURE_LINE, `  // validates and creates a customer\n${SIGNATURE_LINE_EDITED}`),
      "comment + strict param, merged into one hunk",
    );

    const review = buildReview(root, "main");
    const create = review.nodes.find((n) => n.symbol === "CustomerService.create");
    expect(create).toBeDefined();
    expect(create!.before).not.toBeNull();
    expect(create!.after).not.toBeNull();
    expect(create!.before!.text).not.toContain("strict = false");
    expect(create!.after!.text).toContain("strict = false");
    // The comment pushed create() down by one line (to 6, not 5 — a same-offset guess would have landed
    // on the comment itself, which is not a function and so would have failed the "starts there" check,
    // forcing the by-name fallback to the real new location).
    expect(create!.after!.start).toBe(6);
  });
});

describe("buildReview — hunk header counts (must equal the emitted lines)", () => {
  it("counts the new side correctly when a trailing line (the function's own closing brace) is replaced by more lines than it had", async () => {
    const root = await setUp();
    git(root, ["checkout", "-q", "-b", "feature"]);
    // create()'s own closing "  }" (its last line, base[1] — no trailing context available beyond it)
    // replaced by two lines: this is exactly the boundary case where naively mapping the window's end
    // through the diff (rather than counting what was actually emitted) undercounts newLines.
    commitChange(
      root,
      "api/app/services/customer_service.ts",
      (t) => t.replace("    return customer;\n  }\n", "    return customer;\n  } // x\n  // y\n"),
      "replace the closing brace with two lines",
    );

    const review = buildReview(root, "main");
    const create = review.nodes.find((n) => n.symbol === "CustomerService.create")!;
    expect(create).toBeDefined();
    expect(create.hunks).toHaveLength(1);
    const h = create.hunks[0]!;
    const oldCount = h.lines.filter((l) => l.startsWith(" ") || l.startsWith("-")).length;
    const newCount = h.lines.filter((l) => l.startsWith(" ") || l.startsWith("+")).length;
    expect(h.oldLines).toBe(oldCount);
    expect(h.newLines).toBe(newCount);
  });
});

describe("buildReview — a brand-new function (M1: added > 0 but hunks was empty)", () => {
  it("emits one all-+ hunk for a brand-new function", async () => {
    const root = await setUp();
    git(root, ["checkout", "-q", "-b", "feature"]);
    commitChange(
      root,
      "api/app/services/customer_service.ts",
      (t) =>
        t.replace(
          "export default class CustomerService {\n",
          'export default class CustomerService {\n  async validate(payload: { email: string }) {\n    if (!payload.email) {\n      throw new Error("email required");\n    }\n  }\n\n',
        ),
      "add validate() above create()",
    );
    await runIndex(root); // indexed at head, so validate() has a real lineRange

    const review = buildReview(root, "main");
    const validate = review.nodes.find((n) => n.symbol === "CustomerService.validate");
    expect(validate).toBeDefined();
    expect(validate!.before).toBeNull();
    expect(validate!.added).toBeGreaterThan(0);
    expect(validate!.hunks.length).toBeGreaterThan(0);
    expect(validate!.hunks.every((h) => h.lines.every((l) => l.startsWith("+")))).toBe(true);
    const totalAdded = validate!.hunks.reduce((n, h) => n + h.lines.filter((l) => l.startsWith("+")).length, 0);
    expect(totalAdded).toBe(validate!.added);
  });
});

describe("buildReview — real two-chain review (I1: distinct stop refs, real branch edges)", () => {
  it("gives a route its own ref, a call stop its own ref (not its enclosing function's), and branches from the real predecessor", async () => {
    const GET_CUSTOMER_CHAIN = chainId("page:web:/customers/:id", "api:GET /api/customers/:id");
    const root = await setUp();
    saveJourneysTool(root, [{ op: "create", name: "Show a customer", chainIds: [GET_CUSTOMER_CHAIN] }]);
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "name the show-customer journey"]);

    git(root, ["checkout", "-q", "-b", "feature"]);
    commitChange(root, "api/app/services/customer_service.ts", (t) => t.replace(AUDIT_LOG_LINE, VALIDATE_LINES), "edit create()");
    commitChange(
      root,
      "api/app/services/customer_service.ts",
      (t) => t.replace("  async find(id: number) {\n    return Customer.findOrFail(id);\n  }", "  async find(id: number) {\n    return Customer.findOrFail(Number(id));\n  }"),
      "edit find()",
    );

    const review = buildReview(root, "main");
    expect(review.chains.length).toBe(2);

    const allStops = review.chains.flatMap((id) => review.chainStops[id] ?? []);
    // No self-loop: no stop is its own predecessor's same ref (a "call" stop must not collapse onto its
    // enclosing function's node ref).
    for (const stops of review.chains.map((id) => review.chainStops[id]!)) {
      stops.forEach((s, i) => {
        if (s.from !== undefined) expect(stops[s.from]!.ref).not.toBe(s.ref);
      });
    }

    // The two routes are distinct nodes, not both collapsed to the routes file's own node.
    const routeRefs = new Set(allStops.filter((s) => s.lane === "api").map((s) => s.ref));
    expect(routeRefs.size).toBe(2);
    for (const ref of routeRefs) expect(ref).not.toBe("api::file:start/routes.ts");

    // The create-customer chain's two db stops (customers insert, audit_logs insert) both branch from the
    // SAME function stop (the real predecessor), not from each other.
    const createChainStops = review.chainStops[CREATE_CUSTOMER_CHAIN]!;
    const dbStops = createChainStops.filter((s) => s.lane === "db");
    expect(dbStops.length).toBeGreaterThanOrEqual(2);
    const fromRefs = new Set(dbStops.map((s) => createChainStops[s.from!]!.ref));
    expect(fromRefs.size).toBe(1);
    expect([...fromRefs][0]).toContain("CustomerService.create");
  });
});

describe("buildReview — v0.5 acceptance: a new upsert service on a changed chain", () => {
  const UPSERT_SERVICE = [
    'import db from "@adonisjs/lucid/services/db";',
    'import Customer from "#models/customer";',
    "",
    "export class CustomerUpsertService {",
    "  public static buildUpsert(client: any, values: { email: string }) {",
    "    const row = { ...values };",
    '    return client.knexQuery().table(Customer.table).insert({ ...row }).onConflict(["email"]).merge({ ...row }).returning("*");',
    "  }",
    "",
    "  public static async upsert(values: { email: string }, trx?: any) {",
    "    const client = trx ?? db.connection();",
    "    const [row] = await this.buildUpsert(client, values);",
    "    return Customer.$createFromAdapterResult(row);",
    "  }",
    "}",
    "",
  ].join("\n");

  it("lists the new file's functions in Code to check and follows the changed method into the upsert's write", async () => {
    const root = await setUp();
    git(root, ["checkout", "-q", "-b", "feature"]);
    writeFileSync(join(root, "api/app/services/CustomerUpsertService.ts"), UPSERT_SERVICE);
    commitChange(
      root,
      "api/app/services/customer_service.ts",
      (t) =>
        t
          .replace('import Customer from "#models/customer";\n', 'import Customer from "#models/customer";\nimport { CustomerUpsertService } from "#services/CustomerUpsertService";\n')
          .replace("await Customer.create(payload)", "await CustomerUpsertService.upsert(payload)"),
      "save customers with an upsert",
    );
    await runIndex(root); // the real CI flow: indexed at the PR head

    const review = buildReview(root, "main");
    const symbols = review.nodes.map((n) => n.symbol);
    expect(symbols).toEqual(expect.arrayContaining([
      "CustomerService.create",
      "CustomerUpsertService.upsert",
      "CustomerUpsertService.buildUpsert",
    ]));
    for (const s of ["CustomerUpsertService.upsert", "CustomerUpsertService.buildUpsert"]) {
      const n = review.nodes.find((x) => x.symbol === s)!;
      expect(n.before).toBeNull();
      expect(n.after).not.toBeNull();
      expect(n.added).toBeGreaterThan(0);
    }
    expect(review.nodes.find((n) => n.symbol === "CustomerService.create")!.before).not.toBeNull();

    expect(review.writes).toContain("customers");
    expect(review.readsOnly).not.toContain("customers");

    const chain = review.chainStops[CREATE_CUSTOMER_CHAIN]!;
    expect(chain).toBeDefined();
    const at = (pred: (s: (typeof chain)[number]) => boolean) => chain.findIndex(pred);
    const route = at((s) => s.lane === "api" && s.label.includes("POST /api/customers"));
    const controller = at((s) => s.label.includes("CustomersController.store"));
    const service = at((s) => s.label.includes("CustomerService.create"));
    const upsert = at((s) => s.label.includes("CustomerUpsertService.upsert"));
    const write = at((s) => s.lane === "db" && /^customers \((insert|update)\)$/.test(s.label));
    for (const i of [route, controller, service, upsert, write]) expect(i).toBeGreaterThanOrEqual(0);
    expect(route).toBeLessThan(controller);
    expect(controller).toBeLessThan(service);
    expect(service).toBeLessThan(upsert);
    expect(upsert).toBeLessThan(write);
  });
});

describe("buildReview — v0.5 acceptance fix: test files are not Code to check", () => {
  const TEST_HELPER = [
    'import { describe, it, expect } from "vitest";',
    "",
    "export function rowsOf(result: { rows: unknown[] }) {",
    "  return result.rows;",
    "}",
    "",
    'describe("CustomerService", () => {',
    '  it("works", () => {',
    "    expect(rowsOf({ rows: [] })).toEqual([]);",
    "  });",
    "});",
    "",
  ].join("\n");

  it("keeps a new test file's functions out of Code to check, the diagram and uncited facts, but counts the file in Also changed", async () => {
    const root = await setUp();
    git(root, ["checkout", "-q", "-b", "feature"]);
    mkdirSync(join(root, "api/tests/unit"), { recursive: true });
    writeFileSync(join(root, "api/tests/unit/customer_service.spec.ts"), TEST_HELPER);
    commitChange(
      root,
      "api/app/services/customer_service.ts",
      (t) => t.replace(AUDIT_LOG_LINE, VALIDATE_LINES),
      "add a test helper alongside a real change",
    );
    await runIndex(root);

    const review = buildReview(root, "main");
    const symbols = review.nodes.map((n) => n.symbol);
    expect(symbols).toContain("CustomerService.create");
    expect(symbols).not.toContain("rowsOf");

    const draft = renderReviewDraft(review);
    expect(draft).not.toMatch(/rowsOf/);
    expect(draft).toMatch(/Also changed: 1 file — tests/);

    const packet = packetForReview(root, review);
    expect(packet.facts.functions).not.toContain("rowsOf");
  });
});

describe("buildReview — 0.7 §4: a guessed hop never makes an entry point a changed one", () => {
  // On main, CustomerService.find calls a method on an untyped receiver that matches nothing yet. The PR adds a
  // new class with a method of that name: the linker may guess the hop (the receiver is named like the class),
  // but GET /api/customers/:id must not count as reaching the new code through that guess.
  const FIND_OLD = "  async find(id: number) {\n    return Customer.findOrFail(id);\n  }";
  const FIND_WITH_CALL = "  async find(id: number, invoiceSchedule: any = null) {\n    if (invoiceSchedule) await invoiceSchedule.reminderSettings();\n    return Customer.findOrFail(id);\n  }";
  const SCHEDULE = [
    'import db from "@adonisjs/lucid/services/db";',
    "",
    "export class InvoiceSchedule {",
    "  static async reminderSettings() {",
    '    return db.from("invoice_settings").first();',
    "  }",
    "}",
    "",
  ].join("\n");

  it("keeps the route out of Where it matters, the diagram and the journeys, and marks no stop changed through the guess", async () => {
    const root = await setUp();
    commitChange(root, "api/app/services/customer_service.ts", (t) => t.replace(FIND_OLD, FIND_WITH_CALL), "find takes a schedule");
    git(root, ["checkout", "-q", "-b", "feature"]);
    writeFileSync(join(root, "api/app/services/invoice_schedule.ts"), SCHEDULE);
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "invoice reminder settings"]);
    await runIndex(root);

    // The guess is in the map (the hop is real data, just not trusted)…
    const chains = JSON.parse(readFileSync(join(root, ".codeloom/chains.json"), "utf8")) as { chains: Array<{ name: string; stops: Array<{ symbol: string; hop: { confidence: string } }> }> };
    const show = chains.chains.find((c) => c.name.includes("GET /api/customers/:id"))!;
    expect(show.stops.find((s) => s.symbol === "InvoiceSchedule.reminderSettings")?.hop.confidence).toBe("guess");

    // …but the review does not let it make the route a changed entry point.
    const review = buildReview(root, "main");
    expect(review.nodes.map((n) => n.symbol)).toContain("InvoiceSchedule.reminderSettings");
    expect(review.entries.map((e) => e.label).join("\n")).not.toContain("/customers/:id");
    expect(review.chains).toEqual([]);
    expect(Object.values(review.chainNames).join("\n")).not.toContain("GET /api/customers/:id");
    for (const stops of Object.values(review.chainStops)) expect(stops.filter((s) => s.changed && s.label.includes("InvoiceSchedule"))).toEqual([]);
    expect(review.writes).not.toContain("invoice_settings");
  });
});
