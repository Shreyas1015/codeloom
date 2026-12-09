import { describe, expect, it } from "vitest";
import { checkStory, type Story } from "../src/review/story-check.js";
import { storyLines } from "../src/review/markdown.js";
import { buildStory } from "../src/review/summary.js";
import type { PrApi, PrJourneyStop, Review } from "../src/review/types.js";

// Fix round: an existing API this PR changes says what changed (Claude's `changed`, required) and marks the steps
// that run changed or new code (facts).

const stop = (api: string, n: number, kind: string, fn: string, mark: PrJourneyStop["mark"] = null): PrJourneyStop => ({
  id: `${api}#${n}`, repo: "demo-api", file: `app/${fn.split(".")[0]}.ts`, line: n * 10, fn, kind, note: `note ${n}`, mark, guess: false, ref: `demo-api::${fn}`,
});

function route(id: string, path: string, isNew: boolean, stops: PrJourneyStop[]): PrApi {
  return { id, kind: "route", method: "POST", path, repo: "demo-api", file: "app/orders.ts", line: 1, handler: "Orders.x", isNew, stops, tables: [], requestFields: [], errorCodes: [] };
}

const CHANGED = route("post-api-orders-id-pay", "/api/orders/:id/pay", false, [
  stop("post-api-orders-id-pay", 1, "route", "POST /api/orders/:id/pay"),
  stop("post-api-orders-id-pay", 2, "handler", "OrdersController.pay"),
  stop("post-api-orders-id-pay", 3, "function", "PaymentService.charge", "changed"),
  stop("post-api-orders-id-pay", 4, "function", "PaymentService.receipt", "new"),
]);
const facts = { apis: [CHANGED], tables: [], sources: [] };

const page = (extra: Record<string, unknown> = {}) => ({
  title: "Pay for an order",
  who: "The checkout screen.",
  steps: [
    { stops: ["post-api-orders-id-pay#2"], text: "Reads the order." },
    { stops: ["post-api-orders-id-pay#3"], text: "Charges the card." },
    { stops: ["post-api-orders-id-pay#4"], text: "Sends the receipt." },
  ],
  reply: { text: "The paid order." },
  ...extra,
});

describe("a changed API says what this PR changes", () => {
  it("is refused without `changed`, with too many sentences, or with code words", () => {
    const missing = checkStory({ apis: { [CHANGED.id]: page() } } as Story, facts).problems;
    expect(missing).toContain(`[coverage] apis.${CHANGED.id}.changed: this API existed before: say in 1–2 plain sentences what this PR changes in it`);
    const long = checkStory({ apis: { [CHANGED.id]: page({ changed: "It charges once. It sends a receipt. It logs." }) } } as Story, facts).problems;
    expect(long).toContain(`[count] apis.${CHANGED.id}.changed: 3 sentences, at most 2`);
    const code = checkStory({ apis: { [CHANGED.id]: page({ changed: "PaymentService.charge now retries." }) } } as Story, facts).problems;
    expect(code.some((x) => x.startsWith(`[plain words] apis.${CHANGED.id}.changed`))).toBe(true);
    expect(checkStory({ apis: { [CHANGED.id]: page({ changed: "The card is charged only once, and the customer now gets a receipt." }) } } as Story, facts).problems).toEqual([]);
  });

  it("the story carries it, and marks the steps that run changed or new code (changed APIs only)", () => {
    const fresh = route("post-api-orders", "/api/orders", true, [stop("post-api-orders", 1, "route", "POST /api/orders", "new"), stop("post-api-orders", 2, "handler", "OrdersController.store", "new")]);
    const review = { head: "b".repeat(40), base: "a".repeat(40), repoId: "demo-api", apis: [CHANGED, fresh], prTables: [], deploy: { migrations: [], env: [] }, sources: [] } as unknown as Review;
    const saved = {
      version: 1 as const, repoId: "demo-api", base: "a".repeat(40), head: "b".repeat(40), savedAt: "2026-12-09T10:00:00.000Z",
      story: { apis: { [CHANGED.id]: page({ changed: "The card is charged only once." }) } },
    };
    const story = buildStory(review, saved)!;
    const api = story.apis.find((a) => a.id === CHANGED.id)!;
    expect(api.changed).toBe("The card is charged only once.");
    expect(api.steps.map((s) => s.mark ?? null)).toEqual([null, "changed", "new"]);
    const draft = buildStory(review, undefined)!;
    expect(draft.apis.find((a) => a.id === CHANGED.id)!.steps.map((s) => s.mark ?? null)).toEqual([null, null, "changed", "new"]);
    expect(draft.apis.find((a) => a.id === fresh.id)!.steps.every((s) => s.mark === undefined)).toBe(true);
  });
});

describe("existing APIs that change only through a shared function", () => {
  const shared = (api: string, n: number) => stop(api, n, "function", "CardService.cardsFor", "changed");
  const old = (id: string, own?: boolean) =>
    route(id, `/api/${id}`, false, [stop(id, 1, "route", `POST /api/${id}`), stop(id, 2, "handler", `${id}.handle`), shared(id, 3), ...(own ? [stop(id, 4, "function", `${id}.own`, "changed")] : [])]);
  const fresh = route("post-api-cards", "/api/cards", true, [stop("post-api-cards", 1, "route", "POST /api/cards", "new"), shared("post-api-cards", 2)]);
  const apis = [fresh, old("orders"), old("customers"), old("invoices", true), old("refunds")];
  const review = { head: "b".repeat(40), base: "a".repeat(40), repoId: "demo-api", apis, prTables: [], deploy: { migrations: [], env: [] }, sources: [] } as unknown as Review;

  it("are found when every changed stop they have is shared by 3 or more APIs", () => {
    const story = buildStory(review, undefined)!;
    expect(story.throughShared).toEqual([{ via: ["CardService.cardsFor"], apis: ["orders", "customers", "refunds"] }]);
    // without Claude's groups they get their own group, last
    expect(story.groups.at(-1)).toEqual({ name: "Changed only through CardService.cardsFor", apis: ["orders", "customers", "refunds"] });
    expect(story.groups.slice(0, -1).flatMap((g) => g.apis)).toEqual(["post-api-cards", "invoices"]);
  });

  it("the PR block lists them as one line", () => {
    const lines = storyLines(buildStory(review, undefined)!, { more: { apis: 0 }, beforeDeploying: [] } as never);
    const at = lines.indexOf("**APIs**");
    expect(lines.slice(at + 2, at + 5)).toEqual([
      "- 🆕 ` POST /api/cards `",
      "- ✏️ ` POST /api/invoices `",
      "- ✏️ 3 existing APIs change only through ` CardService.cardsFor ` — see For reviewers",
    ]);
  });
});
