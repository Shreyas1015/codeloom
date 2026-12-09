import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
  apiIdOf,
  buildSources,
  envReadsIn,
  errorCodesIn,
  isMiddlewareStop,
  migrationTables,
  requestFieldsIn,
  slug,
  validatorKeysIn,
  whySections,
} from "../src/review/apis.js";
import { buildReview } from "../src/review/build.js";
import { reviewSchema } from "../src/review/schema.js";
import type { Review } from "../src/review/types.js";
import { INVOICE_MIGRATION, setUpInvoicesPr } from "./review-pr-fixture.js";

// 0.7 story §2c: the per-API facts of a PR (Review.apis, prTables, deploy, sources).

describe("story facts: the pure readers", () => {
  it("ids are stable slugs", () => {
    expect(slug("PUT /api/invoices/:id")).toBe("put-api-invoices-id");
    expect(apiIdOf("route", "PUT /invoices/:id")).toBe("put-invoices-id");
    expect(apiIdOf("consumer", "invoice.paid")).toBe("consume-invoice-paid");
    expect(apiIdOf("page", "/")).toBe("page-root");
  });

  it("request fields: input, only, body, query and destructuring", () => {
    const code = `
      const a = request.input('customer_id')
      const b = ctx.request.input("total_c", 0)
      const c = request.only(['note', "due_on"])
      const d = req.body.email; const e = req.body['phone']; const f = req.query.page
      const { city, ...rest } = req.body
      const g = request.input(name)`;
    expect(requestFieldsIn(code)).toEqual(["city", "customer_id", "due_on", "email", "note", "page", "phone", "total_c"]);
  });

  it("validator keys: the top-level keys of the first object schema", () => {
    const code = `export const v = vine.compile(vine.object({ customer_id: vine.number(), lines: vine.array(vine.object({ sku: vine.string() })), 'note': vine.string().optional() }))`;
    expect(validatorKeysIn(code)).toEqual(["customer_id", "lines", "note"]);
    expect(validatorKeysIn("const x = 1")).toEqual([]);
  });

  it("error codes: literals in throws, exceptions, response helpers and code/status keys", () => {
    const code = `
      if (stale) throw new InvoiceException('Invoice changed', 409, 'INVOICE_STALE')
      if (gone) throw refuse('Gone', StatusCodes.Gone, "INVOICE_GONE")
      if (!ok) return response.status(422).json({ code: 'INVOICE_BAD_TOTAL' })
      const label = 'NOT_AN_ERROR_CODE'
      throw new Error(\`no \${id}\`)
      return { status: 404 }`;
    expect(errorCodesIn(code)).toEqual(["INVOICE_BAD_TOTAL", "INVOICE_GONE", "INVOICE_STALE", "404", "409", "422"]);
  });

  it("middleware stops are recognised by their file or name", () => {
    expect(isMiddlewareStop({ kind: "function", file: "app/middleware/auth_middleware.ts", fn: "AuthMiddleware.handle" })).toBe(true);
    expect(isMiddlewareStop({ kind: "function", file: "src/http/rateLimit.middleware.ts", fn: "limit" })).toBe(true);
    expect(isMiddlewareStop({ kind: "function", file: "app/services/invoice_service.ts", fn: "InvoiceService.create" })).toBe(false);
    expect(isMiddlewareStop({ kind: "db", file: "app/middleware/x.ts", fn: "invoices" })).toBe(false);
  });

  it("migration tables: knex, raw SQL and views", () => {
    const knex = `protected tableName = "invoices"\n this.schema.createTable(this.tableName, (t) => {})\n this.schema.alterTable("customers", (t) => {})`;
    expect(migrationTables(knex)).toEqual({ created: ["invoices"], altered: ["customers"], views: [] });
    const sql = "this.schema.raw(`CREATE TABLE IF NOT EXISTS public.order_lines (id bigserial)`); ALTER TABLE orders ADD COLUMN note text; CREATE OR REPLACE VIEW order_totals_v AS SELECT 1";
    expect(migrationTables(sql)).toEqual({ created: ["order_lines"], altered: ["orders"], views: ["order_totals_v"] });
  });

  it("env reads with their literal default", () => {
    expect(envReadsIn("const p = env.get('INVOICE_PREFIX', 'INV')")).toEqual([{ name: "INVOICE_PREFIX", default: "INV" }]);
    expect(envReadsIn("const u = process.env.BILLING_URL ?? 'http://localhost'")).toEqual([{ name: "BILLING_URL", default: "http://localhost" }]);
    expect(envReadsIn("if (Env.get('INVOICE_JOB') === 'true')")).toEqual([{ name: "INVOICE_JOB" }]);
  });

  it("sources: why-sections of docs, then commits, then the PR description", () => {
    const doc = "# Invoices\n\n## Background\n\nTyped by hand.\n\n```\n# not a heading\n```\n\n### Detail\n\nmore\n\n## Design\n\nno";
    expect(whySections(doc)).toEqual([{ heading: "Background", text: "Typed by hand.\n\n```\n# not a heading\n```\n\n### Detail\n\nmore" }]);
    const sources = buildSources({ docs: [{ path: "docs/invoices.md", text: doc }], commits: [{ sha: "0123456789abcdef", message: "invoices API\n\nWhy: typed by hand." }], body: "Adds invoices." });
    expect(sources.map((s) => s.id)).toEqual(["doc:docs/invoices.md#Background", "commit:0123456", "pr:body"]);
    expect(sources[1]!.label).toBe("Commit 0123456: invoices API");
  });
});

describe("story facts on a demo PR (the invoices feature)", () => {
  let review: Review;

  beforeAll(async () => {
    const root = await setUpInvoicesPr();
    review = buildReview(join(root, "api"), "main", { repoId: "api", prBody: "Invoices, at last." });
  }, 120_000);

  it("lists both new routes as APIs, with method, full path, handler and stops in call order", () => {
    expect(review.apis!.map((a) => [a.id, a.kind, a.method, a.path, a.handler, a.isNew])).toEqual([
      ["post-api-invoices", "route", "POST", "/api/invoices", "InvoicesController.store", true],
      ["put-api-invoices-id", "route", "PUT", "/api/invoices/:id", "InvoicesController.update", true],
    ]);
    expect(review.apisMore).toBe(0);
    const put = review.apis![1]!;
    expect(put.stops.map((s) => [s.id, s.kind, s.fn])).toEqual([
      ["put-api-invoices-id#1", "route", "PUT /api/invoices/:id"],
      ["put-api-invoices-id#2", "handler", "InvoicesController.update"],
      ["put-api-invoices-id#3", "function", "InvoiceService.changeTotal"],
      ["put-api-invoices-id#4", "db", "invoices"],
      ["put-api-invoices-id#5", "db", "invoices"],
      ["put-api-invoices-id#6", "back", "InvoicesController.update"],
    ]);
    expect(put).toMatchObject({ repo: "api", file: "app/controllers/invoices_controller.ts", line: 11 });
  });

  it("each API's tables, request fields and error codes come from its chain", () => {
    const [post, put] = review.apis!;
    expect(post!.tables).toEqual([{ table: "invoices", ops: ["insert"], columns: ["customer_id", "number", "total_c"], stop: "post-api-invoices#4" }]);
    expect(post!.requestFields).toEqual(["customer_id", "total_c"]);
    expect(post!.errorCodes).toEqual([]);
    expect(put!.tables).toEqual([{ table: "invoices", ops: ["read", "update"], columns: ["id", "total_c", "version"], stop: "put-api-invoices-id#4" }]);
    expect(put!.requestFields).toEqual(["total_c", "version"]);
    expect(put!.errorCodes).toEqual(["INVOICE_STALE", "409"]);
  });

  it("the new table with its columns and the APIs that use it", () => {
    expect(review.prTables).toEqual([
      {
        name: "invoices", isNew: true, altered: false, file: INVOICE_MIGRATION, line: expect.any(Number),
        columns: expect.arrayContaining([expect.objectContaining({ name: "total_c", type: "bigInteger" })]),
        usedBy: ["post-api-invoices", "put-api-invoices-id"],
      },
    ]);
  });

  it("deploy: the new migration with its table, and the new env var with its default", () => {
    expect(review.deploy).toEqual({
      migrations: [{ file: `api/${INVOICE_MIGRATION}`, tables: ["invoices"] }],
      env: [{ name: "INVOICE_PREFIX", default: "INV", file: "api/app/services/invoice_service.ts", line: 12 }],
    });
  });

  it("sources: the doc's Problem section, both commits, the PR description", () => {
    const ids = review.sources!.map((s) => s.id);
    expect(ids[0]).toBe("doc:docs/invoices.md#Problem");
    expect(ids.filter((i) => i.startsWith("commit:"))).toHaveLength(2);
    expect(ids.at(-1)).toBe("pr:body");
    expect(review.sources![0]!.text).toContain("typed each one by hand");
  });

  it("review.json with the story facts passes its schema", () => {
    expect(reviewSchema.safeParse(JSON.parse(JSON.stringify(review))).success).toBe(true);
  });
});
