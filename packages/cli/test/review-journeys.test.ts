import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { runIndex } from "../src/commands/index-cmd.js";
import { buildReview } from "../src/review/build.js";
import { reviewSchema } from "../src/review/schema.js";
import type { Review } from "../src/review/types.js";
import { git } from "../src/workspace/git.js";
import { commitChange, materializeSingleRepo } from "./helpers.js";
import { makeApiPr, setUpFolder } from "./review-pr-fixture.js";

// 0.7 §1 on real diffs: the demo-shop folder of repos (a changed service → a changed journey across web and api)
// and demo-shop as one repo (a new route → a new journey, ranked first).

const INVOICES_CONTROLLER = `import type { HttpContext } from "@adonisjs/core/http";
import db from "@adonisjs/lucid/services/db";

export default class InvoicesController {
  async store({ request, response }: HttpContext) {
    const invoice = await db.table("invoices").insert(request.body());
    return response.created(invoice);
  }
}
`;

describe("Review.prJourneys — a changed service (demo-shop folder of repos)", () => {
  let review: Review;
  beforeAll(async () => {
    const root = await setUpFolder();
    makeApiPr(root);
    review = buildReview(root, "main", { repoId: "api" });
  }, 120_000);

  it("gives a changed journey per entry, the ✏️ stop in call order, the response back", () => {
    const journeys = review.prJourneys!;
    // One changed stop each: by name.
    expect(journeys.map((j) => [j.name, j.isNew])).toEqual([
      ["/customers/:id", false],
      ["Create a customer", false],
    ]);
    const create = journeys[1]!;
    expect(create.repoSpan).toEqual(["web", "api"]);
    expect(create.stops.map((s) => `${s.repo} ${s.file}:${s.line} ${s.fn} ${s.mark ?? "-"}`)).toEqual([
      "web app/customers/new/page.tsx:1 NewCustomerPage -",
      "web lib/use-create-customer.ts:3 useCreateCustomer -",
      "api start/routes.ts:7 POST /api/customers -",
      "api app/controllers/customers_controller.ts:9 CustomersController.store -",
      "api app/services/customer_service.ts:5 CustomerService.create changed",
      "api app/services/customer_service.ts:6 customers -",
      "api app/services/customer_service.ts:7 audit_logs -",
      "api app/controllers/customers_controller.ts:9 CustomersController.store -",
    ]);
    expect(create.stops.map((s) => s.note)).toEqual([
      "opens /customers/new; calls useCreateCustomer",
      "calls POST /api/customers",
      "POST /api/customers goes to CustomersController.store",
      "calls CustomerService.create",
      "writes customers (insert); writes audit_logs (insert)",
      "writes customers (insert)",
      "writes audit_logs (insert)",
      "response goes back to useCreateCustomer",
    ]);
    // The changed stop opens its function's diff.
    expect(create.stops[4]!.ref).toBe("api::function:app/services/customer_service.ts:CustomerService.create");
    expect(review.nodes.map((n) => n.ref)).toContain(create.stops[4]!.ref);
    expect(create.stops.every((s) => s.guess === false && s.id.startsWith(`${create.id}#`))).toBe(true);
    expect(reviewSchema.safeParse(JSON.parse(JSON.stringify(review))).success).toBe(true);
  });
});

describe("Review.prJourneys — a new route (demo-shop as one repo)", () => {
  it("is a new journey, before the changed ones, its stops 🆕", async () => {
    const root = materializeSingleRepo("demo-shop");
    writeFileSync(join(root, "codeloom.workspace.json"), JSON.stringify({ version: 1, name: "demo-shop", repos: [{ id: "api", path: "api" }, { id: "web", path: "web" }], links: [] }));
    await runIndex(root);
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "index"]);
    git(root, ["checkout", "-q", "-b", "feature"]);
    writeFileSync(join(root, "api/app/controllers/invoices_controller.ts"), INVOICES_CONTROLLER);
    commitChange(root, "api/start/routes.ts", (t) => t
      .replace('const CustomersController', 'const InvoicesController = () => import("#controllers/invoices_controller");\nconst CustomersController')
      .replace('    router.get("/customers/:id"', '    router.post("/invoices", [InvoicesController, "store"]);\n    router.get("/customers/:id"'), "new invoices route");
    commitChange(root, "api/app/services/customer_service.ts", (t) => t.replace("return Customer.findOrFail(id);", "return Customer.findOrFail(Number(id));"), "coerce");
    await runIndex(root);

    const review = buildReview(root, "main");
    const journeys = review.prJourneys!;
    expect(journeys[0]).toMatchObject({ name: "POST /api/invoices", isNew: true, repoSpan: ["api"] });
    expect(journeys[0]!.stops.map((s) => `${s.fn} ${s.mark ?? "-"}`)).toEqual([
      "POST /api/invoices new",
      "InvoicesController.store new",
      "invoices new",
      "InvoicesController.store -",
    ]);
    const changed = journeys.slice(1);
    expect(changed.length).toBeGreaterThan(0);
    expect(changed.every((j) => !j.isNew)).toBe(true);
    expect(changed.flatMap((j) => j.stops).some((s) => s.fn === "CustomerService.find" && s.mark === "changed")).toBe(true);
  }, 120_000);
});
