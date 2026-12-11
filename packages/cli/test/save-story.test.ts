import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { CHECK_PR_ALLOWED_TOOLS } from "../src/commands/review.js";
import { CodeloomError } from "../src/errors.js";
import { checkPrPromptText } from "../src/mcp/prompts.js";
import { prApiTool, prCheckPacketTool, prTableTool, savePrReviewTool } from "../src/mcp/tools/pr-review.js";
import { type CheckPacket, PACKET_LIMITS, packetText } from "../src/review/packet.js";
import { loadPrReview, savePrReview } from "../src/review/saved.js";
import { checkStory, jargonIn, StorySchema } from "../src/review/story-check.js";
import { loadStoryFacts } from "../src/review/story-store.js";
import { invoicesStory, setUpInvoicesPr } from "./review-pr-fixture.js";

// 0.7 story §3: the overview in the packet, pr_api / pr_table, and save_pr_review's 8 checks on a hand-written story.

const NOW = () => new Date("2026-12-09T10:00:00Z");

function refusal(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(CodeloomError);
    return (err as CodeloomError).message;
  }
  throw new Error("expected a refusal");
}

type Story = ReturnType<typeof invoicesStory> & Record<string, any>;

describe("the story: packet overview, pr_api, pr_table and save_pr_review", () => {
  let root: string;
  let packet: CheckPacket;
  let sources: string[];
  const story = (): Story => structuredClone(invoicesStory(sources)) as Story;
  const save = (s: unknown) => savePrReview(root, { head: packet.head, story: s }, { now: NOW });

  beforeAll(async () => {
    root = await setUpInvoicesPr();
    packet = prCheckPacketTool(join(root, "api"), { base: "main", repo: "api" }) as unknown as CheckPacket;
    sources = packet.overview!.sources.filter((s) => s.id.startsWith("doc:")).map((s) => s.id);
  }, 120_000);

  it("the packet carries the overview: sources, the APIs with ids, the tables, the deploy steps — within its limit", () => {
    const ov = packet.overview!;
    expect(ov.sources.map((s) => s.id)[0]).toBe("doc:docs/invoices.md#Problem");
    expect(ov.apis.map((a) => [a.id, a.name, a.isNew, a.stops])).toEqual([
      ["post-api-invoices", "POST /api/invoices", true, 5],
      ["put-api-invoices-id", "PUT /api/invoices/:id", true, 6],
    ]);
    expect(ov.tables).toEqual([{ name: "invoices", isNew: true, altered: false, columns: ["id", "customer_id", "total_c", "number", "version"], usedBy: ["post-api-invoices", "put-api-invoices-id"] }]);
    expect(ov.deploy.env).toEqual(["INVOICE_PREFIX (default INV) — api/app/services/invoice_service.ts:12"]);
    expect(packetText(packet).length).toBeLessThanOrEqual(PACKET_LIMITS.chars);
    const prompt = checkPrPromptText(packet);
    expect(prompt).toContain("pr_api");
    expect(prompt).toContain("PLAIN WORDS");
    expect(prompt).toContain("fix them all and save again");
    expect(prompt).toContain("the request line\n     first");
    expect(prompt).toContain("a header line only when it matters");
    expect(prompt).toContain("a meaning for EVERY column");
    expect(prompt).toContain("give it on every step a source supports");
    expect(prompt).toContain("PLAIN WORDS in title, whatItDoes, problem, does and journey");
    expect(prompt).toContain("changed (only for an API that is\n     not new, and then required");
    expect(prompt).toContain("reply: { example?, text? } (one of them, always)");
    expect(prompt).toContain("may share the same short meaning");
    expect(prompt).toContain("an entry for each table it inserts into, updates or deletes");
    expect(CHECK_PR_ALLOWED_TOOLS).toEqual(["mcp__codeloom__pr_api", "mcp__codeloom__pr_table", "mcp__codeloom__save_pr_review"]);
  });

  it("pr_api gives an API's stops, the code at each, its tables with columns, request fields and error codes", () => {
    const api = prApiTool(root, { id: "put-api-invoices-id" }) as Record<string, any>;
    expect(api.head).toBe(packet.head);
    expect(api.stops.map((s: { id: string }) => s.id)).toEqual(["put-api-invoices-id#1", "put-api-invoices-id#2", "put-api-invoices-id#3", "put-api-invoices-id#4", "put-api-invoices-id#5", "put-api-invoices-id#6"]);
    const service = api.code.find((c: { stop: string }) => c.stop === "put-api-invoices-id#3");
    expect(service.text).toContain('throw new InvoiceException("Invoice changed: reload.", 409, "INVOICE_STALE")');
    expect(service.text).toMatch(/^\s+\d+\| /);
    expect(api.tables[0].tableColumns.map((c: { name: string }) => c.name)).toContain("total_c");
    expect(api.errorCodes).toEqual(["INVOICE_STALE", "409"]);
    expect(refusal(() => prApiTool(root, { id: "nope" }))).toContain('No API "nope"');
  });

  it("pr_table gives a table's columns, users and migration text", () => {
    const t = prTableTool(root, { name: "invoices" }) as Record<string, any>;
    expect(t.isNew).toBe(true);
    expect(t.usedBy).toEqual(["post-api-invoices", "put-api-invoices-id"]);
    expect(t.migration.text).toContain('table.bigInteger("total_c")');
    expect(refusal(() => prTableTool(root, { name: "ghosts" }))).toContain('No table "ghosts"');
  });

  it("saves a hand-written story that passes every check", () => {
    const res = savePrReviewTool(root, { head: packet.head, story: invoicesStory(sources) });
    expect(res).toMatchObject({ saved: true, story: true });
    expect(res.warnings).toBeUndefined();
    expect(loadPrReview(root, packet.head)?.story?.apis?.["put-api-invoices-id"]?.title).toBe("Change an invoice total");
  });

  it("a partial story (only problem and does) saves too", () => {
    const s = story();
    const res = save({ problem: s.problem, does: s.does });
    expect(res.review.story).toEqual({ problem: s.problem, does: s.does });
  });

  it("1. ids: unknown APIs, stops and sources are refused", () => {
    const s = story();
    s.apis["get-nothing"] = s.apis["post-api-invoices"];
    s.apis["put-api-invoices-id"].steps[0].stops = ["put-api-invoices-id#9"];
    s.problem.from = ["doc:nowhere.md#Problem"];
    s.groups[0].apis.push("delete-api-invoices-id");
    const msg = refusal(() => save(s));
    expect(msg).toMatch(/^The story was not saved: 4 problems/);
    expect(msg).toContain('1. [ids] problem.from: no source "doc:nowhere.md#Problem"');
    expect(msg).toContain('[ids] groups[0].apis: no API "delete-api-invoices-id"');
    expect(msg).toContain('[ids] apis: no API "get-nothing"');
    expect(msg).toContain('[ids] apis.put-api-invoices-id.steps[0].stops: no stop "put-api-invoices-id#9"');
  });

  it("2. coverage: a new API in no journey step and not in notInJourney is refused; notInJourney with a reason passes", () => {
    const s = story();
    s.journey = s.journey.map((j: { apis: string[] }) => ({ ...j, apis: j.apis.filter((a) => a !== "post-api-invoices") }));
    expect(refusal(() => save(s))).toContain('[coverage] journey: the new API "post-api-invoices" is in no journey step');
    s.notInJourney = [{ api: "post-api-invoices", why: "Only the import script calls it." }];
    expect(save(s).review.story?.notInJourney).toHaveLength(1);
  });

  it("2. coverage: every new table needs its about and a meaning for every column, listed per table", () => {
    const s = story();
    delete s.tables.invoices.fields.number;
    delete s.tables.invoices.fields.version;
    expect(refusal(() => save(s))).toContain('[coverage] tables.invoices: the new table "invoices" needs a meaning for every column; missing: "number", "version"');
    delete s.tables.invoices;
    expect(refusal(() => save(s))).toContain('[coverage] tables: the new table "invoices" needs tables["invoices"] with its about and a meaning for every column ("id", "customer_id", "total_c", "number", "version")');
  });

  it("2. coverage: a new API needs a db entry for each table it inserts, updates or deletes, and a page when apis is given", () => {
    const s = story();
    s.apis["put-api-invoices-id"].db = [];
    expect(refusal(() => save(s))).toContain('[coverage] apis.put-api-invoices-id.db: this new API updates "invoices": add a db entry for it');
    delete s.apis["post-api-invoices"];
    expect(refusal(() => save(s))).toContain('[coverage] apis: the new API "post-api-invoices" needs its page');
  });

  it("2. coverage: a changed API's page also needs a db entry for each table it writes", () => {
    const facts = loadStoryFacts(root, packet.head)!;
    const changedFacts = { ...facts, apis: facts.apis.map((a) => (a.id === "put-api-invoices-id" ? { ...a, isNew: false } : a)) };
    const s = story();
    s.apis["put-api-invoices-id"].db = [];
    s.apis["put-api-invoices-id"].changed = "Saving now checks the invoice was not changed by someone else first.";
    expect(checkStory(StorySchema.parse(s), changedFacts).problems).toContain('[coverage] apis.put-api-invoices-id.db: this API updates "invoices": add a db entry for it with the fields it writes');
  });

  it("2. coverage: every API page needs its reply (an example or a text); the missing ones are listed", () => {
    const s = story();
    delete s.apis["post-api-invoices"].reply;
    s.apis["put-api-invoices-id"].reply = {};
    expect(refusal(() => save(s))).toContain('[coverage] apis: give a reply (example or text) for "post-api-invoices", "put-api-invoices-id"');
  });

  it("3. order: steps must cite the API's stops in call order", () => {
    const s = story();
    s.apis["put-api-invoices-id"].steps.reverse();
    expect(refusal(() => save(s))).toContain("[order] apis.put-api-invoices-id.steps[1]");
  });

  it("4. database: a table the API does not touch, or a field that is not a column, is refused", () => {
    const s = story();
    s.apis["post-api-invoices"].db.push({ table: "customers", op: "read", fields: [] });
    s.apis["put-api-invoices-id"].db[0].fields.push({ name: "paid_at", example: "today", meaning: "When it was paid." });
    s.tables.invoices.fields.due_on = "When it is due.";
    s.tables.ghosts = { about: "None.", fields: {} };
    const msg = refusal(() => save(s));
    expect(msg).toContain('[database] apis.post-api-invoices.db[1].table: this API does not touch "customers"');
    expect(msg).toContain('[database] apis.put-api-invoices-id.db[0].fields: "paid_at" is not a column of "invoices"');
    expect(msg).toContain('[database] tables.invoices.fields: "due_on" is not a column of "invoices"');
    expect(msg).toContain('[database] tables: no table "ghosts"');
  });

  it("5. errors: a code not in the API's code is refused", () => {
    const s = story();
    s.apis["put-api-invoices-id"].errors.push({ code: "INVOICE_LOCKED", meaning: "Locked." });
    expect(refusal(() => save(s))).toContain('[errors] apis.put-api-invoices-id.errors[2].code: "INVOICE_LOCKED" is not in this API\'s code (its codes: "INVOICE_STALE", "409")');
  });

  it("6. plain words: code words in the overview are refused and quoted", () => {
    const s = story();
    s.does[0] = "Adds POST /api/invoices in invoices_controller.ts";
    s.journey[1].happens = "The changeTotal() call bumps version and total_c.";
    const msg = refusal(() => save(s));
    expect(msg).toContain('[plain words] does[0]: say it without code words: "POST", "/api/invoices", "invoices_controller.ts"');
    expect(msg).toContain('[plain words] journey[1].happens: say it without code words: "total_c", "changeTotal", "()"');
    expect(jargonIn("Asha opens the invoices, e.g. last month's.", ["invoices", "total_c"])).toEqual([]);
  });

  it("7. lengths and counts: too long, too many, too few and empty are refused", () => {
    const s = story();
    s.does = ["Only one bullet"];
    s.journey[0].happens = "word ".repeat(41).trim();
    s.apis["post-api-invoices"].title = "";
    s.apis["post-api-invoices"].steps = [s.apis["post-api-invoices"].steps[0]];
    s.journey[2].beforeFrom = undefined;
    const msg = refusal(() => save(s));
    expect(msg).toContain("[count] does: 1 given, 2–5 expected");
    expect(msg).toContain("[length] journey[0].happens: 41 words, at most 40");
    expect(msg).toContain("[length] apis.post-api-invoices.title: is empty");
    expect(msg).toContain("[count] apis.post-api-invoices.steps: 1 given, 2–8 expected");
    expect(msg).toContain('[count] journey[2].beforeFrom: "before" needs the source ids it comes from');
  });

  it("8. request example: keys the code does not read are a warning, not a refusal", () => {
    const s = story();
    s.apis["post-api-invoices"].example.request = '{ "customer_id": 42, "total_c": 129900, "currency": "INR" }';
    const res = save(s);
    expect(res.warnings).toEqual(['apis.post-api-invoices.example.request: "currency" is not among the fields the code reads ("customer_id", "total_c").']);
    s.apis["post-api-invoices"].example.request = 'POST /api/invoices\nAuthorization: Bearer made-up\n{ "customer_id": 42, "total_c": 129900, "currency": "INR" }';
    expect(save(s).warnings).toEqual(['apis.post-api-invoices.example.request: "currency" is not among the fields the code reads ("customer_id", "total_c").']);
  });

  it("whatItDoes or a story is needed", () => {
    expect(refusal(() => savePrReview(root, { head: packet.head }))).toContain("give whatItDoes, or a story");
  });
});
