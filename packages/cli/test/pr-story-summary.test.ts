import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { prCheckPacketTool } from "../src/mcp/tools/pr-review.js";
import { buildReview } from "../src/review/build.js";
import type { CheckPacket } from "../src/review/packet.js";
import { loadPrReview, savePrReview } from "../src/review/saved.js";
import { buildPrSummary, buildStory, checkPrSummary, prSummarySchema, stripBeforeLabel } from "../src/review/summary.js";
import type { PrApi, Review } from "../src/review/types.js";
import { invoicesStory, setUpInvoicesPr } from "./review-pr-fixture.js";

// 0.7 story §4: `story` in data/pr-summary.json — the facts merged with Claude's words (checked) or alone (draft).

describe("the story in the PR summary", () => {
  let root: string;
  let review: Review;
  let packet: CheckPacket;

  beforeAll(async () => {
    root = await setUpInvoicesPr();
    review = buildReview(join(root, "api"), "main", { repoId: "api" });
    packet = prCheckPacketTool(join(root, "api"), { base: "main", repo: "api" }) as unknown as CheckPacket;
  }, 120_000);

  it("without Claude: every fact — API titles from method and path, steps from the stops, columns, codes, deploy", () => {
    const s = buildPrSummary(review, null);
    expect(s.more.apis).toBe(0);
    const story = s.story!;
    expect(story).toMatchObject({ checked: false, title: "invoices table" });
    expect(story.problem).toBeUndefined();
    expect(story.groups).toEqual([{ name: "app/controllers/invoices_controller.ts", apis: ["post-api-invoices", "put-api-invoices-id"] }]);
    const post = story.apis[0]!;
    expect(post).toMatchObject({ id: "post-api-invoices", method: "POST", path: "/api/invoices", isNew: true, title: "POST /api/invoices", errors: [] });
    expect(post.steps.map((st) => [st.n, st.text])).toEqual([
      [1, "POST /api/invoices goes to InvoicesController.store"],
      [2, "calls InvoiceService.create"],
      [3, "writes invoices (insert)"],
      [4, "writes invoices (insert)"],
      [5, "sends the response back"],
    ]);
    expect(post.steps[2]!.refs).toEqual([{ repo: "api", file: "app/services/invoice_service.ts", line: 11, fn: "InvoiceService.create", ref: expect.stringContaining("InvoiceService.create") }]);
    expect(post.db).toEqual([
      {
        table: "invoices", op: "insert",
        fields: [{ name: "customer_id", type: "integer", checked: true }, { name: "number", type: "string(20)", checked: true }, { name: "total_c", type: "bigInteger", checked: true }],
      },
    ]);
    expect(story.apis[1]!.errors).toEqual([{ code: "INVOICE_STALE", meaning: "" }, { code: "409", meaning: "" }]);
    expect(story.tables[0]).toMatchObject({ name: "invoices", isNew: true, usedBy: ["post-api-invoices", "put-api-invoices-id"] });
    expect(story.tables[0]!.columns!.map((c) => c.name)).toEqual(["id", "customer_id", "total_c", "number", "version"]);
    expect(story.deploy).toEqual({ migrations: ["api/database/migrations/1730000000003_create_invoices_table.ts"], env: [{ name: "INVOICE_PREFIX", default: "INV", file: "api/app/services/invoice_service.ts", line: 12 }] });
    expect(story.unitTip).toContain("_c");
    expect(prSummarySchema.safeParse(JSON.parse(JSON.stringify(s))).success).toBe(true);
    expect(checkPrSummary(JSON.parse(JSON.stringify(s)), review).ok).toBe(true);
  });

  it("with Claude's saved story: its words beside the facts, checked, every field marked checked or not", () => {
    const sources = packet.overview!.sources.filter((x) => x.id.startsWith("doc:")).map((x) => x.id);
    savePrReview(root, { head: packet.head, story: invoicesStory(sources) }, { now: () => new Date("2026-12-09T10:00:00Z") });
    const s = buildPrSummary(review, loadPrReview(root, review.head));
    expect(s.status).toBe("checked");
    expect(s.whatItDoes).toContain("Lets the shop create an invoice");
    const story = s.story!;
    expect(story.checked).toBe(true);
    expect(story.problem!.from).toEqual([{ id: "doc:docs/invoices.md#Problem", label: "docs/invoices.md — Problem" }]);
    expect(story.journey).toHaveLength(3);
    expect(story.journey![2]).not.toHaveProperty("beforeFrom");
    expect(story.groups).toEqual([{ name: "Working with invoices", note: "The invoices screen calls these two.", apis: ["post-api-invoices", "put-api-invoices-id"] }]);
    const put = story.apis[1]!;
    expect(put.title).toBe("Change an invoice total");
    expect(put.steps.map((st) => [st.n, st.refs.map((r) => r.fn)])).toEqual([
      [1, ["InvoicesController.update"]],
      [2, ["InvoiceService.changeTotal", "invoices"]],
      [3, ["invoices"]],
    ]);
    expect(put.steps[2]!.data).toBe("total 99999 → 80000");
    expect(put.db[0]!.fields).toEqual([
      { name: "total_c", type: "bigInteger", example: "80000", meaning: "The total, in cents.", checked: true },
      { name: "version", type: "integer", example: "2", meaning: "How many times it changed.", checked: true },
    ]);
    expect(put.errors[0]).toEqual({ code: "INVOICE_STALE", meaning: "Someone else changed it first: reload." });
    expect(story.tables[0]!.about).toBe("One row per invoice.");
    expect(story.tables[0]!.columns!.find((c) => c.name === "total_c")!.meaning).toBe("The total, in cents.");
    const json = JSON.parse(JSON.stringify(s));
    expect(checkPrSummary(json, review).ok).toBe(true);
    // For the page: a sample story from the demo fixture.
    const out = process.env.CODELOOM_STORY_SAMPLE;
    if (out) writeFileSync(out, JSON.stringify({ story: s.story, more: s.more }, null, 2));
    // A story whose API or step link is not the review's own is refused.
    const bad = structuredClone(json);
    bad.story.apis[0].steps[0].refs[0].line = 999;
    expect(checkPrSummary(bad, review)).toEqual({ ok: false, why: "names" });
    const bad2 = structuredClone(json);
    bad2.story.apis[0].id = "get-something-else";
    expect(checkPrSummary(bad2, review).ok).toBe(false);
  });

  it("fields of a table whose columns are unknown are marked not checked; shared middleware stops fold into a step with n = null", () => {
    const stop = (n: number, kind: string, fn: string) => ({ id: `get-api-x#${n}`, repo: "api", file: kind === "middleware" ? "app/middleware/auth_middleware.ts" : "app/x.ts", line: n, fn, kind, note: `note ${n}`, mark: null, guess: false, ref: `api::${fn}` });
    const api: PrApi = {
      id: "get-api-x", kind: "route", method: "GET", path: "/api/x", repo: "api", file: "app/x.ts", line: 2, handler: "X.show", isNew: true,
      stops: [stop(1, "route", "GET /api/x"), stop(2, "middleware", "AuthMiddleware.handle"), stop(3, "handler", "X.show"), stop(4, "db", "orders")],
      tables: [{ table: "orders", ops: ["read"], columns: ["status"], stop: "get-api-x#4" }], requestFields: [], errorCodes: [],
    };
    const r = { apis: [api], apisMore: 3, prTables: [{ name: "orders", isNew: false, altered: false, columns: null, usedBy: ["get-api-x"] }], deploy: { migrations: [], env: [] }, sources: [] } as unknown as Review;
    const draft = buildStory(r, undefined)!;
    expect(draft.apis[0]!.steps.map((st) => [st.n, st.text])).toEqual([[null, "Shared checks: AuthMiddleware.handle"], [1, "note 1"], [2, "note 3"], [3, "note 4"]]);
    expect(draft.apis[0]!.db[0]!.fields).toEqual([{ name: "status", checked: false }]);
    expect(draft.tables[0]!.columns).toBeNull();
    const checked = buildStory(r, {
      version: 1, repoId: "api", base: "a".repeat(40), head: "b".repeat(40), savedAt: "2026-12-09T10:00:00.000Z",
      story: { apis: { "get-api-x": { title: "Show x", who: "The x screen.", steps: [{ stops: ["get-api-x#3"], text: "Shows it." }, { stops: ["get-api-x#4"], text: "Reads it." }], db: [{ table: "orders", op: "read", fields: [{ name: "status", example: "Open", meaning: "Where it is." }] }] } } },
    })!;
    expect(checked.apis[0]!.steps.map((st) => st.n)).toEqual([null, 1, 2]);
    expect(checked.apis[0]!.db[0]!.fields[0]).toMatchObject({ name: "status", checked: false, meaning: "Where it is." });
  });
  it("fix round: Claude's tables for an API are marked described; the other tables it touches stay facts", () => {
    const stop = (n: number, kind: string, fn: string) => ({ id: `get-api-x#${n}`, repo: "api", file: "app/x.ts", line: n, fn, kind, note: `note ${n}`, mark: null, guess: false, ref: `api::${fn}` });
    const api: PrApi = {
      id: "get-api-x", kind: "route", method: "GET", path: "/api/x", repo: "api", file: "app/x.ts", line: 2, handler: "X.show", isNew: true,
      stops: [stop(1, "route", "GET /api/x"), stop(2, "handler", "X.show"), stop(3, "db", "orders"), stop(4, "db", "customers")],
      tables: [{ table: "orders", ops: ["read"], columns: ["status"], stop: "get-api-x#3" }, { table: "customers", ops: ["read"], columns: ["id"], stop: "get-api-x#4" }],
      requestFields: [], errorCodes: [],
    };
    const r = { apis: [api], prTables: [], deploy: { migrations: [], env: [] }, sources: [] } as unknown as Review;
    const checked = buildStory(r, {
      version: 1, repoId: "api", base: "a".repeat(40), head: "b".repeat(40), savedAt: "2026-12-09T10:00:00.000Z",
      story: { apis: { "get-api-x": { title: "Show x", who: "The x screen.", steps: [{ stops: ["get-api-x#2"], text: "Shows it." }, { stops: ["get-api-x#3"], text: "Reads it." }], db: [{ table: "orders", op: "read", fields: [{ name: "status", example: "Open", meaning: "Where it is." }] }] } } },
    })!;
    expect(checked.apis[0]!.db.map((d) => [d.table, d.described ?? false])).toEqual([["orders", true], ["customers", false]]);
    expect(buildStory(r, undefined)!.apis[0]!.db.every((d) => d.described === undefined)).toBe(true);
  });
  it("fix round: a table the PR alters is marked altered", () => {
    const r = { apis: [], prTables: [{ name: "orders", isNew: false, altered: true, columns: null, usedBy: [] }, { name: "customers", isNew: false, altered: false, columns: null, usedBy: [] }], deploy: { migrations: [], env: [] }, sources: [] } as unknown as Review;
    expect(buildStory(r, undefined)!.tables.map((t) => [t.name, t.altered ?? false])).toEqual([["orders", true], ["customers", false]]);
  });

  it("a 'Before this PR:' label Claude wrote itself is not shown twice", () => {
    expect(stripBeforeLabel("Before this PR: staff typed each invoice by hand.")).toBe("staff typed each invoice by hand.");
    expect(stripBeforeLabel("before the PR - nothing sent the email")).toBe("nothing sent the email");
    expect(stripBeforeLabel("Staff typed each invoice by hand.")).toBe("Staff typed each invoice by hand.");
    expect(stripBeforeLabel("Before this PR:")).toBe("");
  });
});
