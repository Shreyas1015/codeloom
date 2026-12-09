import type { PrStory, PrSummary, Review, ReviewNodeChange, StoryApi } from "@/api/types";

// demo-shop: a PR that adds invoice editing to demo-api (Customer / Invoice / Order). Made-up names and data only.

export const HEAD = "b52d0e1abcdef0123456789abcdef0123456789a";

const UPDATE_REF = "demo-api::function:app/controllers/invoices_controller.ts:InvoicesController.update";
const TOTAL_REF = "demo-api::function:app/services/invoice_service.ts:InvoiceService.total";

/** A changed handler: lines 40–47 at head, two added and one removed. */
export const UPDATE_NODE: ReviewNodeChange = {
  ref: UPDATE_REF,
  repo: "demo-api",
  file: "app/controllers/invoices_controller.ts",
  symbol: "InvoicesController.update",
  before: {
    start: 40,
    end: 45,
    text: ["async update({ params, request }) {", "  const invoice = await Invoice.findOrFail(params.id);", "  invoice.merge(request.all());", "  await invoice.save();", "  return invoice;", "}"].join("\n"),
  },
  after: {
    start: 40,
    end: 47,
    text: [
      "async update({ params, request }) {",
      "  const invoice = await Invoice.findOrFail(params.id);",
      "  if (invoice.version !== request.input('version')) throw new Conflict('INVOICE_STALE');",
      "  invoice.merge(request.only(['total', 'dueOn']));",
      "  invoice.version += 1;",
      "  await invoice.save();",
      "  return invoice;",
      "}",
    ].join("\n"),
  },
  hunks: [
    {
      oldStart: 41,
      oldLines: 3,
      newStart: 41,
      newLines: 5,
      lines: [
        "   const invoice = await Invoice.findOrFail(params.id);",
        "+  if (invoice.version !== request.input('version')) throw new Conflict('INVOICE_STALE');",
        "-  invoice.merge(request.all());",
        "+  invoice.merge(request.only(['total', 'dueOn']));",
        "+  invoice.version += 1;",
        "   await invoice.save();",
      ],
    },
  ],
  added: 3,
  removed: 1,
  journeys: [],
};

/** A new function: every line added. */
export const TOTAL_NODE: ReviewNodeChange = {
  ref: TOTAL_REF,
  repo: "demo-api",
  file: "app/services/invoice_service.ts",
  symbol: "InvoiceService.total",
  before: null,
  after: { start: 10, end: 12, text: "total(invoice) {\n  return invoice.amount_c - invoice.paid_c;\n}" },
  hunks: [{ oldStart: 0, oldLines: 0, newStart: 10, newLines: 3, lines: ["+total(invoice) {", "+  return invoice.amount_c - invoice.paid_c;", "+}"] }],
  added: 3,
  removed: 0,
  journeys: [],
};

export const REVIEW: Review = {
  version: 1,
  base: "0000000000000000000000000000000000000000",
  head: HEAD,
  baseRef: "main",
  files: [
    { repo: "demo-api", file: "app/controllers/invoices_controller.ts", added: 30, removed: 4, onChain: true },
    { repo: "demo-api", file: "app/services/invoice_service.ts", added: 12, removed: 0, onChain: true },
    { repo: "demo-api", file: "database/migrations/1700000000000_create_invoices.ts", added: 24, removed: 0, onChain: false },
  ],
  nodes: [UPDATE_NODE, TOTAL_NODE],
  journeys: [],
  chains: [],
  chainStops: {},
  chainNames: {},
  tables: ["invoices", "customers"],
  queues: ["invoice.paid"],
  truncated: false,
  notes: [],
};

const ref = (file: string, line: number, fn: string, r?: string) => ({ repo: "demo-api", file, line, fn, ref: r ?? `demo-api::function:${file}:${fn}` });
const SHARED = { n: null, text: "Sign-in checks, the same for every call: the API key, then the session says it is Asha.", refs: [ref("app/middleware/auth.ts", 12, "Auth.handle"), ref("app/middleware/api_key.ts", 8, "ApiKey.handle")] };

export const LIST: StoryApi = {
  id: "get-invoices",
  kind: "route",
  method: "GET",
  path: "/api/invoices",
  isNew: true,
  title: "Lists a customer's invoices",
  who: "The invoices screen, the moment Asha opens it.",
  example: { request: "GET /api/invoices?customer=C-101", note: "customer = whose invoices to load." },
  steps: [SHARED, { n: 1, text: "Reads the invoices of that customer, newest first.", refs: [ref("app/controllers/invoices_controller.ts", 12, "InvoicesController.index")] }],
  db: [{ table: "invoices", op: "read", fields: [{ name: "customer_id", type: "bigint", example: "101", meaning: "Whose invoice", checked: true }], described: true }],
  reply: { example: '{ "invoices": [{ "id": "INV-7", "total": 80 }] }' },
  errors: [],
};

export const SHOW: StoryApi = {
  id: "get-invoices-id",
  kind: "route",
  method: "GET",
  path: "/api/invoices/:id",
  isNew: true,
  title: "Shows one invoice",
  who: "The invoice form, when Asha clicks a row.",
  steps: [SHARED, { n: 1, text: "Finds the invoice. Not there? 404.", refs: [ref("app/controllers/invoices_controller.ts", 22, "InvoicesController.show")] }],
  db: [{ table: "invoices", op: "read", fields: [{ name: "id", type: "string(40)", example: "INV-7", meaning: "The invoice", checked: true }], described: true }],
  reply: { example: '{ "id": "INV-7", "total": 80, "version": 3 }' },
  errors: [{ code: "404", meaning: "No such invoice." }],
};

export const UPDATE: StoryApi = {
  id: "put-invoices-id",
  kind: "route",
  method: "PUT",
  path: "/api/invoices/:id",
  isNew: false,
  title: "Saves one invoice",
  who: "Asha edits the invoice form and clicks Save.",
  changed: "Saving now refuses a stale invoice, and the server works out the total itself.",
  example: { request: 'PUT /api/invoices/INV-7\n{\n  "version": 3,\n  "total": 99999\n}', note: "version = the version Asha loaded." },
  steps: [
    SHARED,
    { n: 1, text: "Finds the invoice and checks nobody saved it since Asha opened it.", refs: [ref("app/controllers/invoices_controller.ts", 42, "InvoicesController.update", UPDATE_REF)], mark: "changed" },
    { n: 2, text: "Works out the total itself instead of trusting the form.", data: "total 99999 → 80000", refs: [ref("app/services/invoice_service.ts", 11, "InvoiceService.total", TOTAL_REF)], mark: "new" },
    { n: 3, text: "Saves the invoice and bumps its version.", refs: [ref("app/controllers/invoices_controller.ts", 44, "InvoicesController.update", UPDATE_REF)], mark: "changed" },
  ],
  db: [
    {
      table: "invoices",
      op: "update",
      fields: [
        { name: "total_c", type: "bigint", example: "8000000", meaning: "Total: 80,000.00", checked: true },
        { name: "version", type: "integer", example: "4", meaning: "Goes up by 1 on every save", checked: true },
      ],
      described: true,
    },
    { table: "customers", op: "read", fields: [{ name: "credit_limit_c", example: "100000", meaning: "How much the customer may owe", checked: false }], described: true },
  ],
  reply: { example: '{ "id": "INV-7", "total": 80000, "version": 4 }' },
  errors: [
    { code: "409 INVOICE_STALE", meaning: "Someone saved it after Asha opened it. Reload." },
    { code: "404", meaning: "No such invoice." },
  ],
};

export const REMIND: StoryApi = {
  id: "post-orders-id-remind",
  kind: "route",
  method: "POST",
  path: "/api/orders/:id/remind",
  isNew: true,
  title: "Sends an order reminder",
  who: "Ravi, an admin, clicks Remind on an order.",
  steps: [SHARED, { n: 1, text: "Sends the customer an email about the order.", refs: [ref("app/controllers/orders_controller.ts", 30, "OrdersController.remind")] }],
  db: [],
  reply: { text: "Nothing comes back. The customer gets an email." },
  errors: [],
};

export const PAID: StoryApi = {
  id: "consume-invoice-paid",
  kind: "consumer",
  queue: "invoice.paid",
  isNew: true,
  title: "Marks an invoice paid when the bank says so",
  who: "No one. The bank's message arrives on the queue.",
  steps: [
    { n: 1, text: "Reads the bank's message.", refs: [ref("app/listeners/invoice_paid.ts", 5, "InvoicePaid.handle")] },
    { n: 2, text: "Marks the invoice paid.", refs: [ref("app/listeners/invoice_paid.ts", 9, "InvoicePaid.handle")] },
  ],
  db: [{ table: "invoices", op: "update", fields: [{ name: "status", type: "enum(Open|Paid)", example: "Paid", meaning: "Open or Paid", checked: true }], described: true }],
  errors: [],
};

export const STORY: PrStory = {
  checked: true,
  problem: {
    text: ["Billing kept invoice totals in a shared sheet.", "Two people could change the same invoice and one change was lost."],
    from: [{ id: "doc:docs/invoices.md#Why", label: "docs/invoices.md — Why" }],
  },
  does: ["Lets Billing edit an invoice on the dashboard.", "Works out the total on the server.", "Stops two people overwriting each other."],
  journey: [
    { who: "Asha from Billing", what: "Opens the invoices screen", happens: "She sees her customer's invoices, newest first.", apis: ["get-invoices", "get-invoices-id"] },
    {
      who: "Asha from Billing",
      what: "Changes an invoice's total",
      happens: "The server works the total out itself. If someone saved it first, she is asked to reload.",
      before: "the last person to save won.",
      apis: ["put-invoices-id"],
    },
    { who: "Ravi, an admin", what: "Reminds a customer about an order", happens: "The customer gets an email.", apis: ["post-orders-id-remind"] },
    { who: "The bank, on its own", what: "Says an invoice is paid", happens: "The invoice turns Paid without anyone clicking.", apis: ["consume-invoice-paid"], auto: true },
  ],
  groups: [
    { name: "Opening the invoices screen", note: "The screen calls these 2, in order.", apis: ["get-invoices", "get-invoices-id"] },
    { name: "Changing an invoice", apis: ["put-invoices-id"] },
    { name: "Orders", apis: ["post-orders-id-remind"] },
    { name: "Runs by itself", note: "No one calls it.", apis: ["consume-invoice-paid"] },
  ],
  apis: [LIST, SHOW, UPDATE, REMIND, PAID],
  tables: [
    {
      name: "invoices",
      isNew: true,
      about: "One row per invoice sent to a customer.",
      file: "database/migrations/1700000000000_create_invoices.ts",
      line: 8,
      usedBy: ["get-invoices", "get-invoices-id", "put-invoices-id", "consume-invoice-paid"],
      columns: [
        { name: "id", type: "string(40)", meaning: "The invoice, e.g. INV-7" },
        { name: "customer_id", type: "bigint", meaning: "Whose invoice" },
        { name: "total_c", type: "bigint", meaning: "Total (cents)" },
        { name: "balance_c", type: "bigint", generated: true, meaning: "Still to pay. The database works it out" },
        { name: "status", type: "enum(Open|Paid)", meaning: "Open or Paid" },
      ],
    },
    { name: "customers", isNew: false, about: "The people Billing sends invoices to.", usedBy: ["put-invoices-id"], columns: null },
  ],
  deploy: {
    migrations: ["1700000000000_create_invoices", "1700000000001_add_invoice_version"],
    env: [{ name: "INVOICE_REMINDER_HOURS", default: "24", file: "config/invoices.ts", line: 4 }],
  },
  unitTip: "Money columns ending in _c are cents: 8000000 = 80,000.00.",
};

/** The same PR without Claude: facts only (titles are "METHOD path", no words, no examples or meanings). */
export const DRAFT_STORY: PrStory = {
  checked: false,
  groups: [
    { name: "app/controllers/invoices_controller.ts", apis: ["get-invoices", "get-invoices-id", "put-invoices-id"] },
    { name: "app/controllers/orders_controller.ts", apis: ["post-orders-id-remind"] },
    { name: "app/listeners/invoice_paid.ts", apis: ["consume-invoice-paid"] },
  ],
  apis: [LIST, SHOW, UPDATE, REMIND, PAID].map((a) => ({
    id: a.id,
    kind: a.kind,
    ...(a.method !== undefined ? { method: a.method } : {}),
    ...(a.path !== undefined ? { path: a.path } : {}),
    ...(a.queue !== undefined ? { queue: a.queue } : {}),
    isNew: a.isNew,
    title: a.method ? `${a.method} ${a.path}` : `queue ${a.queue}`,
    steps: a.steps.map((s) => ({ n: s.n, text: `runs ${s.refs[0]!.fn}`, refs: s.refs, ...(s.mark ? { mark: s.mark } : {}) })),
    db: a.db.map((d) => ({ table: d.table, op: d.op, fields: d.fields.map((f) => ({ name: f.name, ...(f.type ? { type: f.type } : {}), checked: f.checked })) })),
    errors: a.errors.map((e) => ({ code: e.code, meaning: "" })),
  })),
  tables: STORY.tables.map((t) => ({ ...t, about: undefined, columns: t.columns ? t.columns.map(({ meaning: _m, ...c }) => c) : null })),
  deploy: STORY.deploy,
};

const NO_MORE = { whereItMatters: 0, writes: 0, readsOnly: 0, beforeDeploying: 0, beforeDeployingAdded: 0, codeToCheck: 0, codeToCheckAdded: 0 };

export function summaryWith(story: PrStory, extra: Partial<PrSummary> = {}): PrSummary {
  return {
    version: 1,
    status: story.checked ? "checked" : "draft",
    head: HEAD,
    base: REVIEW.base,
    repoId: "demo-api",
    ...(story.checked ? { checkedAt: "2026-12-09T10:00:00.000Z" } : {}),
    whereItMatters: [],
    writes: [{ name: "invoices", detected: true, notes: [] }],
    readsOnly: ["customers"],
    beforeDeploying: [
      { file: "demo-api/database/migrations/1700000000000_create_invoices.ts", kind: "migration", detected: true, notes: story.checked ? ["Creates the table; safe to run first."] : [] },
      { file: "demo-api/Dockerfile", kind: "docker", detail: "base image changed", detected: true, notes: story.checked ? ["Rebuild the image."] : [] },
    ],
    codeToCheck: [{ name: "InvoicesController.update", detected: true, change: "changed", added: 3, removed: 1, file: "demo-api/app/controllers/invoices_controller.ts", ref: UPDATE_REF, notes: [] }],
    more: NO_MORE,
    story,
    ...extra,
  };
}
