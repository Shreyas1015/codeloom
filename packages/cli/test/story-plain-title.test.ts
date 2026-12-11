import { describe, expect, it } from "vitest";
import { checkPrPromptText } from "../src/mcp/prompts.js";
import { checkStory, jargonIn, type Story } from "../src/review/story-check.js";
import { buildStory } from "../src/review/summary.js";
import type { Review } from "../src/review/types.js";

// 0.7.1: Claude writes the page's title for people (not the commit subject), and the line under it (whatItDoes) is
// held to the same plain words as the overview. Developer words ("endpoint", "race-safe") count as code words.

const facts = { apis: [], tables: [], sources: [] };
const journey = [
  { who: "Asha from Billing", what: "creates an invoice", happens: "The shop saves it and gives it a number.", apis: [] },
  { who: "Ravi, a shop manager", what: "corrects the total", happens: "The new total is saved.", apis: [] },
  { who: "Asha from Billing", what: "opens the invoice again", happens: "She sees Ravi's total.", apis: [] },
];
const problems = (story: Partial<Story>, extra: { whatItDoes?: string } = {}) => checkStory(story as Story, facts, extra).problems;

describe("the page title Claude writes", () => {
  it("is required with a journey, and fine without one (a story of only API pages)", () => {
    expect(problems({ journey })).toContain("[coverage] title: give the page a title: what this PR does for people, ≤ 10 plain words");
    expect(problems({ title: "Invoices in one step", journey })).toEqual([]);
    expect(problems({ does: ["Lets the shop create an invoice in one step", "Keeps every change to a total"] })).toEqual([]);
  });

  it("refuses a ticket key, a commit prefix, code words and more than 10 words", () => {
    expect(problems({ title: "Invoices in one step (SHOP-2017)", journey })).toContain("[plain words] title: no ticket key or commit prefix: say what the PR does for people");
    expect(problems({ title: "feat(invoices): invoices in one step", journey })).toContain("[plain words] title: no ticket key or commit prefix: say what the PR does for people");
    expect(problems({ title: "fix: totals no longer lost", journey })).toContain("[plain words] title: no ticket key or commit prefix: say what the PR does for people");
    expect(problems({ title: "New invoice endpoint in createInvoice", journey })).toContain('[plain words] title: say it without code words: "createInvoice", "endpoint"');
    expect(problems({ title: "Staff can now create and correct customer invoices in one single quick step", journey })).toContain("[length] title: 13 words, at most 10");
  });

  it("a plain title with a capitalised word or a number is fine", () => {
    expect(problems({ title: "Customers pay Billing invoices straight from the email", journey })).toEqual([]);
    expect(problems({ title: "Invoices for 3 shops in one step", journey })).toEqual([]);
  });
});

describe("the line under the title (whatItDoes) is held to plain words", () => {
  it("refuses developer words and code names, and passes plain sentences", () => {
    const bad = problems({ title: "Invoices in one step", journey }, { whatItDoes: "Adds a link endpoint and makes the session race-safe in AuthService.open()." });
    expect(bad.join("\n")).toMatch(/\[plain words\] whatItDoes: say it without code words: .*"endpoint".*"race-safe"/);
    expect(bad.join("\n")).toContain("AuthService.open");
    expect(problems({ title: "Invoices in one step", journey }, { whatItDoes: "Staff create an invoice in one step, and a second change to a total no longer wipes out the first." })).toEqual([]);
  });
});

describe("developer words count as code words in every plain field", () => {
  it("names each one once, case ignored", () => {
    expect(jargonIn("A new Endpoint, a payload and an idempotent upsert behind middleware.", [])).toEqual(["Endpoint", "payload", "idempotent", "upsert", "middleware"]);
    expect(jargonIn("No race condition, no back-channel call, no refactor, no async callback.", [])).toEqual(["race condition", "back-channel", "refactor", "async", "callback"]);
  });

  it("leaves ordinary words alone", () => {
    expect(jargonIn("Asha ends her session and the shop remembers the change; the end of the race points to Ravi.", [])).toEqual([]);
  });

  it("refuses them in the journey too", () => {
    const j = [{ ...journey[0]!, happens: "The endpoint saves the invoice." }, journey[1]!, journey[2]!];
    expect(problems({ title: "Invoices in one step", journey: j })).toContain('[plain words] journey[0].happens: say it without code words: "endpoint"');
  });
});

describe("the page shows Claude's title", () => {
  const review = { apis: [], prTables: [], deploy: { migrations: [], env: [] }, sources: [], prTitle: "feat(invoices): one-step invoices (SHOP-12)" } as unknown as Review;

  it("Claude's title wins over the commit subject; without one the PR's own title stays", () => {
    expect(buildStory(review, { story: { title: "Invoices in one step" } } as never)!.title).toBe("Invoices in one step");
    expect(buildStory(review, { story: { does: ["a", "b"] } } as never)!.title).toBe("feat(invoices): one-step invoices (SHOP-12)");
    expect(buildStory(review, undefined)!.title).toBe("feat(invoices): one-step invoices (SHOP-12)");
  });
});

describe("the prompt asks for the title and the plain line under it", () => {
  it("says so", () => {
    const prompt = checkPrPromptText({ head: "a".repeat(40), cut: [], overview: { apis: [], apisMore: 0, tables: [], sources: [], deploy: { migrations: [], env: [] } } } as never);
    expect(prompt).toContain("`title`: the page's title, ≤ 10 plain words");
    expect(prompt).toContain("no ticket key (ABC-123), no \"feat(…):\" prefix");
    expect(prompt).toContain("`whatItDoes` (beside `story`, the line under the title)");
    expect(prompt).toContain("no developer words");
  });
});
