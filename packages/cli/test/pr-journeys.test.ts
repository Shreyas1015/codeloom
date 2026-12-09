import { describe, expect, it } from "vitest";
import { buildPrJourneys, JOURNEY_LIMITS, type Mark, type PrJourneyInput } from "../src/review/journeys.js";
import type { Chain, ChainStop } from "../src/store/schemas.js";

// 0.7 §1 (pure part): journeys from hand-made demo-shop chains — merged per entry, call order, marks, the response
// back, caps and folding. The fixture-backed cases (a real diff) are in review-journeys.test.ts.

const exact = { confidence: "exact" as const };
let n = 0;
const id = (): string => `ch_${(n++).toString(16).padStart(12, "0")}`;

function stop(p: Partial<ChainStop> & Pick<ChainStop, "kind" | "lane" | "symbol" | "file" | "line">, from?: number): ChainStop {
  return { repo: "api", hop: exact, ...(from !== undefined ? { from } : {}), ...p } as ChainStop;
}

/** POST /api/customers → CustomersController.store → CustomerService.create → customers (insert). */
function createChain(extra: ChainStop[] = []): Chain {
  return {
    id: id(), entry: "route:api:POST /api/customers", routeKey: "api:POST /api/customers", name: "POST /api/customers",
    stops: [
      stop({ kind: "route", lane: "api", symbol: "CustomersController.store", label: "POST /api/customers", op: "POST", file: "start/routes.ts", line: 7, nodeId: "file:start/routes.ts" }),
      stop({ kind: "handler", lane: "code", symbol: "CustomersController.store", file: "app/controllers/customers_controller.ts", line: 9, nodeId: "function:app/controllers/customers_controller.ts:CustomersController.store" }, 0),
      stop({ kind: "function", lane: "code", symbol: "CustomerService.create", file: "app/services/customer_service.ts", line: 5, nodeId: "function:app/services/customer_service.ts:CustomerService.create" }, 1),
      stop({ kind: "db", lane: "db", symbol: "CustomerService.create", label: "customers", op: "insert", file: "app/services/customer_service.ts", line: 6 }, 2),
      ...extra,
    ],
    unresolved: [], confidence: "exact", complete: true,
  };
}

const stopRef = (s: ChainStop): string =>
  s.kind === "route" ? `${s.repo}::route:${s.label}` : s.kind === "call" ? `${s.repo}::call:${s.file}:${s.line}` : s.lane === "db" || s.lane === "queue" ? `${s.repo}::${s.lane}:${s.label}:${s.op}` : `${s.repo}::${s.nodeId ?? `${s.file}:${s.line}`}`;

function input(chains: Chain[], marks: { nodes?: Record<string, "new" | "changed">; lines?: Record<string, Mark>; names?: Record<string, string> } = {}): PrJourneyInput {
  return {
    chains,
    entryOf: (c) => ({ kind: "route", label: c.stops[0]!.label ?? c.stops[0]!.symbol }),
    nameOf: (cid) => marks.names?.[cid],
    nodeMark: (ref) => marks.nodes?.[ref],
    lineMark: (repo, file, line) => marks.lines?.[`${repo}:${file}:${line}`] ?? null,
    stopRef,
  };
}

const SERVICE = "api::function:app/services/customer_service.ts:CustomerService.create";

describe("buildPrJourneys", () => {
  it("a changed service gives a changed journey, ✏️ on its stop, in call order, with the response back", () => {
    const c = createChain();
    const { journeys, more } = buildPrJourneys(input([c], { nodes: { [SERVICE]: "changed" } }));
    expect(more).toBe(0);
    expect(journeys).toHaveLength(1);
    const j = journeys[0]!;
    expect(j).toMatchObject({ id: c.id, name: "POST /api/customers", isNew: false, repoSpan: ["api"] });
    expect(j.stops.map((s) => [s.id, s.fn, s.kind, s.mark])).toEqual([
      [`${c.id}#1`, "POST /api/customers", "route", null],
      [`${c.id}#2`, "CustomersController.store", "handler", null],
      [`${c.id}#3`, "CustomerService.create", "function", "changed"],
      [`${c.id}#4`, "customers", "db", null],
      [`${c.id}#5`, "CustomersController.store", "back", null],
    ]);
    expect(j.stops.map((s) => s.note)).toEqual([
      "POST /api/customers goes to CustomersController.store",
      "calls CustomerService.create",
      "writes customers (insert)",
      "writes customers (insert)",
      "sends the response back",
    ]);
    expect(j.stops[2]!.ref).toBe(SERVICE);
    expect(j.stops[2]!).toMatchObject({ file: "app/services/customer_service.ts", line: 5, guess: false });
  });

  it("a new route gives a new journey, ranked before changed ones; the saved name wins", () => {
    const changed = createChain();
    const fresh: Chain = {
      ...createChain(), id: id(), entry: "route:api:POST /api/invoices", name: "POST /api/invoices",
      stops: [
        stop({ kind: "route", lane: "api", symbol: "InvoicesController.store", label: "POST /api/invoices", op: "POST", file: "start/routes.ts", line: 9 }),
        stop({ kind: "handler", lane: "code", symbol: "InvoicesController.store", file: "app/controllers/invoices_controller.ts", line: 3, nodeId: "function:app/controllers/invoices_controller.ts:InvoicesController.store" }, 0),
      ],
    };
    const { journeys } = buildPrJourneys(input([changed, fresh], {
      nodes: { [SERVICE]: "changed", "api::function:app/controllers/invoices_controller.ts:InvoicesController.store": "new" },
      lines: { "api:start/routes.ts:9": "new" },
      names: { [changed.id]: "Create a customer" },
    }));
    expect(journeys.map((j) => [j.name, j.isNew])).toEqual([["POST /api/invoices", true], ["Create a customer", false]]);
    expect(journeys[0]!.stops.map((s) => s.mark)).toEqual(["new", "new", null]);
  });

  it("merges the chains of one entry into one journey, a call folded into its own function", () => {
    const page = (route: string, line: number, chainId: string): Chain => ({
      id: chainId, entry: "page:web:/customers/new", routeKey: route, name: route,
      stops: [
        stop({ repo: "web", kind: "page", lane: "ui", symbol: "NewCustomerPage", file: "app/customers/new/page.tsx", line: 1, nodeId: "function:app/customers/new/page.tsx:NewCustomerPage" }),
        stop({ repo: "web", kind: "call", lane: "ui", symbol: "NewCustomerPage", label: route.split(" ")[1], op: route.split(" ")[0], file: "app/customers/new/page.tsx", line, nodeId: "function:app/customers/new/page.tsx:NewCustomerPage" }, 0),
        stop({ kind: "route", lane: "api", symbol: "X.y", label: route, op: "POST", file: "start/routes.ts", line }, 1),
      ],
      unresolved: [], confidence: "exact", complete: true,
    });
    const a = page("POST /api/customers", 4, "ch_00000000000a");
    const b = page("GET /api/cities", 6, "ch_00000000000b");
    const { journeys } = buildPrJourneys({ ...input([b, a], { lines: { "api:start/routes.ts:6": "changed" } }), entryOf: () => ({ kind: "page", label: "/customers/new" }) });
    expect(journeys).toHaveLength(1);
    const j = journeys[0]!;
    expect(j.id).toBe("ch_00000000000a");
    expect(j.repoSpan).toEqual(["web", "api"]);
    expect(j.stops.map((s) => s.fn)).toEqual(["NewCustomerPage", "POST /api/customers", "GET /api/cities"]);
    expect(j.stops[0]!.note).toBe("opens /customers/new; calls POST /api/customers; calls GET /api/cities");
  });

  it("marks a stop reached only through a guessed hop", () => {
    const c = createChain();
    c.stops[2] = { ...c.stops[2]!, hop: { confidence: "guess", reason: "name only" } };
    const { journeys } = buildPrJourneys(input([c], { nodes: { [SERVICE]: "changed" } }));
    expect(journeys[0]!.stops.map((s) => s.guess)).toEqual([false, false, true, true, false]);
  });

  it("caps journeys at 8 and stops at 15; unchanged runs of more than 2 fold", () => {
    const chains: Chain[] = [];
    for (let k = 0; k < 10; k++) {
      const c = createChain();
      chains.push({ ...c, entry: `route:api:GET /r${k}`, stops: [{ ...c.stops[0]!, label: `GET /r${k}` }, ...c.stops.slice(1)] });
    }
    const r = buildPrJourneys(input(chains, { nodes: { [SERVICE]: "changed" } }));
    expect(r.journeys).toHaveLength(JOURNEY_LIMITS.journeys);
    expect(r.more).toBe(2);

    // A long chain: route → handler → 20 unchanged helpers → the changed service → a table.
    const long = createChain();
    const helpers = Array.from({ length: 20 }, (_v, k) =>
      stop({ kind: "function", lane: "code", symbol: `Helper.h${k}`, file: "app/helpers.ts", line: k + 1, nodeId: `function:app/helpers.ts:Helper.h${k}` }, k + 1));
    long.stops = [
      long.stops[0]!, long.stops[1]!, ...helpers,
      { ...long.stops[2]!, from: 21 }, { ...long.stops[3]!, from: 22 },
    ];
    const j = buildPrJourneys(input([long], { nodes: { [SERVICE]: "changed" } })).journeys[0]!;
    expect(j.stops.length).toBeLessThanOrEqual(JOURNEY_LIMITS.stops);
    expect(j.stops[0]!.fn).toBe("POST /api/customers");
    const svc = j.stops.find((s) => s.fn === "CustomerService.create")!;
    expect(svc.mark).toBe("changed");
    // Every stop is still in call order, and the left-out helpers are counted.
    const skipped = j.stops.reduce((m, s) => m + (s.skipped ?? 0), 0);
    expect(j.stops.length + skipped).toBe(25);
    // The unchanged helper run folds; the entry, the changed stop, the table and the response never do.
    expect(j.stops.filter((s) => s.folded).length).toBeGreaterThan(2);
    for (const s of j.stops.filter((x) => x.folded)) expect(s.fn).toMatch(/^Helper\.|^CustomersController/);
    expect(j.stops.filter((s) => !s.folded).map((s) => s.kind)).toEqual(expect.arrayContaining(["route", "function", "db", "back"]));
    expect(svc.folded).toBeUndefined();
  });

  it("leaves out a touched chain none of whose stops is new or changed", () => {
    expect(buildPrJourneys(input([createChain()])).journeys).toEqual([]);
  });

  it("a run of exactly 2 unchanged stops stays open", () => {
    const c = createChain();
    const j = buildPrJourneys(input([c], { nodes: { [SERVICE]: "changed" } })).journeys[0]!;
    expect(j.stops.some((s) => s.folded)).toBe(false);
  });
});
