import { readFileSync, writeFileSync } from "node:fs";
import type { EndpointsFile } from "../src/store/schemas.js";
import { join } from "node:path";
import { runIndex } from "../src/commands/index-cmd.js";
import { chainId } from "../src/linker/chains.js";
import { saveJourneysTool } from "../src/mcp/tools/journeys.js";
import { git } from "../src/workspace/git.js";
import { commitChange, materializeFixture } from "./helpers.js";

// A demo-shop pull request for the check (Task 3) tests: the same set-up as review-draft.test.ts.

export const CREATE_CUSTOMER_CHAIN = chainId("page:web:/customers/new", "api:POST /api/customers");
const AUDIT_LOG_LINE = '    await db.table("audit_logs").insert({ action: "customer.created", customer_id: customer.id });\n';
const WEBHOOK_LINES = AUDIT_LOG_LINE + '    if (process.env.CUSTOMER_WEBHOOK_URL) await fetch(process.env.CUSTOMER_WEBHOOK_URL, { method: "POST" });\n';
const FIND_OLD = "  async find(id: number) {\n    return Customer.findOrFail(id);\n  }";
const FIND_NEW = "  async find(id: number) {\n    return Customer.findOrFail(Number(id));\n  }";
export const MIGRATION = "database/migrations/1730000000002_add_phone_to_customers.ts";

const commitAllIn = (dir: string, message: string): void => {
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "--allow-empty", "-m", message]);
};

/** demo-shop as a folder of separate repos (api, billing, web), indexed, with the create-customer journey named. */
export async function setUpFolder(): Promise<string> {
  const root = materializeFixture("demo-shop");
  writeFileSync(
    join(root, "codeloom.workspace.json"),
    JSON.stringify({ version: 1, name: "demo-shop", repos: [{ id: "api", path: "api" }, { id: "billing", path: "billing" }, { id: "web", path: "web" }], links: [] }),
  );
  writeFileSync(join(root, "api/.env.example"), "PORT=3333\n");
  await runIndex(root);
  for (const repo of ["api", "billing", "web"]) commitAllIn(join(root, repo), "index");
  saveJourneysTool(root, [{ op: "create", name: "Create a customer", chainIds: [CREATE_CUSTOMER_CHAIN] }]);
  return root;
}

/** The api PR on branch "feature": CustomerService.create notifies a webhook, find coerces its id, plus a
 * migration, a new .env.example key and a docs edit. */
export function makeApiPr(root: string): void {
  const api = join(root, "api");
  git(api, ["checkout", "-q", "-b", "feature"]);
  commitChange(api, "app/services/customer_service.ts", (t) => t.replace(AUDIT_LOG_LINE, WEBHOOK_LINES), "notify a webhook on create");
  commitChange(api, "app/services/customer_service.ts", (t) => t.replace(FIND_OLD, FIND_NEW), "coerce the id in find");
  writeFileSync(join(api, MIGRATION), 'export default class { tableName = "customers"; }\n');
  writeFileSync(join(api, ".env.example"), "PORT=3333\nGST_RATE=0.18\n");
  writeFileSync(join(api, "docs/customers.md"), `${readFileSync(join(api, "docs/customers.md"), "utf8")}\nPhone numbers are optional.\n`);
  commitAllIn(api, "phone numbers\n\nCustomers can now have a phone number.");
}

// ---- 0.7 story: a PR that adds the invoices feature to the demo-shop api -------------------------------------------

export const INVOICE_MIGRATION = "database/migrations/1730000000003_create_invoices_table.ts";

const INVOICES_CONTROLLER = `import type { HttpContext } from "@adonisjs/core/http";
import InvoiceService from "#services/invoice_service";

export default class InvoicesController {
  async store({ request, response }: HttpContext) {
    const customerId = request.input("customer_id");
    const invoice = await new InvoiceService().create(Number(customerId), Number(request.input("total_c")));
    return response.created(invoice);
  }

  async update({ params, request, response }: HttpContext) {
    const invoice = await new InvoiceService().changeTotal(Number(params.id), Number(request.input("total_c")), Number(request.input("version")));
    return response.ok(invoice);
  }
}
`;

const INVOICE_SERVICE = `import db from "@adonisjs/lucid/services/db";
import env from "#start/env";

class InvoiceException extends Error {
  constructor(message: string, public status: number, public code: string) {
    super(message);
  }
}

export default class InvoiceService {
  async create(customerId: number, totalC: number) {
    const prefix = env.get("INVOICE_PREFIX", "INV");
    await db.table("invoices").insert({ customer_id: customerId, total_c: totalC, number: prefix });
    return { customerId, totalC };
  }

  async changeTotal(id: number, totalC: number, version: number) {
    const rows = await db.from("invoices").where("id", id).select("id", "version");
    if (rows[0]?.version !== version) throw new InvoiceException("Invoice changed: reload.", 409, "INVOICE_STALE");
    await db.from("invoices").where("id", id).update({ total_c: totalC, version: version + 1 });
    return { id, totalC };
  }
}
`;

const INVOICES_MIGRATION_TEXT = `import { BaseSchema } from "@adonisjs/lucid/schema";

export default class extends BaseSchema {
  protected tableName = "invoices";

  async up() {
    this.schema.createTable(this.tableName, (table) => {
      table.increments("id");
      table.integer("customer_id").notNullable();
      table.bigInteger("total_c").notNullable();
      table.string("number", 20);
      table.integer("version").defaultTo(1);
    });
  }

  async down() {
    this.schema.dropTable(this.tableName);
  }
}
`;

const INVOICES_DOC = `# Invoices

## Problem

Customers asked for an invoice after every order, and the team typed each one by hand.
Totals were sometimes changed twice at once, and the later change was lost.

## How it works

The API keeps one row per invoice.
`;

/** The api PR on branch "invoices": two new routes (create an invoice, change its total), a service that writes the
 * invoices table and refuses a stale change, a migration, a new env read and a doc with a Problem section. */
export function makeInvoicesPr(root: string): void {
  const api = join(root, "api");
  git(api, ["checkout", "-q", "-b", "invoices"]);
  writeFileSync(join(api, INVOICE_MIGRATION), INVOICES_MIGRATION_TEXT);
  commitAllIn(api, "invoices table\n\nOne row per invoice, money in cents.");
  writeFileSync(join(api, "app/services/invoice_service.ts"), INVOICE_SERVICE);
  writeFileSync(join(api, "app/controllers/invoices_controller.ts"), INVOICES_CONTROLLER);
  const routes = readFileSync(join(api, "start/routes.ts"), "utf8")
    .replace('const CustomersController = () => import("#controllers/customers_controller");', 'const CustomersController = () => import("#controllers/customers_controller");\nconst InvoicesController = () => import("#controllers/invoices_controller");')
    .replace('    router.get("/customers/:id", [CustomersController, "show"]);', '    router.get("/customers/:id", [CustomersController, "show"]);\n    router.post("/invoices", [InvoicesController, "store"]);\n    router.put("/invoices/:id", [InvoicesController, "update"]);');
  writeFileSync(join(api, "start/routes.ts"), routes);
  writeFileSync(join(api, "docs/invoices.md"), INVOICES_DOC);
  commitAllIn(api, "invoices API\n\nCreate an invoice and change its total.");
}

/** demo-shop as a folder, the invoices PR on the api repo, indexed, with the invoices table's columns and the insert's
 * columns recorded as 0.7 §2a/§2b would (stubbed until the indexer writes them). */
export async function setUpInvoicesPr(): Promise<string> {
  const root = await setUpFolder();
  makeInvoicesPr(root);
  await runIndex(root);
  const path = join(root, "api/.codeloom/endpoints.json");
  const ep = JSON.parse(readFileSync(path, "utf8")) as EndpointsFile;
  ep.tables = ep.tables.map((t) =>
    t.name === "invoices"
      ? {
          ...t,
          columns: [
            { name: "id", type: "increments", line: 8 },
            { name: "customer_id", type: "integer", nullable: false, line: 9 },
            { name: "total_c", type: "bigInteger", nullable: false, line: 10 },
            { name: "number", type: "string(20)", line: 11 },
            { name: "version", type: "integer", default: "1", line: 12 },
          ],
        }
      : t,
  );
  ep.dbAccess = ep.dbAccess.map((a) => (a.table === "invoices" && a.op === "insert" ? { ...a, columns: ["customer_id", "number", "total_c"] } : a));
  writeFileSync(path, JSON.stringify(ep));
  return root;
}

/** A hand-written story of the invoices PR that passes every check of save_pr_review (0.7 §3). */
export function invoicesStory(sources: string[]): Record<string, unknown> {
  return {
    title: "Invoices in one step, and no lost changes",
    problem: { text: ["Customers asked for an invoice after every order, and the team typed each one by hand.", "Two changes to the same total at once lost the later one."], from: sources },
    does: ["Lets the shop create an invoice for a customer in one step", "Lets staff change an invoice total without losing a change made at the same time"],
    journey: [
      { who: "Asha from Billing", what: "creates an invoice for a customer", happens: "The shop saves the invoice with the customer and the total, and gives it a number.", apis: ["post-api-invoices"] },
      { who: "Ravi, a shop manager", what: "corrects the invoice total", happens: "The new total is saved and the invoice remembers that it changed once more.", apis: ["put-api-invoices-id"] },
      { who: "Asha from Billing", what: "corrects the same total a moment later", happens: "The shop refuses her change and asks her to reload, so Ravi's change is not lost.", before: "The later change silently replaced the earlier one.", beforeFrom: [sources[0]], apis: ["put-api-invoices-id"] },
    ],
    groups: [{ name: "Working with invoices", note: "The invoices screen calls these two.", apis: ["post-api-invoices", "put-api-invoices-id"] }],
    apis: {
      "post-api-invoices": {
        title: "Create an invoice",
        who: "The invoices screen, when someone saves a new invoice.",
        example: { request: '{ "customer_id": 42, "total_c": 129900 }', note: "Made-up data." },
        steps: [
          { stops: ["post-api-invoices#1", "post-api-invoices#2"], text: "The request reaches the invoices controller, which reads the customer and the total." },
          { stops: ["post-api-invoices#3", "post-api-invoices#4"], text: "The service saves a new invoice row with a number from the prefix setting.", data: "total 129900" },
        ],
        db: [{ table: "invoices", op: "insert", fields: [{ name: "customer_id", example: "42", meaning: "Who the invoice is for." }, { name: "total_c", example: "129900", meaning: "The total, in cents." }] }],
        reply: { example: '{ "customerId": 42, "totalC": 129900 }', text: "The new invoice." },
      },
      "put-api-invoices-id": {
        title: "Change an invoice total",
        who: "The invoices screen, when someone edits a total.",
        example: { request: '{ "total_c": 80000, "version": 1 }' },
        steps: [
          { stops: ["put-api-invoices-id#2"], text: "The controller reads the new total and the version the person saw." },
          { stops: ["put-api-invoices-id#3", "put-api-invoices-id#4"], text: "The service reads the invoice and refuses if its version moved on." },
          { stops: ["put-api-invoices-id#5"], text: "It saves the new total and moves the version on by one.", data: "total 99999 → 80000" },
        ],
        db: [{ table: "invoices", op: "update", fields: [{ name: "total_c", example: "80000", meaning: "The total, in cents." }, { name: "version", example: "2", meaning: "How many times it changed." }] }],
        reply: { example: '{ "id": 7, "totalC": 80000 }', text: "The invoice with its new total." },
        errors: [{ code: "INVOICE_STALE", meaning: "Someone else changed it first: reload." }, { code: "409", meaning: "The same refusal, as a status." }],
      },
    },
    tables: {
      invoices: {
        about: "One row per invoice.",
        fields: { id: "The invoice.", customer_id: "Who the invoice is for.", total_c: "The total, in cents.", number: "The invoice number people see.", version: "Goes up by one on every change." },
      },
    },
  };
}
