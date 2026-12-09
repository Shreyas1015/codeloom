import { createHash } from "node:crypto";
import { QueryClient } from "@tanstack/react-query";
import { createMemoryHistory } from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { App } from "@/App";
import { detectSnapshot } from "@/api/static";
import type { Overview, PrSummary, Review, ReviewNodeChange, SummaryJourney, SummaryJourneyStop } from "@/api/types";
import { createAppRouter } from "@/router";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const OVERVIEW: Overview = {
  name: "demo-shop",
  repos: [
    { id: "api", path: "api", role: "api", files: 10, nodes: 5, edges: 0, pages: 0, routes: 2, calls: 0, tables: 1, queues: 1 },
    { id: "web", path: "web", role: "ui", files: 8, nodes: 3, edges: 0, pages: 2, routes: 0, calls: 0, tables: 0, queues: 0 },
  ],
  chains: { total: 1, complete: 1, byConfidence: { exact: 1, param: 0, guess: 0 } },
  journeys: { total: 2, orphaned: 0 },
  unnamedChains: 0,
  indexStatus: { repos: [] },
  mcpConnected: true,
};

const CREATE_REF = "api::function:app/services/customer_service.ts:CustomerService.create";

const CREATE_NODE: ReviewNodeChange = {
  ref: CREATE_REF,
  repo: "api",
  file: "app/services/customer_service.ts",
  symbol: "CustomerService.create",
  before: {
    start: 22,
    end: 27,
    text: [
      "async create(input: NewCustomer) {",
      "  const data = await customerSchema.validate(input);",
      "  const customer = await Customer.create(input);",
      '  await audit.publish("customer.created", { id: customer.id });',
      "  return customer;",
      "}",
    ].join("\n"),
  },
  after: {
    start: 22,
    end: 30,
    text: [
      "async create(input: NewCustomer) {",
      "  const data = await customerSchema.validate(input);",
      "  if (data.gstin && !isValidGstin(data.gstin)) {",
      '    throw new ValidationError("gstin", "Not a valid GST number");',
      "  }",
      "  const customer = await Customer.create(data);",
      '  await audit.publish("customer.created", { id: customer.id });',
      "  return customer;",
      "}",
    ].join("\n"),
  },
  hunks: [
    {
      oldStart: 22,
      oldLines: 6,
      newStart: 22,
      newLines: 9,
      lines: [
        " async create(input: NewCustomer) {",
        "   const data = await customerSchema.validate(input);",
        "+  if (data.gstin && !isValidGstin(data.gstin)) {",
        '+    throw new ValidationError("gstin", "Not a valid GST number");',
        "+  }",
        "-  const customer = await Customer.create(input);",
        "+  const customer = await Customer.create(data);",
        '   await audit.publish("customer.created", { id: customer.id });',
        "   return customer;",
        " }",
      ],
    },
  ],
  added: 4,
  removed: 1,
  journeys: ["j_bulk", "j_create"],
};

const REVIEW: Review = {
  version: 1,
  base: "0000000000000000000000000000000000000000",
  head: "a41c9e2abcdef0123456789abcdef0123456789",
  baseRef: "main",
  files: [
    { repo: "api", file: "app/services/customer_service.ts", added: 18, removed: 3, onChain: true },
    { repo: "api", file: "lib/gst.ts", added: 41, removed: 0, onChain: false },
    { repo: "web", file: "components/CustomerForm.tsx", added: 6, removed: 1, onChain: true },
  ],
  nodes: [CREATE_NODE],
  journeys: [
    { id: "j_create", name: "Create customer", changedStops: [CREATE_REF], spec: "linked", chains: ["ch_create"] },
    { id: "j_bulk", name: "Bulk import customers", changedStops: [CREATE_REF], spec: "none", chains: ["ch_create"] },
  ],
  chains: ["ch_create"],
  chainStops: {
    ch_create: [
      { ref: "web::page:app/customers/new/page.tsx", repo: "web", lane: "ui", label: "/customers/new", file: "app/customers/new/page.tsx", changed: false },
      { ref: "web::function:lib/api.ts:createCustomer", repo: "web", lane: "ui", label: "createCustomer()", file: "lib/api.ts", changed: false, from: 0 },
      { ref: "api::route:POST /api/customers", repo: "api", lane: "api", label: "POST /api/customers", changed: false, from: 1 },
      {
        ref: "api::function:app/controllers/customers_controller.ts:CustomersController.store",
        repo: "api",
        lane: "code",
        label: "CustomersController.store",
        file: "app/controllers/customers_controller.ts",
        changed: false,
        from: 2,
      },
      { ref: CREATE_REF, repo: "api", lane: "code", label: "CustomerService.create", file: "app/services/customer_service.ts", changed: true, from: 3 },
      { ref: "api::db:customers", repo: "api", lane: "db", label: "customers", changed: false, from: 4 },
      { ref: "api::queue:audit", repo: "api", lane: "queue", label: "queue: audit", changed: false, from: 4 },
    ],
  },
  chainNames: { ch_create: "POST /api/customers" },
  tables: ["customers"],
  queues: ["audit"],
  truncated: false,
  notes: [],
};

const WHOLE_FILE_TEXT = Array.from({ length: 60 }, (_, i) => `// controller line ${i + 1}`).join("\n");

/** Stubs `fetch` for every `./data/*.json` request the Review screen and its panel make, detects the
 * snapshot from the same stub (so `isSnapshot()` is true by the time `createAppRouter` runs), and returns
 * the mock for assertions on what was requested. */
async function enterSnapshot(
  opts: { pr?: number | undefined; repoSlug?: string | undefined; review?: Review; summary?: PrSummary } = {},
): Promise<ReturnType<typeof vi.fn>> {
  const manifest = {
    version: 1,
    codeloom: "0.4.0",
    head: REVIEW.head,
    base: "main",
    builtAt: "2026-11-13T00:00:00.000Z",
    files: [],
    omitted: { mapFolders: [], codeFiles: [] },
    bytes: 0,
    ...("pr" in opts ? { pr: opts.pr } : { pr: 12 }),
    ...("repoSlug" in opts ? { repoSlug: opts.repoSlug } : { repoSlug: "acme/widgets" }),
  };
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "./data/manifest.json") return json(manifest);
    if (url === "./data/overview.json") return json(OVERVIEW);
    if (url === "./data/review.json") return json(opts.review ?? REVIEW);
    if (url === "./data/pr-summary.json" && opts.summary) return json(opts.summary);
    if (url === "./data/files~api~app~controllers~customers_controller.ts.json") {
      return json({ file: "app/controllers/customers_controller.ts", text: WHOLE_FILE_TEXT });
    }
    return json({ error: "not found" }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  const info = await detectSnapshot();
  expect(info).not.toBeNull();
  return fetchMock;
}

/** Resets module-level snapshot state to "not a snapshot" (static.ts: a 404 on the manifest clears it),
 * for the one test that checks live-mode behaviour. */
async function leaveSnapshot(): Promise<void> {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => json({ error: "not found" }, 404)),
  );
  expect(await detectSnapshot()).toBeNull();
}

function renderAt(path: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createAppRouter({ queryClient, history: createMemoryHistory({ initialEntries: [path] }) });
  render(<App router={router} queryClient={queryClient} />);
  return router;
}

// Waits for the h1 (synchronous) and for review.json's data to have landed (the journeys list only
// renders once useReview() resolves) — otherwise a synchronous query right after could run before the
// fetch's promise settles.
async function opened() {
  await screen.findByRole("heading", { level: 1, name: "What this PR touches" });
  return screen.findByRole("list", { name: "Journeys affected" });
}

describe("Review screen", () => {
  it("shows counts for files, functions, journeys, tables and queues", async () => {
    await enterSnapshot();
    renderAt("/review");
    await opened();
    const totals = screen.getByRole("list", { name: "PR totals" });
    const cells = within(totals).getAllByRole("listitem");
    expect(cells[0]).toHaveTextContent("3 files changed");
    // singular below 2, so a substring check against the plural word would hide a regression
    expect(cells[1]).toHaveTextContent("1 function");
    expect(cells[1]).not.toHaveTextContent("functions");
    expect(cells[2]).toHaveTextContent("2 journeys");
    expect(cells[3]).toHaveTextContent("1 table");
    expect(cells[3]).not.toHaveTextContent("tables");
    expect(cells[4]).toHaveTextContent("1 queue");
    expect(cells[4]).not.toHaveTextContent("queues");
  });

  it("lists each affected journey with its changed-stop count and spec pill", async () => {
    await enterSnapshot();
    renderAt("/review");
    await opened();
    const list = screen.getByRole("list", { name: "Journeys affected" });
    const rows = within(list).getAllByRole("listitem");
    expect(within(rows[0]!).getByText("Create customer")).toBeInTheDocument();
    expect(within(rows[0]!).getByText("1 stop changed")).toBeInTheDocument();
    expect(within(rows[0]!).getByText("Spec linked")).toBeInTheDocument();
    expect(within(rows[1]!).getByText("Bulk import customers")).toBeInTheDocument();
    expect(within(rows[1]!).getByText("No spec")).toBeInTheDocument();
  });

  it("selecting a journey shows its lanes, with the changed stop styled data-changed=true", async () => {
    await enterSnapshot();
    renderAt("/review");
    await opened();
    // the first journey is selected by default
    expect(screen.getByRole("button", { name: /^Create customer/ })).toHaveAttribute("aria-pressed", "true");
    const ui = screen.getByRole("region", { name: "UI" });
    expect(within(ui).getByRole("button", { name: "Stop 1: /customers/new" })).toHaveAttribute("data-changed", "false");
    const code = screen.getByRole("region", { name: "Code" });
    const changed = within(code).getByRole("button", { name: "Stop 5: CustomerService.create" });
    expect(changed).toHaveAttribute("data-changed", "true");
    expect(within(code).getByRole("button", { name: "Stop 4: CustomersController.store" })).toHaveAttribute("data-changed", "false");
  });

  it("clicking a changed stop opens the code panel on Change, with +/- lines in insertion/deletion roles and the diff note", async () => {
    await enterSnapshot();
    renderAt("/review");
    await opened();
    await userEvent.click(screen.getByRole("button", { name: "Stop 5: CustomerService.create" }));
    const panel = await screen.findByRole("complementary", { name: "Code panel" });
    expect(within(panel).getByRole("tab", { name: "Change", selected: true })).toBeInTheDocument();
    expect(within(panel).getAllByRole("insertion")).toHaveLength(4);
    expect(within(panel).getAllByRole("deletion")).toHaveLength(1);
    // the note's "+4 −1" is bolded inside the sentence, so the text spans more than one node
    expect(panel.textContent).toContain("+4 −1 lines inside this function. Also on journey Bulk import customers.");
  });

  it("Code now / Code before tabs show the node's after/before text", async () => {
    await enterSnapshot();
    renderAt("/review");
    await opened();
    await userEvent.click(screen.getByRole("button", { name: "Stop 5: CustomerService.create" }));
    const panel = await screen.findByRole("complementary", { name: "Code panel" });
    await userEvent.click(within(panel).getByRole("tab", { name: "Code now" }));
    // syntax highlighting can split a line across several token spans, so check the panel's full text
    expect(panel.textContent).toContain("isValidGstin");
    expect(panel.textContent).not.toContain("Customer.create(input)");
    await userEvent.click(within(panel).getByRole("tab", { name: "Code before" }));
    expect(panel.textContent).toContain("Customer.create(input)");
    expect(panel.textContent).not.toContain("isValidGstin");
  });

  it("an unchanged stop with a file opens on Code now, with no Change or Code before tab", async () => {
    const fetch = await enterSnapshot();
    renderAt("/review");
    await opened();
    await userEvent.click(screen.getByRole("button", { name: "Stop 4: CustomersController.store" }));
    const panel = await screen.findByRole("complementary", { name: "Code panel" });
    expect(within(panel).getByRole("tab", { name: "Code now", selected: true })).toBeInTheDocument();
    expect(within(panel).queryByRole("tab", { name: "Change" })).toBeNull();
    expect(within(panel).queryByRole("tab", { name: "Code before" })).toBeNull();
    await waitFor(() => expect(panel.textContent).toContain("// controller line 1"));
    expect(fetch.mock.calls.map((c) => String(c[0]))).toContain("./data/files~api~app~controllers~customers_controller.ts.json");
  });

  it('"Comment on GitHub" links to the PR\'s Files changed tab, hashed from the repo-relative path', async () => {
    await enterSnapshot({ pr: 12, repoSlug: "acme/widgets" });
    renderAt("/review");
    await opened();
    await userEvent.click(screen.getByRole("button", { name: "Stop 5: CustomerService.create" }));
    const panel = await screen.findByRole("complementary", { name: "Code panel" });
    const hex = createHash("sha256").update("api/app/services/customer_service.ts").digest("hex");
    const link = await within(panel).findByRole("link", { name: "Comment on GitHub ↗" });
    expect(link).toHaveAttribute("href", `https://github.com/acme/widgets/pull/12/files#diff-${hex}`);
  });

  it("hides the GitHub link when the snapshot carries no pr or repoSlug", async () => {
    await enterSnapshot({ pr: undefined, repoSlug: undefined });
    renderAt("/review");
    await opened();
    await userEvent.click(screen.getByRole("button", { name: "Stop 5: CustomerService.create" }));
    const panel = await screen.findByRole("complementary", { name: "Code panel" });
    await waitFor(() => expect(within(panel).getAllByRole("insertion")).toHaveLength(4));
    expect(within(panel).queryByRole("link", { name: /Comment on GitHub/ })).toBeNull();
  });

  it("lists changed files with +/- counts and marks the one not on any mapped chain", async () => {
    await enterSnapshot();
    renderAt("/review");
    await opened();
    const files = screen.getByRole("list", { name: "Files changed" });
    const items = within(files).getAllByRole("listitem");
    expect(items[0]).toHaveTextContent("app/services/customer_service.ts +18 −3");
    expect(items[1]).toHaveTextContent("lib/gst.ts +41");
    expect(items[1]).toHaveTextContent("not on any mapped chain");
    expect(items[2]).toHaveTextContent("components/CustomerForm.tsx +6 −1");
    expect(items[2]).not.toHaveTextContent("not on any mapped chain");
  });

  it("final review I5: each journey row links to its Journey screen", async () => {
    await enterSnapshot();
    renderAt("/review");
    await opened();
    const list = screen.getByRole("list", { name: "Journeys affected" });
    const rows = within(list).getAllByRole("listitem");
    expect(within(rows[0]!).getByRole("link", { name: "Open journey Create customer" })).toHaveAttribute("href", "/journeys/j_create");
    expect(within(rows[1]!).getByRole("link", { name: "Open journey Bulk import customers" })).toHaveAttribute("href", "/journeys/j_bulk");
  });

  describe("final review I4: no journeys named — affected chains stand in for them", () => {
    const CHAINS_ONLY: Review = { ...REVIEW, journeys: [], nodes: [{ ...CREATE_NODE, journeys: [] }] };

    it("lists each affected chain by name with its changed-stop count, selected by default with its lanes", async () => {
      await enterSnapshot({ review: CHAINS_ONLY });
      renderAt("/review");
      const list = await screen.findByRole("list", { name: "Chains affected" });
      expect(screen.queryByRole("list", { name: "Journeys affected" })).toBeNull();
      const rows = within(list).getAllByRole("listitem");
      expect(rows).toHaveLength(1);
      expect(within(rows[0]!).getByText("POST /api/customers")).toBeInTheDocument();
      expect(within(rows[0]!).getByText("1 stop changed")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /^POST \/api\/customers/ })).toHaveAttribute("aria-pressed", "true");
      const code = screen.getByRole("region", { name: "Code" });
      expect(within(code).getByRole("button", { name: "Stop 5: CustomerService.create" })).toHaveAttribute("data-changed", "true");
      expect(within(rows[0]!).getByRole("link", { name: "Open chain POST /api/customers" })).toHaveAttribute("href", "/journeys/ch_create");
    });

    it("clicking a changed stop shows its diff in the same code panel", async () => {
      await enterSnapshot({ review: CHAINS_ONLY });
      renderAt("/review");
      await screen.findByRole("list", { name: "Chains affected" });
      await userEvent.click(screen.getByRole("button", { name: "Stop 5: CustomerService.create" }));
      const panel = await screen.findByRole("complementary", { name: "Code panel" });
      expect(within(panel).getByRole("tab", { name: "Change", selected: true })).toBeInTheDocument();
      expect(within(panel).getAllByRole("insertion")).toHaveLength(4);
      expect(panel.textContent).toContain("+4 −1 lines inside this function.");
      expect(panel.textContent).not.toContain("Also on journey");
    });

    it("with no chains either, says nothing on a chain was touched", async () => {
      await enterSnapshot({ review: { ...CHAINS_ONLY, chains: [], chainStops: {}, chainNames: {} } });
      renderAt("/review");
      expect(await screen.findByText("No journeys or chains touched by this PR.")).toBeInTheDocument();
    });
  });

  it("outside a snapshot, visiting /review redirects to Home", async () => {
    await leaveSnapshot();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), "http://127.0.0.1");
        if (url.pathname === "/api/overview") {
          return json({ ...OVERVIEW, repos: [] });
        }
        if (url.pathname === "/api/journeys") return json({ journeys: [], unnamedChains: [] });
        return json({ error: "not found" }, 404);
      }),
    );
    renderAt("/review");
    expect(await screen.findByTestId("screen-home")).toBeInTheDocument();
    expect(screen.queryByTestId("screen-review")).not.toBeInTheDocument();
  });

  describe("the PR summary at the top (data/pr-summary.json)", () => {
    const NO_MORE = { whereItMatters: 0, writes: 0, readsOnly: 0, beforeDeploying: 0, beforeDeployingAdded: 0, codeToCheck: 0, codeToCheckAdded: 0 };
    const GST_REF = "api::function:lib/gst.ts:isValidGstin";
    const GST_NODE: ReviewNodeChange = {
      ref: GST_REF,
      repo: "api",
      file: "lib/gst.ts",
      symbol: "isValidGstin",
      before: null,
      after: { start: 1, end: 3, text: "export function isValidGstin(v: string) {\n  return /^[0-9A-Z]{15}$/.test(v);\n}" },
      hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 3, lines: ["+export function isValidGstin(v: string) {", "+  return /^[0-9A-Z]{15}$/.test(v);", "+}"] }],
      added: 3,
      removed: 0,
      journeys: [],
    };
    const CHECKED: PrSummary = {
      version: 1,
      status: "checked",
      head: REVIEW.head,
      base: REVIEW.base,
      repoId: "api",
      checkedAt: "2026-11-16T10:00:00.000Z",
      whatItDoes: "Creating a customer now checks the GST number before saving.",
      whereItMatters: [{ name: "/customers/new", why: "the new-customer form" }],
      writes: [
        { name: "customers", detected: true, notes: ["one new row"] },
        { name: "audit", detected: false, notes: [] },
      ],
      readsOnly: ["gst_rates"],
      beforeDeploying: [
        { file: "api/database/migrations/1_add_gstin.ts", kind: "migration", detected: true, notes: ["run it before the deploy"] },
        { detected: false, notes: ["set GST_API_KEY"] },
      ],
      codeToCheck: [
        { name: "CustomerService.create", detected: true, change: "changed", added: 4, removed: 1, file: "api/app/services/customer_service.ts", ref: CREATE_REF, notes: ["the new GST check"] },
        { name: "isValidGstin", detected: true, change: "new", added: 3, removed: 0, file: "api/lib/gst.ts", ref: GST_REF, notes: [] },
        { name: "CustomersController.store", detected: false, notes: ["passes the GST number through"] },
      ],
      notes: ["The docs change is only wording."],
      more: NO_MORE,
    };
    const DRAFT: PrSummary = {
      version: 1,
      status: "draft",
      head: REVIEW.head,
      base: REVIEW.base,
      repoId: "api",
      whereItMatters: [{ name: "POST /api/customers", kind: "route", journey: "Create customer", repo: "api" }],
      writes: [{ name: "customers", detected: true, notes: [] }],
      readsOnly: [],
      beforeDeploying: [],
      codeToCheck: [{ name: "CustomerService.create", detected: true, change: "changed", added: 4, removed: 1, file: "api/app/services/customer_service.ts", ref: CREATE_REF, notes: [] }],
      more: { ...NO_MORE, codeToCheck: 2 },
    };
    const WITH_GST: Review = { ...REVIEW, nodes: [CREATE_NODE, GST_NODE] };

    it("checked: the status line, What it does, Where it matters, writes, Before deploying, Code to check and Notes", async () => {
      await enterSnapshot({ review: WITH_GST, summary: CHECKED });
      renderAt("/review");
      const summary = await screen.findByRole("region", { name: "What this PR does" });
      expect(within(summary).getByText("Checked by Claude 2026-11-16")).toBeInTheDocument();
      expect(within(summary).getByText("Creating a customer now checks the GST number before saving.")).toBeInTheDocument();
      expect(within(summary).getByRole("list", { name: "Where it matters" })).toHaveTextContent("/customers/new — the new-customer form");
      const writes = within(summary).getByRole("list", { name: "What it writes" });
      expect(within(writes).getAllByRole("listitem")[0]).toHaveTextContent("customers Claude: one new row");
      expect(within(writes).getAllByRole("listitem")[1]).toHaveTextContent("audit added by Claude");
      expect(summary).toHaveTextContent("Reads only: gst_rates");
      const deploy = within(summary).getByRole("note", { name: "Before deploying" });
      expect(deploy).toHaveTextContent("Migration: api/database/migrations/1_add_gstin.ts");
      expect(deploy).toHaveTextContent("Claude: run it before the deploy");
      expect(deploy).toHaveTextContent("set GST_API_KEY");
      const code = within(summary).getByRole("list", { name: "Code to check" });
      const items = within(code).getAllByRole("listitem");
      expect(items[0]).toHaveTextContent("CustomerService.create");
      expect(items[0]).toHaveTextContent("changed, +4 −1");
      expect(items[0]).toHaveTextContent("Claude: the new GST check");
      // a function Claude added has no diff here: text, not a button
      expect(items[2]).toHaveTextContent("CustomersController.store");
      expect(within(items[2]!).queryByRole("button")).toBeNull();
      expect(within(summary).getByText("The docs change is only wording.")).toBeInTheDocument();
    });

    it("sits above the counts, journeys and files", async () => {
      await enterSnapshot({ summary: CHECKED });
      renderAt("/review");
      const summary = await screen.findByRole("region", { name: "What this PR does" });
      const totals = screen.getByRole("list", { name: "PR totals" });
      expect(summary.compareDocumentPosition(totals) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it("draft: says it is not checked and how to have Claude explain it; +N more", async () => {
      await enterSnapshot({ summary: DRAFT });
      renderAt("/review");
      const summary = await screen.findByRole("region", { name: "What this PR does" });
      expect(summary).toHaveTextContent("Draft by codeloom — not checked. Run codeloom pr --check to let Claude explain this PR.");
      expect(summary).not.toHaveTextContent("Checked by Claude");
      expect(within(summary).getByRole("list", { name: "Where it matters" })).toHaveTextContent("Create customer — route POST /api/customers");
      expect(within(summary).getByRole("list", { name: "Code to check" })).toHaveTextContent("+2 more");
      expect(within(summary).queryByRole("note", { name: "Before deploying" })).toBeNull();
    });

    it("writes other services make further along are on a line of their own (0.6)", async () => {
      await enterSnapshot({ summary: { ...DRAFT, furtherAlong: [{ repo: "billing", names: ["invoice.created", "invoices"] }] } });
      renderAt("/review");
      const summary = await screen.findByRole("region", { name: "What this PR does" });
      expect(within(summary).getByRole("list", { name: "What it writes" })).toHaveTextContent("customers");
      expect(summary).toHaveTextContent("Further along (other services): billing: invoice.created, invoices");
    });

    it("a Code to check function opens its diff in the code panel", async () => {
      await enterSnapshot({ review: WITH_GST, summary: CHECKED });
      renderAt("/review");
      const summary = await screen.findByRole("region", { name: "What this PR does" });
      await userEvent.click(within(summary).getByRole("button", { name: /^CustomerService\.create/ }));
      const panel = await screen.findByRole("complementary", { name: "Code panel" });
      expect(within(panel).getByRole("tab", { name: "Change", selected: true })).toBeInTheDocument();
      expect(within(panel).getAllByRole("insertion")).toHaveLength(4);
      // the stop on the selected journey's lanes is selected too
      expect(screen.getByRole("button", { name: "Stop 5: CustomerService.create" })).toHaveAttribute("aria-pressed", "true");
    });

    it("a changed function on no chain still opens its diff", async () => {
      await enterSnapshot({ review: WITH_GST, summary: CHECKED });
      renderAt("/review");
      const summary = await screen.findByRole("region", { name: "What this PR does" });
      await userEvent.click(within(summary).getByRole("button", { name: /^isValidGstin/ }));
      const panel = await screen.findByRole("complementary", { name: "Code panel" });
      expect(within(panel).getByRole("heading", { level: 2 })).toHaveTextContent("isValidGstin");
      expect(within(panel).getByRole("tab", { name: "Change", selected: true })).toBeInTheDocument();
      expect(within(panel).getAllByRole("insertion")).toHaveLength(3);
    });

    it("renders everything as text: markup and markdown in Claude's words stay plain text", async () => {
      const evil = '<img src=x onerror="alert(1)"> **bold** [link](javascript:alert(1))';
      await enterSnapshot({ summary: { ...CHECKED, whatItDoes: evil, notes: [evil] } });
      renderAt("/review");
      const summary = await screen.findByRole("region", { name: "What this PR does" });
      expect(summary.querySelector("img")).toBeNull();
      expect(summary.querySelector("a")).toBeNull();
      expect(summary.querySelector("strong")).toBeNull();
      expect(summary.textContent).toContain('<img src=x onerror="alert(1)"> **bold** [link](javascript:alert(1))');
    });

    describe("journeys (0.7)", () => {
      const st = (j: string, n: number, p: Partial<SummaryJourneyStop>): SummaryJourneyStop => ({
        id: `${j}#${n}`, repo: "api", file: "app/x.ts", line: n, fn: `Step${n}`, kind: "function", note: "runs here", mark: null, guess: false, ref: `api::x${n}`, ...p,
      });
      const NEW_J: SummaryJourney = {
        id: "ch_000000000001", name: "POST /api/invoices", isNew: true, repoSpan: ["api"],
        stops: [
          st("ch_000000000001", 1, { fn: "POST /api/invoices", kind: "route", file: "start/routes.ts", line: 9, mark: "new", note: "POST /api/invoices goes to InvoicesController.store" }),
          st("ch_000000000001", 2, { fn: "InvoicesController.store", kind: "handler", mark: "new", note: "writes invoices (insert)" }),
        ],
      };
      const CHANGED_J: SummaryJourney = {
        id: "ch_000000000002", name: "/customers/new", isNew: false, repoSpan: ["web", "api"], claudeName: "Saves a customer",
        stops: [
          st("ch_000000000002", 1, { repo: "web", fn: "NewCustomerPage", kind: "page", file: "app/customers/new/page.tsx", line: 1, note: "opens /customers/new" }),
          st("ch_000000000002", 2, { repo: "web", fn: "useCreateCustomer", folded: true }),
          st("ch_000000000002", 3, { fn: "POST /api/customers", folded: true }),
          st("ch_000000000002", 4, { fn: "CustomersController.store", folded: true, skipped: 2 }),
          st("ch_000000000002", 5, { fn: "CustomerService.create", file: "app/services/customer_service.ts", line: 22, mark: "changed", ref: CREATE_REF, note: "writes customers (insert)", claudeNote: "checks the GST number first", guess: true }),
          st("ch_000000000002", 6, { fn: "customers", kind: "db", note: "writes customers (insert)" }),
        ],
      };
      const WITH_JOURNEYS: PrSummary = { ...CHECKED, journeys: [NEW_J, CHANGED_J], more: { ...NO_MORE, journeys: 3 } };

      it("New journeys, then Changed journeys, in place of Where it matters; +N more", async () => {
        await enterSnapshot({ summary: WITH_JOURNEYS });
        renderAt("/review");
        const summary = await screen.findByRole("region", { name: "What this PR does" });
        expect(within(summary).queryByRole("list", { name: "Where it matters" })).toBeNull();
        const fresh = within(summary).getByRole("list", { name: "New journeys" });
        const changed = within(summary).getByRole("list", { name: "Changed journeys" });
        expect(fresh.compareDocumentPosition(changed) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(within(fresh).getByRole("heading", { level: 4 })).toHaveTextContent("POST /api/invoices");
        const stops = within(fresh).getByRole("list", { name: "Stops of POST /api/invoices" });
        expect(within(stops).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual([
          "Stop 1: POST /api/invoices (new)", "Stop 2: InvoicesController.store (new)",
        ]);
        expect(stops).toHaveTextContent("start/routes.ts:9");
        expect(stops).toHaveTextContent("POST /api/invoices goes to InvoicesController.store");
        // one repo: no repo tag
        expect(stops).not.toHaveTextContent("api start/routes.ts");
        expect(summary).toHaveTextContent("+3 more journeys");
      });

      it("Claude's name and notes are marked as Claude's; several repos get a repo tag; a guess is marked", async () => {
        await enterSnapshot({ summary: WITH_JOURNEYS });
        renderAt("/review");
        const summary = await screen.findByRole("region", { name: "What this PR does" });
        const changed = within(summary).getByRole("list", { name: "Changed journeys" });
        expect(within(changed).getByRole("heading", { level: 4 })).toHaveTextContent("Saves a customer");
        expect(changed).toHaveTextContent("named by Claude·/customers/new");
        const stops = within(changed).getByRole("list", { name: "Stops of Saves a customer" });
        expect(stops).toHaveTextContent("webapp/customers/new/page.tsx:1");
        const svc = within(stops).getByRole("button", { name: "Stop 5: CustomerService.create (changed) (guess)" });
        expect(svc).toHaveTextContent("Claude: checks the GST number first");
        expect(svc).toHaveTextContent("guess");
      });

      it("an unchanged run folds behind N unchanged steps and expands", async () => {
        await enterSnapshot({ summary: WITH_JOURNEYS });
        renderAt("/review");
        const summary = await screen.findByRole("region", { name: "What this PR does" });
        const stops = within(summary).getByRole("list", { name: "Stops of Saves a customer" });
        expect(within(stops).queryByRole("button", { name: /^Stop 3:/ })).toBeNull();
        const fold = within(stops).getByRole("button", { name: /5 unchanged steps/ });
        expect(fold).toHaveTextContent("(2–4)");
        await userEvent.click(fold);
        expect(within(stops).getByRole("button", { name: "Stop 3: POST /api/customers" })).toBeInTheDocument();
        expect(stops).toHaveTextContent("2 steps not shown");
        expect(within(stops).queryByRole("button", { name: /unchanged steps/ })).toBeNull();
      });

      it("clicking a stop opens its function's diff in the code panel", async () => {
        await enterSnapshot({ review: WITH_GST, summary: WITH_JOURNEYS });
        renderAt("/review");
        const summary = await screen.findByRole("region", { name: "What this PR does" });
        await userEvent.click(within(summary).getByRole("button", { name: /^Stop 5: CustomerService\.create/ }));
        const panel = await screen.findByRole("complementary", { name: "Code panel" });
        expect(within(panel).getByRole("tab", { name: "Change", selected: true })).toBeInTheDocument();
        expect(within(panel).getAllByRole("insertion")).toHaveLength(4);
      });

      it("a stop opens on its own journey's chain when the page lists several that reach it", async () => {
        // Two unnamed chains reach CustomerService.create; the journey is the second one's.
        const TWO: Review = {
          ...WITH_GST, journeys: [], chains: ["ch_000000000001", "ch_000000000002"],
          chainStops: { ch_000000000001: REVIEW.chainStops.ch_create!, ch_000000000002: REVIEW.chainStops.ch_create! },
          chainNames: { ch_000000000001: "GET /api/first", ch_000000000002: "POST /api/second" },
        };
        await enterSnapshot({ review: TWO, summary: WITH_JOURNEYS });
        renderAt("/review");
        const summary = await screen.findByRole("region", { name: "What this PR does" });
        await screen.findByRole("list", { name: "Chains affected" });
        expect(screen.getByRole("button", { name: /^GET \/api\/first/ })).toHaveAttribute("aria-pressed", "true");
        await userEvent.click(within(summary).getByRole("button", { name: /^Stop 5: CustomerService\.create/ }));
        expect(screen.getByRole("button", { name: /^POST \/api\/second/ })).toHaveAttribute("aria-pressed", "true");
        expect(await screen.findByRole("complementary", { name: "Code panel" })).toBeInTheDocument();
      });

      it("renders journey text as text", async () => {
        const evil = '<img src=x onerror="alert(1)"> **bold**';
        await enterSnapshot({ summary: { ...WITH_JOURNEYS, journeys: [{ ...NEW_J, claudeName: evil, stops: NEW_J.stops.map((x) => ({ ...x, claudeNote: evil, fn: evil })) }] } });
        renderAt("/review");
        const summary = await screen.findByRole("region", { name: "What this PR does" });
        expect(summary.querySelector("img")).toBeNull();
        expect(summary.textContent).toContain(evil);
      });
    });

    it("no pr-summary.json (an older snapshot): no summary, the screen works as before", async () => {
      await enterSnapshot();
      renderAt("/review");
      await opened();
      expect(screen.queryByRole("region", { name: "What this PR does" })).toBeNull();
      expect(screen.getByRole("list", { name: "PR totals" })).toBeInTheDocument();
    });
  });
});
