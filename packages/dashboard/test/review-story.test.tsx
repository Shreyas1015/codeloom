import { QueryClient } from "@tanstack/react-query";
import { createMemoryHistory } from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { App } from "@/App";
import { detectSnapshot } from "@/api/static";
import type { Overview, PrStory, PrSummary, StoryApi } from "@/api/types";
import { createAppRouter } from "@/router";
import { prettyExample, withRequestLine } from "@/screens/review/story/parts";
import { nameplate } from "@/screens/review/story/StoryPage";
import { DRAFT_STORY, HEAD, REMIND, REVIEW, SHOW, STORY, summaryWith, UPDATE } from "./fixtures/story";

// 0.7 story design §1: the This PR page as four tabs (Overview, APIs, Database, Before deploying) from
// data/pr-summary.json's `story`, with code in a right-hand drawer.

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const OVERVIEW: Overview = {
  name: "demo-shop",
  repos: [{ id: "demo-api", path: "demo-api", role: "api", files: 10, nodes: 5, edges: 0, pages: 0, routes: 5, calls: 0, tables: 2, queues: 1 }],
  chains: { total: 0, complete: 0, byConfidence: { exact: 0, param: 0, guess: 0 } },
  journeys: { total: 0, orphaned: 0 },
  unnamedChains: 0,
  indexStatus: { repos: [] },
  mcpConnected: true,
};

const AUTH_FILE = Array.from({ length: 30 }, (_, i) => `// auth line ${i + 1}`).join("\n");

async function enter(summary: PrSummary | undefined): Promise<ReturnType<typeof vi.fn>> {
  const manifest = {
    version: 1,
    codeloom: "0.7.0",
    head: HEAD,
    base: "main",
    builtAt: "2026-12-09T00:00:00.000Z",
    files: [],
    omitted: { mapFolders: [], codeFiles: [] },
    bytes: 0,
    pr: 42,
    repoSlug: "demo/shop",
  };
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "./data/manifest.json") return json(manifest);
    if (url === "./data/overview.json") return json(OVERVIEW);
    if (url === "./data/review.json") return json(REVIEW);
    if (url === "./data/pr-summary.json" && summary) return json(summary);
    if (url === "./data/files~demo-api~app~middleware~auth.ts.json") return json({ file: "app/middleware/auth.ts", text: AUTH_FILE });
    return json({ error: "not found" }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  expect(await detectSnapshot()).not.toBeNull();
  return fetchMock;
}

function renderAt(path: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createAppRouter({ queryClient, history: createMemoryHistory({ initialEntries: [path] }) });
  render(<App router={router} queryClient={queryClient} />);
  return router;
}

const tabs = () => screen.findByRole("tablist", { name: "This PR" });
const panel = () => screen.getByRole("tabpanel");

async function open(story: PrStory = STORY, path = "/review", extra: Partial<PrSummary> = {}) {
  await enter(summaryWith(story, extra));
  const router = renderAt(path);
  await tabs();
  return router;
}

describe("This PR story page: the tabs", () => {
  it("opens on Overview with four tabs; APIs and Database carry their counts", async () => {
    await open();
    const list = await tabs();
    const names = within(list).getAllByRole("tab").map((t) => t.textContent);
    expect(names).toEqual(["Overview", "APIs 5", "Database 1", "Before deploying"]);
    expect(within(list).getByRole("tab", { name: "Overview" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("PR #42");
  });

  it("the tab and the open API live in the URL", async () => {
    const router = await open(STORY, "/review?tab=apis&api=put-invoices-id");
    expect(screen.getByRole("tab", { name: /^APIs/ })).toHaveAttribute("aria-selected", "true");
    expect(within(panel()).getByRole("heading", { level: 2, name: "Saves one invoice" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: "Database 1" }));
    await waitFor(() => expect(router.state.location.search).toEqual({ tab: "database", api: "put-invoices-id" }));
  });

  it("arrow keys move between tabs (keyboard)", async () => {
    const router = await open();
    screen.getByRole("tab", { name: "Overview" }).focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: /^APIs/ })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: /^APIs/ })).toHaveFocus();
    await userEvent.keyboard("{End}");
    expect(screen.getByRole("tab", { name: "Before deploying" })).toHaveFocus();
    await userEvent.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "Overview" })).toHaveFocus();
    await waitFor(() => expect(router.state.location.search).toEqual({}));
  });

  it("an older snapshot without a story keeps the old page", async () => {
    await enter(summaryWith(STORY, { story: undefined }));
    renderAt("/review");
    expect(await screen.findByRole("heading", { level: 1, name: "What this PR touches" })).toBeInTheDocument();
    expect(screen.queryByRole("tablist", { name: "This PR" })).toBeNull();
  });

  it("the counts, code to check and files stay reachable under For reviewers", async () => {
    await open();
    const more = screen.getByRole("group", { name: "For reviewers" });
    await userEvent.click(within(more).getByText("For reviewers"));
    expect(within(more).getByRole("list", { name: "PR totals" })).toBeInTheDocument();
    expect(within(more).getByRole("list", { name: "Code to check" })).toHaveTextContent("InvoicesController.update");
    expect(within(more).getByRole("list", { name: "Files changed" })).toHaveTextContent("app/services/invoice_service.ts +12");
  });
});

describe("Overview", () => {
  it("checked: the problem with its source, what this PR does, and the numbered journey", async () => {
    await open();
    const problem = screen.getByRole("region", { name: "The problem" });
    expect(problem).toHaveTextContent("Billing kept invoice totals in a shared sheet.");
    expect(problem).toHaveTextContent("From docs/invoices.md — Why");
    const does = screen.getByRole("region", { name: "What this PR does" });
    expect(within(does).getAllByRole("listitem").map((li) => li.textContent)).toEqual(STORY.does);
    const steps = within(screen.getByRole("list", { name: "The journey" })).getAllByRole("listitem", { name: /^Step/ });
    expect(steps).toHaveLength(4);
    expect(steps[1]).toHaveTextContent("Asha from Billing");
    expect(within(steps[1]!).getByRole("heading", { level: 3 })).toHaveTextContent("Changes an invoice's total");
    expect(steps[1]).toHaveTextContent("Before this PR: the last person to save won.");
    expect(steps[0]).not.toHaveTextContent("Before this PR");
    // a step the server does on its own: the hollow dashed roundel
    expect(steps[3]).toHaveAttribute("data-auto", "true");
    expect(steps[0]).toHaveAttribute("data-auto", "false");
    expect(screen.queryByText(/Not checked by Claude yet/)).toBeNull();
  });

  it("How it works opens that API on the APIs tab", async () => {
    const router = await open();
    const steps = within(screen.getByRole("list", { name: "The journey" })).getAllByRole("listitem", { name: /^Step/ });
    await userEvent.click(within(steps[0]!).getByRole("button", { name: "How it works: Shows one invoice" }));
    expect(screen.getByRole("tab", { name: /^APIs/ })).toHaveAttribute("aria-selected", "true");
    expect(within(panel()).getByRole("heading", { level: 2, name: "Shows one invoice" })).toBeInTheDocument();
    await waitFor(() => expect(router.state.location.search).toEqual({ tab: "apis", api: "get-invoices-id" }));
  });

  it("no problem source: says so instead of inventing one", async () => {
    await open({ ...STORY, problem: undefined });
    expect(screen.getByRole("region", { name: "The problem" })).toHaveTextContent("No problem statement found — add one to the PR description");
  });

  it("without Claude: facts only, the check command, and the new APIs and tables", async () => {
    await open(DRAFT_STORY);
    const ov = panel();
    expect(ov).toHaveTextContent("Not checked by Claude yet — run codeloom pr --check");
    expect(within(ov).getByRole("code")).toHaveTextContent("codeloom pr --check");
    const apis = within(ov).getByRole("list", { name: "New APIs" });
    // PUT /api/invoices/:id is changed, not new
    expect(within(apis).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "GET/api/invoices",
      "GET/api/invoices/:id",
      "POST/api/orders/:id/remind",
      "QUEUEinvoice.paid",
    ]);
    expect(within(within(ov).getByRole("list", { name: "New tables" })).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["invoices"]);
    expect(screen.queryByRole("list", { name: "The journey" })).toBeNull();
    expect(screen.queryByText(/No problem statement found/)).toBeNull();
  });

  it("renders Claude's words as text, never markup", async () => {
    const evil = '<img src=x onerror="alert(1)"> **bold**';
    await open({ ...STORY, does: [evil], journey: STORY.journey!.map((s) => ({ ...s, happens: evil })) });
    expect(panel().querySelector("img")).toBeNull();
    expect(panel().querySelector("strong")).toBeNull();
    expect(panel().textContent).toContain(evil);
  });
});

describe("APIs", () => {
  it("the index groups every API with its title and method pill; the first is open", async () => {
    await open(STORY, "/review?tab=apis");
    const index = screen.getByRole("navigation", { name: "APIs" });
    const group = within(index).getByRole("list", { name: "Opening the invoices screen" });
    expect(index).toHaveTextContent("The screen calls these 2, in order.");
    const rows = within(group).getAllByRole("button");
    expect(rows[0]).toHaveTextContent("Lists a customer's invoices");
    expect(rows[0]).toHaveTextContent("GET/api/invoices");
    expect(rows[0]).toHaveAttribute("aria-current", "true");
    expect(within(index).getByRole("button", { name: /Marks an invoice paid/ })).toHaveTextContent("QUEUEinvoice.paid");
    expect(within(panel()).getByRole("heading", { level: 2, name: "Lists a customer's invoices" })).toBeInTheDocument();
  });

  it("one API top to bottom: who calls it, you send, the steps, the database, the reply and the errors", async () => {
    await open(STORY, "/review?tab=apis&api=put-invoices-id");
    const detail = screen.getByRole("article", { name: "Saves one invoice" });
    expect(detail).toHaveTextContent("Changing an invoice");
    expect(detail).toHaveTextContent("PUT/api/invoices/:id");
    expect(detail).toHaveTextContent("Who calls it: Asha edits the invoice form and clicks Save.");

    const send = within(detail).getByRole("region", { name: "You send" });
    expect(send.querySelector("pre")).toHaveTextContent('"total": 99999');
    expect(send).toHaveTextContent("version = the version Asha loaded.");
    expect(send).toHaveTextContent("Made-up data.");

    const steps = within(within(detail).getByRole("region", { name: "What happens, step by step" })).getAllByRole("listitem");
    expect(steps).toHaveLength(4);
    // the checks every route shares: one grey step, first, with no number
    expect(steps[0]).toHaveAttribute("data-shared", "true");
    expect(steps[0]).toHaveTextContent("Sign-in checks, the same for every call");
    expect(within(steps[0]!).getAllByRole("button").map((b) => b.textContent)).toEqual(["auth.ts:12", "api_key.ts:8"]);
    expect(steps[2]).toHaveTextContent("Works out the total itself instead of trusting the form.");
    expect(steps[2]).toHaveTextContent("total 99999 → 80000");
    expect(within(steps[2]!).getByRole("button", { name: "invoice_service.ts:11" })).toHaveAttribute("title", "demo-api/app/services/invoice_service.ts:11");

    const db = within(detail).getByRole("region", { name: "Database" });
    const invoices = within(db).getByRole("table", { name: "invoices update" });
    expect(within(invoices).getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["Field", "Example", "What it means"]);
    expect(within(invoices).getAllByRole("row")[1]).toHaveTextContent("total_cbigint8000000Total: 80,000.00");
    // a field whose name could not be checked against the table's (unknown) columns: a quiet mark
    const customers = within(db).getByRole("table", { name: "customers read" });
    expect(within(customers).getAllByRole("row")[1]).toHaveTextContent("credit_limit_cnot checked");
    expect(within(invoices).queryByText("not checked")).toBeNull();

    const back = within(detail).getByRole("region", { name: "You get back" });
    expect(back.querySelector("pre")).toHaveTextContent('"version": 4');
    const errors = within(back).getByRole("table", { name: "If it goes wrong" });
    expect(within(errors).getAllByRole("row").map((r) => r.textContent)).toEqual(["409 INVOICE_STALESomeone saved it after Asha opened it. Reload.", "404No such invoice."]);
  });

  it("an API with no tables says so; a reply in words shows as words", async () => {
    await open(STORY, `/review?tab=apis&api=${REMIND.id}`);
    const detail = screen.getByRole("article", { name: "Sends an order reminder" });
    expect(within(detail).getByRole("region", { name: "Database" })).toHaveTextContent("This API reads and writes no table.");
    expect(within(detail).getByRole("region", { name: "You get back" })).toHaveTextContent("Nothing comes back. The customer gets an email.");
    expect(within(detail).queryByRole("region", { name: "You send" })).toBeNull();
  });

  it("Previous / Next walk the APIs in index order, and the URL follows", async () => {
    const router = await open(STORY, "/review?tab=apis");
    expect(screen.getByRole("button", { name: "Previous API" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Next API" }));
    expect(screen.getByRole("article", { name: "Shows one invoice" })).toHaveTextContent("call 2 of 2");
    await waitFor(() => expect(router.state.location.search).toEqual({ tab: "apis", api: "get-invoices-id" }));
    await userEvent.click(screen.getByRole("button", { name: "Next API" }));
    await userEvent.click(screen.getByRole("button", { name: "Next API" }));
    await userEvent.click(screen.getByRole("button", { name: "Next API" }));
    expect(screen.getByRole("article", { name: /Marks an invoice paid/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next API" })).toBeDisabled();
    // keyboard: the buttons are reachable and work with Enter
    screen.getByRole("button", { name: "Previous API" }).focus();
    await userEvent.keyboard("{Enter}");
    expect(screen.getByRole("article", { name: "Sends an order reminder" })).toBeInTheDocument();
  });

  it("an unknown api id in the URL falls back to the first API", async () => {
    await open(STORY, "/review?tab=apis&api=nope");
    expect(screen.getByRole("article", { name: "Lists a customer's invoices" })).toBeInTheDocument();
  });

  it("many APIs: the index ends with +N more", async () => {
    await open(STORY, "/review?tab=apis", { more: { ...summaryWith(STORY).more, apis: 7 } });
    expect(screen.getByRole("navigation", { name: "APIs" })).toHaveTextContent("+7 more");
  });

  it("an API in no group still appears in the index", async () => {
    await open({ ...STORY, groups: STORY.groups.slice(0, 2) }, "/review?tab=apis");
    const other = within(screen.getByRole("navigation", { name: "APIs" })).getByRole("list", { name: "Other" });
    expect(within(other).getAllByRole("button")).toHaveLength(2);
  });

  it("without Claude: steps are the stops with codeloom's notes; tables show the columns touched, with types", async () => {
    await open(DRAFT_STORY, `/review?tab=apis&api=${UPDATE.id}`);
    const detail = screen.getByRole("article", { name: "PUT /api/invoices/:id" });
    // the title is the route itself: shown once, in the index and on the page
    const on = screen.getByRole("navigation", { name: "APIs" }).querySelector("[aria-current='true']");
    expect(on?.textContent).toBe("PUT/api/invoices/:id");
    expect(within(detail).getByRole("heading", { level: 2 }).nextElementSibling?.textContent).not.toBe("PUT/api/invoices/:id");
    expect(within(detail).queryByRole("region", { name: "You send" })).toBeNull();
    expect(detail).toHaveTextContent("runs InvoiceService.total");
    const invoices = within(detail).getByRole("table", { name: "invoices update" });
    expect(within(invoices).getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["Field", "Type"]);
    expect(within(invoices).getAllByRole("row")[1]).toHaveTextContent("total_cbigint");
    expect(within(detail).getByRole("table", { name: "If it goes wrong" })).toHaveTextContent("409 INVOICE_STALE");
  });
});

describe("Database", () => {
  it("one card per table: about, the APIs that use it, and what each field means", async () => {
    await open(STORY, "/review?tab=database");
    expect(panel()).toHaveTextContent("Money columns ending in _c are cents: 8000000 = 80,000.00.");
    const card = screen.getByRole("region", { name: "invoices" });
    expect(card).toHaveTextContent("new");
    expect(card).toHaveTextContent("One row per invoice sent to a customer.");
    const rows = within(within(card).getByRole("table")).getAllByRole("row");
    expect(rows[0]).toHaveTextContent("FieldWhat it means");
    expect(rows[4]).toHaveTextContent("balance_cbigint · generatedStill to pay. The database works it out");
    expect(within(card).getAllByRole("button", { name: /^Used by:/ })).toHaveLength(4);
  });

  it("columns unknown: says so rather than guessing", async () => {
    await open(STORY, "/review?tab=database");
    const card = screen.getByRole("region", { name: "customers" });
    expect(card).toHaveTextContent("Columns unknown: codeloom could not read this table's definition.");
    expect(within(card).queryByRole("table")).toBeNull();
  });

  it("a used-by link opens that API", async () => {
    await open(STORY, "/review?tab=database");
    const card = screen.getByRole("region", { name: "customers" });
    await userEvent.click(within(card).getByRole("button", { name: "Used by: Saves one invoice" }));
    expect(screen.getByRole("article", { name: "Saves one invoice" })).toBeInTheDocument();
  });

  it("without Claude: field names and types", async () => {
    await open(DRAFT_STORY, "/review?tab=database");
    const card = screen.getByRole("region", { name: "invoices" });
    expect(within(within(card).getByRole("table")).getAllByRole("row")[0]).toHaveTextContent("FieldType");
    expect(within(card).getAllByRole("button", { name: /^Used by:/ })[0]).toHaveTextContent("GET /api/invoices");
  });
});

describe("Before deploying", () => {
  it("migrations in order, new env vars, and other risks with Claude's notes", async () => {
    await open(STORY, "/review?tab=deploy");
    const p = panel();
    const migrations = within(p).getByRole("list", { name: "Migrations" });
    expect(within(migrations).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "1700000000000_create_invoicesClaude: Creates the table; safe to run first.",
      "1700000000001_add_invoice_version",
    ]);
    expect(p).toHaveTextContent("Run 2 migrations, in this order");
    const env = within(p).getByRole("list", { name: "New env vars" });
    expect(env).toHaveTextContent("INVOICE_REMINDER_HOURS");
    expect(env).toHaveTextContent("default 24");
    expect(within(env).getByRole("button", { name: "invoices.ts:4" })).toBeInTheDocument();
    const other = within(p).getByRole("list", { name: "Also check" });
    expect(other).toHaveTextContent("Docker: demo-api/Dockerfile — base image changed");
    expect(other).toHaveTextContent("Claude: Rebuild the image.");
  });

  it("nothing to do: says so", async () => {
    await open({ ...STORY, deploy: { migrations: [], env: [] } }, "/review?tab=deploy", { beforeDeploying: [] });
    expect(panel()).toHaveTextContent("Nothing to do before deploying");
  });
});

describe("the code drawer", () => {
  it("a file:line link opens the function in a right-hand drawer: new lines green, the step's line marked", async () => {
    await open(STORY, `/review?tab=apis&api=${UPDATE.id}`);
    const link = screen.getAllByRole("button", { name: "invoices_controller.ts:42" })[0]!;
    await userEvent.click(link);
    const drawer = await screen.findByRole("dialog", { name: "invoices_controller.ts" });
    expect(drawer).toHaveTextContent("demo-api/app/controllers/invoices_controller.ts:42");
    expect(drawer).toHaveTextContent("Changed in this PR: green added, red removed.");
    expect(within(drawer).getAllByRole("insertion")).toHaveLength(3);
    expect(within(drawer).getAllByRole("deletion")).toHaveLength(1);
    const focus = drawer.querySelector("[data-focus='true']");
    expect(focus).toHaveTextContent("if (invoice.version !== request.input('version'))");
    expect(focus).toHaveTextContent("42");
    // focus moves into the drawer; Escape closes it and gives focus back to the link
    expect(within(drawer).getByRole("button", { name: "Close the code" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(link).toHaveFocus();
  });

  it("a new function: every line is new", async () => {
    await open(STORY, `/review?tab=apis&api=${UPDATE.id}`);
    await userEvent.click(screen.getByRole("button", { name: "invoice_service.ts:11" }));
    const drawer = await screen.findByRole("dialog", { name: "invoice_service.ts" });
    expect(drawer).toHaveTextContent("New in this PR: every line is new (green).");
    expect(within(drawer).getAllByRole("insertion")).toHaveLength(3);
  });

  it("code the PR did not change is read from the snapshot, with the line marked", async () => {
    const fetch = await enter(summaryWith(STORY));
    renderAt(`/review?tab=apis&api=${UPDATE.id}`);
    await tabs();
    await userEvent.click(screen.getByRole("button", { name: "auth.ts:12" }));
    const drawer = await screen.findByRole("dialog", { name: "auth.ts" });
    expect(drawer).toHaveTextContent("Not changed by this PR.");
    await waitFor(() => expect(drawer.querySelector("[data-focus='true']")).toHaveTextContent("// auth line 12"));
    expect(fetch.mock.calls.map((c) => String(c[0]))).toContain("./data/files~demo-api~app~middleware~auth.ts.json");
  });

  it("code the snapshot does not hold says so", async () => {
    await open(STORY, `/review?tab=apis&api=${REMIND.id}`);
    await userEvent.click(screen.getByRole("button", { name: "orders_controller.ts:30" }));
    const drawer = await screen.findByRole("dialog", { name: "orders_controller.ts" });
    expect(await within(drawer).findByRole("alert")).toBeInTheDocument();
  });

  it("the close button closes it", async () => {
    await open(STORY, `/review?tab=apis&api=${UPDATE.id}`);
    await userEvent.click(screen.getByRole("button", { name: "invoice_service.ts:11" }));
    await userEvent.click(await screen.findByRole("button", { name: "Close the code" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("narrow widths", () => {
  it("the index comes before the detail and both stack by default (side by side only in a wide container)", async () => {
    await open(STORY, "/review?tab=apis");
    const index = screen.getByRole("navigation", { name: "APIs" });
    const detail = screen.getByRole("article");
    expect(index.compareDocumentPosition(detail) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const grid = index.parentElement!;
    expect(grid.className).toContain("grid-cols-1");
    expect(grid.className).toMatch(/@min-\[\d+px\]:grid-cols-\[290px_minmax\(0,1fr\)\]/);
  });

  it("the code drawer overlays the page from the right edge, at most the screen's width", async () => {
    await open(STORY, `/review?tab=apis&api=${UPDATE.id}`);
    await userEvent.click(screen.getByRole("button", { name: "invoice_service.ts:11" }));
    const drawer = await screen.findByRole("dialog");
    expect(drawer.className).toContain("fixed");
    expect(drawer.className).toContain("w-[min(580px,94vw)]");
  });
});

describe("fix round: the nameplate", () => {
  it("shows the PR number and its title (a commit-style prefix dropped)", async () => {
    await open({ ...STORY, title: "feat(billing): Invoice editing on the dashboard" });
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(/^PR #42 · Invoice editing on the dashboard$/);
  });

  it("the snapshot's PR number first, else the story's; the title alone without a number; neither: This PR", async () => {
    await open({ ...STORY, title: "Invoice editing", number: 7 });
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(/^PR #42 · Invoice editing$/);
    expect(nameplate(7, "Invoice editing")).toBe("PR #7 · Invoice editing");
    expect(nameplate(undefined, "fix: Invoice totals")).toBe("Invoice totals");
    expect(nameplate(undefined, undefined)).toBe("This PR");
  });
});

describe("fix round: examples read as written JSON", () => {
  it("pretty-prints a JSON reply, and a JSON body after the request line and headers", () => {
    expect(prettyExample('{"id":"INV-7","lines":[{"sku":"A1"}]}')).toBe('{\n  "id": "INV-7",\n  "lines": [\n    {\n      "sku": "A1"\n    }\n  ]\n}');
    expect(prettyExample('PUT /api/invoices/INV-7\nIf-Match: 3\n{"version":3,"total":99999}')).toBe('PUT /api/invoices/INV-7\nIf-Match: 3\n{\n  "version": 3,\n  "total": 99999\n}');
    expect(prettyExample("GET /api/invoices?customer=C-101")).toBe("GET /api/invoices?customer=C-101");
    expect(prettyExample("{ not json")).toBe("{ not json");
    expect(prettyExample('"just a string"')).toBe('"just a string"');
  });

  it("the page shows the reply pretty-printed", async () => {
    await open(STORY, `/review?tab=apis&api=${SHOW.id}`);
    expect(screen.getByLabelText("Example reply").textContent).toBe('{\n  "id": "INV-7",\n  "total": 80,\n  "version": 3\n}');
  });
});

describe("fix round: You send starts with the request line", () => {
  it("adds the API's method and path when the example has no request line of its own", () => {
    const api = { kind: "route", method: "POST", path: "/api/orders/:id/remind" };
    expect(withRequestLine(api, '{"channel":"email"}')).toBe('POST /api/orders/:id/remind\n{"channel":"email"}');
    expect(withRequestLine(api, "POST /api/orders/O-9/remind\n{}")).toBe("POST /api/orders/O-9/remind\n{}");
    expect(withRequestLine({ kind: "consumer" }, '{"id":"INV-7"}')).toBe('{"id":"INV-7"}');
  });

  it("the page shows the request line above a JSON-only body", async () => {
    await open({ ...STORY, apis: STORY.apis.map((a) => (a.id === REMIND.id ? { ...a, example: { request: '{"channel":"email"}' } } : a)) }, `/review?tab=apis&api=${REMIND.id}`);
    expect(screen.getByLabelText("Example request").textContent).toBe('POST /api/orders/:id/remind\n{\n  "channel": "email"\n}');
  });
});

describe("fix round: an API's Database block", () => {
  const withFacts = (op: string): PrStory => ({
    ...STORY,
    apis: STORY.apis.map((a) =>
      a.id === UPDATE.id
        ? { ...a, db: [...a.db, { table: "orders", op, fields: [] }, { table: "order_lines", op: "read", fields: [{ name: "sku", type: "string(20)", checked: true }] }] }
        : a,
    ),
  });

  it("shows Claude's tables in full; the other tables it touches go in one quiet line linking to Database", async () => {
    await open(withFacts("read"), `/review?tab=apis&api=${UPDATE.id}`);
    const block = screen.getByRole("region", { name: "Database" });
    expect(within(block).getByRole("table", { name: "invoices update" })).toBeInTheDocument();
    expect(within(block).getByRole("table", { name: "customers read" })).toBeInTheDocument();
    expect(within(block).queryByRole("table", { name: "orders read" })).toBeNull();
    expect(within(block).queryByText("No fields known.")).toBeNull();
    const also = within(block).getByText(/^Also reads:/).closest("p")!;
    expect(also.textContent).toBe("Also reads: orders, order_lines — see Database");
    await userEvent.click(within(also).getByRole("button", { name: "orders" }));
    expect(screen.getByRole("tab", { name: /^Database/ })).toHaveAttribute("aria-selected", "true");
  });

  it("says Also touches when one of them is written", async () => {
    await open(withFacts("update"), `/review?tab=apis&api=${UPDATE.id}`);
    expect(screen.getByText(/^Also touches:/)).toBeInTheDocument();
  });

  it("without Claude: every table with the columns it touches, as before", async () => {
    await open(DRAFT_STORY, `/review?tab=apis&api=${UPDATE.id}`);
    const block = screen.getByRole("region", { name: "Database" });
    expect(within(block).getByRole("table", { name: "customers read" })).toBeInTheDocument();
    expect(within(block).queryByText(/^Also /)).toBeNull();
  });
});

describe("fix round: the Database tab puts the PR's own tables first", () => {
  const ALTERED: PrStory = {
    ...STORY,
    tables: [
      ...STORY.tables,
      { name: "orders", isNew: false, altered: true, about: "One row per order.", usedBy: [], columns: [{ name: "reminded_at", type: "timestamptz", meaning: "When the customer was last reminded" }] },
    ],
  };

  it("new and altered tables first; tables only the APIs touch folded under Existing tables these APIs use (N)", async () => {
    await open(ALTERED, "/review?tab=database");
    expect(screen.getByRole("tab", { name: /^Database/ })).toHaveTextContent("Database 2");
    const existing = screen.getByText("Existing tables these APIs use (1)").closest("details")!;
    expect(existing).not.toHaveAttribute("open");
    expect(within(existing).getByRole("region", { name: "customers" })).toBeInTheDocument();
    expect(within(existing).queryByRole("region", { name: "orders" })).toBeNull();
    expect(screen.getByRole("region", { name: "orders" })).toHaveTextContent("altered");
    const own = screen.getByRole("region", { name: "invoices" });
    expect(own.compareDocumentPosition(existing) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("a link to an existing table opens the fold", async () => {
    const story: PrStory = { ...STORY, apis: STORY.apis.map((a) => (a.id === UPDATE.id ? { ...a, db: a.db.map((d) => (d.table === "customers" ? { table: d.table, op: d.op, fields: [] } : d)) } : a)) };
    await open(story, `/review?tab=apis&api=${UPDATE.id}`);
    await userEvent.click(screen.getByRole("button", { name: "customers" }));
    expect(screen.getByText("Existing tables these APIs use (1)").closest("details")).toHaveAttribute("open");
  });
});

describe("fix round: a changed API says what this PR changes", () => {
  it("shows What this PR changes here under Who calls it, and a Changed / New pill on the steps that run new code", async () => {
    await open(STORY, `/review?tab=apis&api=${UPDATE.id}`);
    const detail = screen.getByRole("article");
    const changed = within(detail).getByRole("region", { name: "What this PR changes here" });
    expect(changed).toHaveTextContent("Saving now refuses a stale invoice, and the server works out the total itself.");
    const steps = within(within(detail).getByRole("region", { name: "What happens, step by step" })).getAllByRole("listitem");
    expect(steps.map((li) => within(li).queryByTestId("step-mark")?.textContent ?? "")).toEqual(["", "Changed", "New", "Changed"]);
  });

  it("a new API keeps its layout: no changes block, no pills", async () => {
    await open(STORY, `/review?tab=apis&api=${SHOW.id}`);
    expect(screen.queryByRole("region", { name: "What this PR changes here" })).toBeNull();
    expect(screen.queryAllByTestId("step-mark")).toHaveLength(0);
  });
});

describe("fix round: Before deploying shows Claude's env-var notes", () => {
  it("puts the note under its env var, once, and keeps a noted risk with no fact as its own line", async () => {
    const base = summaryWith(STORY).beforeDeploying;
    await open(STORY, "/review?tab=deploy", {
      beforeDeploying: [
        ...base,
        { file: "demo-api/config/invoices.ts", kind: "env", detail: "new env read: INVOICE_REMINDER_HOURS", detected: true, notes: ["Set it per shop, in hours."] },
        { file: "demo-api/start/env.ts", kind: "env", detail: "changed", detected: true, notes: [] },
        { file: "demo-api/start/validate.ts", kind: "env", detail: "changed", detected: true, notes: ["Checks the new var at boot."] },
      ],
    });
    const env = within(panel()).getByRole("list", { name: "New env vars" });
    expect(within(env).getAllByRole("listitem")[0]).toHaveTextContent("Claude: Set it per shop, in hours.");
    const other = within(panel()).getByRole("list", { name: "Also check" });
    expect(other).not.toHaveTextContent("invoices.ts");
    expect(other).not.toHaveTextContent("start/env.ts");
    expect(other).toHaveTextContent("Env: demo-api/start/validate.ts — changed");
  });
});

describe("fix round: APIs changed only through a shared function", () => {
  const plain = (id: string, path: string): StoryApi => ({ id, kind: "route", method: "GET", path, isNew: false, title: `GET ${path}`, steps: [], db: [], errors: [] });
  const QUIET = [plain("get-customers", "/api/customers"), plain("get-orders", "/api/orders"), plain("get-orders-id", "/api/orders/:id")];
  const story: PrStory = {
    ...STORY,
    apis: [...STORY.apis, ...QUIET],
    groups: [{ name: "Existing screens", note: "Their card list changes.", apis: QUIET.map((a) => a.id) }, ...STORY.groups],
    throughShared: [{ via: ["CardService.cardsFor"], apis: QUIET.map((a) => a.id) }],
  };

  it("their group comes last, folded, with one line saying why", async () => {
    await open(story, "/review?tab=apis");
    const nav = screen.getByRole("navigation", { name: "APIs" });
    const fold = within(nav).getByText("Existing screens").closest("details")!;
    expect(fold).not.toHaveAttribute("open");
    expect(fold).toHaveTextContent("3 existing APIs change only through CardService.cardsFor — see For reviewers");
    expect(within(nav).getByText("Runs by itself").compareDocumentPosition(fold) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // the first API is still the first of the PR's own groups
    expect(screen.getByRole("article", { name: "Lists a customer's invoices" })).toBeInTheDocument();
  });

  it("opens when one of its APIs is the open one", async () => {
    await open(story, "/review?tab=apis&api=get-orders");
    expect(within(screen.getByRole("navigation", { name: "APIs" })).getByText("Existing screens").closest("details")).toHaveAttribute("open");
  });
});
