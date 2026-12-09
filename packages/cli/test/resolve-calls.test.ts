import { describe, expect, it } from "vitest";
import { buildFileCodeIndex } from "../src/linker/code-index.js";
import type { RepoCodeIndex } from "../src/linker/code-index.js";
import { BUILTIN_METHOD_NAMES, createCallResolver, isTestFile, MAX_DEPTH, walkCalls, walkCallers } from "../src/linker/resolve-calls.js";
import type { CallResolver, SymbolRef } from "../src/linker/resolve-calls.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parsed } from "./adapter-helpers.js";
import { makeRepo } from "./helpers.js";

function repoOf(files: Record<string, string>): { index: RepoCodeIndex; files: Set<string> } {
  const index: RepoCodeIndex = new Map();
  for (const [rel, code] of Object.entries(files)) index.set(rel, buildFileCodeIndex(parsed(rel, code)));
  return { index, files: new Set(Object.keys(files)) };
}

function resolverOf(files: Record<string, string>): CallResolver {
  const { index, files: fileSet } = repoOf(files);
  return createCallResolver({ repo: "api", index, files: fileSet, aliases: [] });
}

function ref(file: string, symbol: string): SymbolRef {
  return { repo: "api", file, symbol };
}

function siteAt(resolver: CallResolver, file: string, symbol: string) {
  // helper for tests that only check the first/only call site of a symbol
  const calls = resolver.callsFrom({ repo: "api", file, symbol });
  return calls[0] ?? null;
}

const CUSTOMER_SERVICE = `
  export class CustomerService {
    create(data: unknown) { return data; }
    find(id: number) { return { id }; }
  }
`;
const AUDIT_SERVICE = `
  export class AuditService {
    log(action: string) { return action; }
  }
`;

describe("createCallResolver", () => {
  it("resolves a plain call to a local top-level function", () => {
    const resolver = resolverOf({
      "a.ts": `
        function helper() { return 1; }
        export function run() { return helper(); }
      `,
    });
    const rc = siteAt(resolver, "a.ts", "run");
    expect(rc).toMatchObject({ target: { file: "a.ts", symbol: "helper" }, confidence: "exact", via: "local" });
  });

  it("resolves a direct named import", () => {
    const resolver = resolverOf({
      "lib/greet.ts": `export function greet(name: string) { return "hi " + name; }`,
      "controllers/run.ts": `
        import { greet } from "../lib/greet.js";
        export function run() { return greet("Ada"); }
      `,
    });
    const rc = siteAt(resolver, "controllers/run.ts", "run");
    expect(rc).toMatchObject({ target: { file: "lib/greet.ts", symbol: "greet" }, confidence: "exact", via: "import" });
  });
});

describe("barrels (export * / export {x} from, <=3 hops)", () => {
  const files = {
    "services/customer-service.ts": CUSTOMER_SERVICE,
    "services/grouped.ts": `export * from "./customer-service.js";`,
    "services/index.ts": `export * from "./grouped.js";`,
    "controllers/customers-controller.ts": `
      import { CustomerService } from "../services/index.js";
      export class CustomersController {
        store() { return new CustomerService().create({}); }
      }
    `,
  };

  it("chases export * through two re-export hops to the declaring class method", () => {
    const resolver = resolverOf(files);
    const rc = siteAt(resolver, "controllers/customers-controller.ts", "CustomersController.store");
    expect(rc).toMatchObject({
      target: { file: "services/customer-service.ts", symbol: "CustomerService.create" },
      confidence: "exact",
      via: "new",
    });
  });

  it("resolveExport follows the same chain directly", () => {
    const resolver = resolverOf(files);
    expect(resolver.resolveExport("services/index.ts", "CustomerService.create")).toEqual({
      repo: "api",
      file: "services/customer-service.ts",
      symbol: "CustomerService.create",
    });
  });

  it("resolves a renamed named re-export (export { x as y } from)", () => {
    const resolver = resolverOf({
      "services/audit-service.ts": AUDIT_SERVICE,
      "services/audit.ts": `export { AuditService as Audit } from "./audit-service.js";`,
      "controllers/notify.ts": `
        import { Audit } from "../services/audit.js";
        export class NotifyController {
          run() { return new Audit().log("hi"); }
        }
      `,
    });
    const rc = siteAt(resolver, "controllers/notify.ts", "NotifyController.run");
    expect(rc).toMatchObject({
      target: { file: "services/audit-service.ts", symbol: "AuditService.log" },
      confidence: "exact",
      via: "new",
    });
  });
});

describe("renamed / namespace / require imports", () => {
  it("resolves new X().m() through a renamed named import", () => {
    const resolver = resolverOf({
      "services/audit-service.ts": AUDIT_SERVICE,
      "controllers/notify.ts": `
        import { AuditService as Audit } from "../services/audit-service.js";
        export class NotifyController {
          run() { return new Audit().log("hi"); }
        }
      `,
    });
    const rc = siteAt(resolver, "controllers/notify.ts", "NotifyController.run");
    expect(rc).toMatchObject({
      target: { file: "services/audit-service.ts", symbol: "AuditService.log" },
      confidence: "exact",
      via: "new",
    });
  });

  it("resolves a namespace import's member call (ns.f())", () => {
    const resolver = resolverOf({
      "lib/format.ts": `export function formatName(name: string) { return name.trim(); }`,
      "controllers/fmt.ts": `
        import * as Format from "../lib/format.js";
        export class FmtController {
          run(name: string) { return Format.formatName(name); }
        }
      `,
    });
    const rc = siteAt(resolver, "controllers/fmt.ts", "FmtController.run");
    expect(rc).toMatchObject({ target: { file: "lib/format.ts", symbol: "formatName" }, confidence: "exact", via: "import" });
  });

  it("resolves new X().m() through a destructured require() rename", () => {
    const resolver = resolverOf({
      "services/customer-service.ts": CUSTOMER_SERVICE,
      "controllers/legacy.ts": `
        const { CustomerService: CS } = require("../services/customer-service.js");
        export class LegacyController {
          run(id: number) { return new CS().find(id); }
        }
      `,
    });
    const rc = siteAt(resolver, "controllers/legacy.ts", "LegacyController.run");
    expect(rc).toMatchObject({
      target: { file: "services/customer-service.ts", symbol: "CustomerService.find" },
      confidence: "exact",
      via: "new",
    });
  });
});

describe("this.svc DI (property initializer and constructor parameter property)", () => {
  it("resolves this.svc.m() where svc is a class-field initializer (new AuditService())", () => {
    const resolver = resolverOf({
      "services/audit-service.ts": AUDIT_SERVICE,
      "services/notification-service.ts": `
        import { AuditService } from "./audit-service.js";
        export class NotificationService {
          private audit = new AuditService();
          notify() { return this.audit.log("notified"); }
        }
      `,
    });
    const rc = siteAt(resolver, "services/notification-service.ts", "NotificationService.notify");
    expect(rc).toMatchObject({
      target: { file: "services/audit-service.ts", symbol: "AuditService.log" },
      confidence: "exact",
      via: "di",
    });
  });

  it("resolves this.svc.m() where svc is a constructor parameter property (Nest/Adonis DI)", () => {
    const resolver = resolverOf({
      "services/customer-service.ts": CUSTOMER_SERVICE,
      "controllers/orders.ts": `
        import { CustomerService } from "../services/customer-service.js";
        export class OrdersController {
          constructor(private customers: CustomerService) {}
          audit() { return true; }
          store() {
            this.audit();
            return this.customers.create({ name: "Ada" });
          }
        }
      `,
    });
    const storeCalls = resolver.callsFrom({ repo: "api", file: "controllers/orders.ts", symbol: "OrdersController.store" });
    expect(storeCalls).toEqual([
      expect.objectContaining({
        target: { repo: "api", file: "controllers/orders.ts", symbol: "OrdersController.audit" },
        confidence: "exact",
        via: "this",
      }),
      expect.objectContaining({
        target: { repo: "api", file: "services/customer-service.ts", symbol: "CustomerService.create" },
        confidence: "exact",
        via: "di",
      }),
    ]);
  });
});

describe("unique-method guess fallback and object-literal services", () => {
  it("guesses a method call on an unresolvable receiver when the method name is unique repo-wide", () => {
    const resolver = resolverOf({
      "services/weird-service.ts": `export class WeirdService { uniqueOp() { return 1; } }`,
      "controllers/unknown.ts": `
        export class UnknownController {
          run(weirdService: any) { return weirdService.uniqueOp(); }
        }
      `,
    });
    const rc = siteAt(resolver, "controllers/unknown.ts", "UnknownController.run");
    expect(rc).toMatchObject({
      target: { file: "services/weird-service.ts", symbol: "WeirdService.uniqueOp" },
      confidence: "guess",
      via: "unique-method",
    });
  });

  it("0.7 §4: no name-only guess onto a class the caller never imports (`request.params()` onto Schedule.params)", () => {
    const resolver = resolverOf({
      "services/invoice-schedule.ts": `export class InvoiceSchedule { private static async params() { return {}; } static async run() { return this.params(); } }`,
      "controllers/webhooks.ts": `
        import type { HttpContext } from "@adonisjs/core/http";
        export class WebhooksController {
          async handle(request: HttpContext["request"]) { return request.params(); }
          async other(svc: any) { return svc.params(); }
        }
      `,
    });
    expect(siteAt(resolver, "controllers/webhooks.ts", "WebhooksController.handle")).toBeNull();
    expect(siteAt(resolver, "controllers/webhooks.ts", "WebhooksController.other")).toBeNull();
    // The class's own `this.params()` is still exact.
    expect(siteAt(resolver, "services/invoice-schedule.ts", "InvoiceSchedule.run")).toMatchObject({ target: { symbol: "InvoiceSchedule.params" }, confidence: "exact" });
  });

  it("0.7 §4: still guesses onto a class with a second signal: an import of it or its file, or a receiver named like it", () => {
    const schedule = `export class InvoiceSchedule { static async reminderSettings() { return {}; } }`;
    const viaType = resolverOf({
      "services/invoice-schedule.ts": schedule,
      "controllers/a.ts": `import type { InvoiceSchedule } from "../services/invoice-schedule";\nexport function a(svc: any) { return svc.reminderSettings(); }`,
    });
    expect(siteAt(viaType, "controllers/a.ts", "a")).toMatchObject({ target: { symbol: "InvoiceSchedule.reminderSettings" }, confidence: "guess", via: "unique-method" });
    const viaFile = resolverOf({
      "services/invoice-schedule.ts": `${schedule}\nexport const DEFAULTS = {};`,
      "controllers/b.ts": `import { DEFAULTS } from "../services/invoice-schedule";\nexport function b(svc: any) { return svc.reminderSettings(DEFAULTS); }`,
    });
    expect(siteAt(viaFile, "controllers/b.ts", "b")).toMatchObject({ target: { symbol: "InvoiceSchedule.reminderSettings" }, confidence: "guess" });
    const viaName = resolverOf({
      "services/invoice-schedule.ts": schedule,
      "controllers/c.ts": `export class C { constructor(private _invoiceSchedule) {} c() { return this._invoiceSchedule.reminderSettings(); } }`,
    });
    expect(siteAt(viaName, "controllers/c.ts", "C.c")).toMatchObject({ target: { symbol: "InvoiceSchedule.reminderSettings" }, confidence: "guess" });
  });

  it("does not guess for a chained receiver (a.b.c()), only for a simple identifier receiver", () => {
    const resolver = resolverOf({
      "services/invoice-service.ts": `export const invoiceService = { issue(data: unknown) { return data; } };`,
      "workers/notify.ts": `
        export async function handleEmail(prisma: any) { return prisma.emailLog.issue({}); }
        export async function viaCall(make: any) { return make().issue({}); }
        export async function viaElement(o: any) { return o["x"].issue({}); }
        export async function simple(svc: any) { return svc.issue({}); }
      `,
    });
    expect(siteAt(resolver, "workers/notify.ts", "handleEmail")).toBeNull();
    expect(resolver.callsFrom({ repo: "api", file: "workers/notify.ts", symbol: "viaCall" }).map((c) => c.target.symbol)).toEqual([]);
    expect(resolver.callsFrom({ repo: "api", file: "workers/notify.ts", symbol: "viaElement" }).map((c) => c.target.symbol)).toEqual([]);
    expect(siteAt(resolver, "workers/notify.ts", "simple")).toMatchObject({
      target: { file: "services/invoice-service.ts", symbol: "invoiceService.issue" }, confidence: "guess", via: "unique-method",
    });
  });

  it("does not guess when the method name is ambiguous repo-wide", () => {
    const resolver = resolverOf({
      "services/a.ts": `export class A { run() { return 1; } }`,
      "services/b.ts": `export class B { run() { return 2; } }`,
      "controllers/c.ts": `
        export class C { call(svc: any) { return svc.run(); } }
      `,
    });
    const rc = siteAt(resolver, "controllers/c.ts", "C.call");
    expect(rc).toBeNull();
  });

  it("resolves svc.m() where svc is an imported object-literal service", () => {
    const resolver = resolverOf({
      "services/invoice-service.ts": `
        export const invoiceService = {
          create(data: unknown) { return data; },
          markPaid(id: number) { return id; },
        };
      `,
      "controllers/invoices.ts": `
        import { invoiceService } from "../services/invoice-service.js";
        export class InvoicesController {
          store() { return invoiceService.create({}); }
        }
      `,
    });
    const rc = siteAt(resolver, "controllers/invoices.ts", "InvoicesController.store");
    expect(rc).toMatchObject({
      target: { file: "services/invoice-service.ts", symbol: "invoiceService.create" },
      confidence: "exact",
      via: "object",
    });
  });
});

describe("walkCalls: depth-6 limit and cycle guard", () => {
  it("stops expanding at MAX_DEPTH (6 hops from the start)", () => {
    const resolver = resolverOf({
      "chain/steps.ts": `
        export function step0() { return step1(); }
        export function step1() { return step2(); }
        export function step2() { return step3(); }
        export function step3() { return step4(); }
        export function step4() { return step5(); }
        export function step5() { return step6(); }
        export function step6() { return step7(); }
        export function step7() { return 0; }
      `,
    });
    const steps = walkCalls(resolver, ref("chain/steps.ts", "step0"));
    expect(MAX_DEPTH).toBe(6);
    expect(steps).toHaveLength(7); // step0..step6 (depth 0..6); step7 is never reached
    expect(steps.map((s) => s.ref.symbol)).not.toContain("step7");
    expect(steps[steps.length - 1]).toMatchObject({ ref: { symbol: "step6" }, depth: 6 });
  });

  it("does not loop forever on a call cycle", () => {
    const resolver = resolverOf({
      "chain/cycle.ts": `
        export function ping() { return pong(); }
        export function pong() { return ping(); }
      `,
    });
    const steps = walkCalls(resolver, ref("chain/cycle.ts", "ping"));
    expect(steps.map((s) => s.ref.symbol)).toEqual(["ping", "pong"]);
  });
});

describe("callersOf / walkCallers", () => {
  it("finds the resolved caller of a method (reverse edge)", () => {
    const resolver = resolverOf({
      "services/customer-service.ts": CUSTOMER_SERVICE,
      "controllers/customers.ts": `
        import { CustomerService } from "../services/customer-service.js";
        export class CustomersController {
          store() { return new CustomerService().create({}); }
        }
      `,
    });
    const target = ref("services/customer-service.ts", "CustomerService.create");
    const callers = resolver.callersOf(target);
    expect(callers).toHaveLength(1);
    expect(callers[0]!.from).toEqual(ref("controllers/customers.ts", "CustomersController.store"));

    const steps = walkCallers(resolver, target);
    expect(steps.map((s) => s.ref.symbol)).toEqual(["CustomerService.create", "CustomersController.store"]);
  });
});

describe("fileIndex", () => {
  it("returns the cached per-file index, or undefined for an unknown file", () => {
    const resolver = resolverOf({ "services/customer-service.ts": CUSTOMER_SERVICE });
    expect(resolver.fileIndex("services/customer-service.ts")?.symbols.map((s) => s.name)).toContain("CustomerService.create");
    expect(resolver.fileIndex("nope.ts")).toBeUndefined();
  });
});

describe("createCallResolver — module-level singletons", () => {
  it("resolves svc.method() inside a function to a module-level `const svc = new Svc()`", () => {
    const resolver = resolverOf({
      "services/customer-service.ts": CUSTOMER_SERVICE,
      "controllers/customers.ts": `
        import { CustomerService } from "../services/customer-service.js";
        const svc = new CustomerService();
        export function show(id: number) { return svc.find(id); }
      `,
    });
    const rc = siteAt(resolver, "controllers/customers.ts", "show");
    expect(rc).toMatchObject({
      target: { file: "services/customer-service.ts", symbol: "CustomerService.find" }, confidence: "exact", via: "new",
    });
  });
});

describe("review fixes", () => {
  it("1: export * never forwards default", () => {
    const resolver = resolverOf({
      "lib/star.ts": `export default function starDefault() { return 1; }`,
      "lib/barrel.ts": `export * from "./star.js";`,
      "controllers/d.ts": `
        import D from "../lib/barrel.js";
        export function run() { return D(); }
      `,
    });
    expect(siteAt(resolver, "controllers/d.ts", "run")).toBeNull();
    expect(resolver.resolveExport("lib/barrel.ts", "default")).toBeNull();
  });

  it("1b: export * never forwards a default class (new D().m() through the barrel)", () => {
    const resolver = resolverOf({
      "lib/star.ts": `export default class Star { m() { return 1; } }`,
      "lib/other.ts": `export class Other { m() { return 2; } }`,
      "lib/barrel.ts": `export * from "./star.js";`,
      "controllers/d.ts": `
        import D from "../lib/barrel.js";
        export function run() { return new D().m(); }
      `,
    });
    expect(siteAt(resolver, "controllers/d.ts", "run")).toBeNull();
  });

  it("2: renamed default re-export of a class resolves to the default class's method", () => {
    const resolver = resolverOf({
      "ui/button.ts": `export default class Button { click() { return 1; } }`,
      "ui/index.ts": `export { default as Button } from "./button.js";`,
      "pages/home.ts": `
        import { Button } from "../ui/index.js";
        export function run() { return new Button().click(); }
      `,
    });
    expect(siteAt(resolver, "pages/home.ts", "run")).toMatchObject({
      target: { file: "ui/button.ts", symbol: "Button.click" }, confidence: "exact", via: "new",
    });
  });

  it("2b: renamed default re-export of an anonymous default class", () => {
    const resolver = resolverOf({
      "ui/button.ts": `export default class { click() { return 1; } }`,
      "ui/index.ts": `export { default as Button } from "./button.js";`,
      "pages/home.ts": `
        import { Button } from "../ui/index.js";
        export function run() { return new Button().click(); }
      `,
    });
    expect(siteAt(resolver, "pages/home.ts", "run")).toMatchObject({
      target: { file: "ui/button.ts", symbol: "<anonymous>.click" }, confidence: "exact", via: "new",
    });
  });

  it("3: export { a as b } resolves import { b } to a", () => {
    const resolver = resolverOf({
      "lib/x.ts": `function a() { return 1; } export { a as b };`,
      "c.ts": `import { b } from "./lib/x.js"; export function run() { return b(); }`,
    });
    expect(siteAt(resolver, "c.ts", "run")).toMatchObject({
      target: { file: "lib/x.ts", symbol: "a" }, confidence: "exact", via: "import",
    });
  });

  it("3b: module.exports = { b: impl } resolves import { b } to impl", () => {
    const resolver = resolverOf({
      "lib/x.js": `function impl() { return 1; } module.exports = { b: impl };`,
      "c.ts": `import { b } from "./lib/x.js"; export function run() { return b(); }`,
    });
    expect(siteAt(resolver, "c.ts", "run")).toMatchObject({
      target: { file: "lib/x.js", symbol: "impl" }, confidence: "exact", via: "import",
    });
  });

  it("3c: export { Svc as Service } resolves new Service().m() to Svc.m", () => {
    const resolver = resolverOf({
      "lib/svc.ts": `class Svc { m() { return 1; } } export { Svc as Service };`,
      "c.ts": `import { Service } from "./lib/svc.js"; export function run() { return new Service().m(); }`,
    });
    expect(siteAt(resolver, "c.ts", "run")).toMatchObject({
      target: { file: "lib/svc.ts", symbol: "Svc.m" }, confidence: "exact", via: "new",
    });
  });

  it("3d: export { a, a as b } still resolves import { a } (and { b }) to a", () => {
    const resolver = resolverOf({
      "lib/x.ts": `function a() { return 1; } export { a, a as b };`,
      "c.ts": `import { a } from "./lib/x.js"; export function run() { return a(); }`,
      "d.ts": `import { b } from "./lib/x.js"; export function run() { return b(); }`,
    });
    expect(siteAt(resolver, "c.ts", "run")).toMatchObject({ target: { file: "lib/x.ts", symbol: "a" }, confidence: "exact" });
    expect(siteAt(resolver, "d.ts", "run")).toMatchObject({ target: { file: "lib/x.ts", symbol: "a" }, confidence: "exact" });
  });

  describe("6: a symbol is reachable only under the names it is exported as", () => {
    const exactTarget = (resolver: CallResolver, file: string, symbol: string) =>
      resolver.callsFrom(ref(file, symbol)).find((c) => c.confidence === "exact") ?? null;

    it("export { a as b } + import { a } does not resolve", () => {
      const resolver = resolverOf({
        "lib/x.ts": `function a() { return 1; } export { a as b };`,
        "c.ts": `import { a } from "./lib/x.js"; export function run() { return a(); }`,
      });
      expect(exactTarget(resolver, "c.ts", "run")).toBeNull();
    });

    it("export default function foo + import { foo } does not resolve", () => {
      const resolver = resolverOf({
        "lib/x.ts": `export default function foo() { return 1; }`,
        "c.ts": `import { foo } from "./lib/x.js"; export function run() { return foo(); }`,
      });
      expect(exactTarget(resolver, "c.ts", "run")).toBeNull();
    });

    it("module.exports = { b: impl } + import { impl } does not resolve", () => {
      const resolver = resolverOf({
        "lib/x.js": `function impl() { return 1; } module.exports = { b: impl };`,
        "c.ts": `import { impl } from "./lib/x.js"; export function run() { return impl(); }`,
      });
      expect(exactTarget(resolver, "c.ts", "run")).toBeNull();
    });

    it("export { Svc as Service } + import { Svc } does not resolve new Svc().m() exactly", () => {
      const resolver = resolverOf({
        "lib/svc.ts": `class Svc { m() { return 1; } } export { Svc as Service };`,
        "c.ts": `import { Svc } from "./lib/svc.js"; export function run() { return new Svc().m(); }`,
      });
      expect(exactTarget(resolver, "c.ts", "run")).toBeNull();
    });

    it("import * as ns + ns.foo() where foo is only the default export does not resolve", () => {
      const resolver = resolverOf({
        "lib/x.ts": `export default function foo() { return 1; }`,
        "c.ts": `import * as ns from "./lib/x.js"; export function run() { return ns.foo(); }`,
      });
      expect(exactTarget(resolver, "c.ts", "run")).toBeNull();
    });
  });

  it("4: const svc = require('./x'); svc.list() resolves to exports.list", () => {
    const resolver = resolverOf({
      "services/x.js": `module.exports = { list() { return []; } };`,
      "controllers/c.js": `
        const svc = require("../services/x.js");
        function run() { return svc.list(); }
      `,
      "services/y.js": `class Other { list() { return 1; } }`,
    });
    expect(siteAt(resolver, "controllers/c.js", "run")).toMatchObject({
      target: { file: "services/x.js", symbol: "exports.list" }, confidence: "exact",
    });
  });

  it("4b: const CS = require('./x'); new CS().m() resolves to the class exported via module.exports = CS", () => {
    const resolver = resolverOf({
      "services/cs.js": `class CS { m() { return 1; } } module.exports = CS;`,
      "services/other.js": `class Other { m() { return 2; } }`,
      "controllers/c.js": `
        const CS = require("../services/cs.js");
        function run() { return new CS().m(); }
      `,
    });
    expect(siteAt(resolver, "controllers/c.js", "run")).toMatchObject({
      target: { file: "services/cs.js", symbol: "CS.m" }, confidence: "exact", via: "new",
    });
  });

  it("4d: module.exports = obj (declared separately) resolves require().list() and default import x.list() to obj.list", () => {
    const resolver = resolverOf({
      "services/x.js": `const obj = { list() { return []; } };\nmodule.exports = obj;`,
      "services/y.js": `const other = { list() { return 1; } };`,
      "controllers/c.js": `
        const svc = require("../services/x.js");
        function run() { return svc.list(); }
      `,
      "controllers/d.ts": `import x from "../services/x.js"; export function go() { return x.list(); }`,
    });
    expect(siteAt(resolver, "controllers/c.js", "run")).toMatchObject({
      target: { file: "services/x.js", symbol: "obj.list" }, confidence: "exact",
    });
    expect(siteAt(resolver, "controllers/d.ts", "go")).toMatchObject({
      target: { file: "services/x.js", symbol: "obj.list" }, confidence: "exact",
    });
  });

  it("4e: inline CommonJS exports and module.exports = class resolve exactly", () => {
    const resolver = resolverOf({
      "services/x.js": `exports.list = function () { return []; };`,
      "services/r.js": `module.exports = class Repo { find() { return 1; } };`,
      "services/o.js": `class Other { find() { return 2; } list() { return 3; } }`,
      "controllers/c.js": `
        const svc = require("../services/x.js");
        const Repo = require("../services/r.js");
        function run() { return svc.list(); }
        function get() { return new Repo().find(); }
      `,
    });
    expect(siteAt(resolver, "controllers/c.js", "run")).toMatchObject({
      target: { file: "services/x.js", symbol: "list" }, confidence: "exact",
    });
    expect(siteAt(resolver, "controllers/c.js", "get")).toMatchObject({
      target: { file: "services/r.js", symbol: "Repo.find" }, confidence: "exact",
    });
  });

  it("4c: default import of an `export default {}` object resolves svc.m() to default.m", () => {
    const resolver = resolverOf({
      "services/x.ts": `export default { list() { return []; } };`,
      "services/y.ts": `export class Y { list() { return 1; } }`,
      "controllers/c.ts": `import svc from "../services/x.js"; export function run() { return svc.list(); }`,
    });
    expect(siteAt(resolver, "controllers/c.ts", "run")).toMatchObject({
      target: { file: "services/x.ts", symbol: "default.list" }, confidence: "exact",
    });
  });

  it("5: callersOf / walkCallers are independent of index insertion order", () => {
    const filesA: Record<string, string> = {
      "lib/t.ts": `export function target() { return 1; }`,
      "b/caller.ts": `import { target } from "../lib/t.js"; export function zeta() { return target(); } export function alpha() { return target(); }`,
      "a/caller.ts": `import { target } from "../lib/t.js"; export function beta() { target(); return target(); }`,
    };
    const filesB: Record<string, string> = Object.fromEntries(Object.entries(filesA).reverse());
    const r1 = resolverOf(filesA);
    const r2 = resolverOf(filesB);
    const t = ref("lib/t.ts", "target");
    const c1 = r1.callersOf(t);
    expect(c1.map((c) => `${c.from.file}#${c.from.symbol}:${c.call.site.line}`)).toEqual([
      "a/caller.ts#beta:1", "a/caller.ts#beta:1", "b/caller.ts#alpha:1", "b/caller.ts#zeta:1",
    ]);
    expect(r2.callersOf(t)).toEqual(c1);
    expect(walkCallers(r2, t)).toEqual(walkCallers(r1, t));
  });

  it("6: no unique-method guess for bare identifier calls", () => {
    const resolver = resolverOf({
      "services/s.ts": `export class S { next() { return 1; } }`,
      "c.ts": `export function run() { return next(); }`,
    });
    expect(siteAt(resolver, "c.ts", "run")).toBeNull();
  });

  it("8: this.m() inside an object-literal method resolves to the sibling object-method", () => {
    const resolver = resolverOf({
      "services/inv.ts": `
        export const invoiceService = {
          create(d: unknown) { return this.validate(d); },
          validate(d: unknown) { return d; },
        };
      `,
      "services/other.ts": `export class Other { validate() { return 1; } }`,
    });
    expect(siteAt(resolver, "services/inv.ts", "invoiceService.create")).toMatchObject({
      target: { file: "services/inv.ts", symbol: "invoiceService.validate" }, confidence: "exact", via: "this",
    });
  });

  it("9: static call on an imported class is via import (barrel when re-exported)", () => {
    const resolver = resolverOf({
      "lib/util.ts": `export class Util { static make() { return 1; } }`,
      "lib/index.ts": `export * from "./util.js";`,
      "c.ts": `import { Util } from "./lib/util.js"; export function run() { return Util.make(); }`,
      "d.ts": `import { Util } from "./lib/index.js"; export function run() { return Util.make(); }`,
    });
    expect(siteAt(resolver, "c.ts", "run")).toMatchObject({
      target: { file: "lib/util.ts", symbol: "Util.make" }, confidence: "exact", via: "import",
    });
    expect(siteAt(resolver, "d.ts", "run")).toMatchObject({
      target: { file: "lib/util.ts", symbol: "Util.make" }, confidence: "exact", via: "barrel",
    });
  });
});

describe("createCallResolver — only real bindings resolve bare identifiers", () => {
  it("A: exports.fetch = function wrapping the global fetch does not link to itself", () => {
    const resolver = resolverOf({ "a.js": `exports.fetch = function (u) { return fetch(u); };` });
    expect(resolver.callsFrom(ref("a.js", "fetch"))).toEqual([]);
  });

  it("B: exports.find wrapping an imported find resolves to the import", () => {
    const resolver = resolverOf({
      "db.ts": `export function find(id) { return id; }`,
      "b.ts": `
        import { find } from "./db.js";
        exports.find = function (id) { return find(id); };
      `,
    });
    expect(siteAt(resolver, "b.ts", "find")).toMatchObject({
      target: { file: "db.ts", symbol: "find" }, confidence: "exact", via: "import",
    });
  });

  it("C: the own name of module.exports = function main is not in module scope", () => {
    const resolver = resolverOf({ "c.js": `module.exports = function main() {};\nfunction run() { main(); }` });
    expect(resolver.callsFrom(ref("c.js", "run"))).toEqual([]);
  });

  it("D: the own name of a function expression passed as a value is not in module scope", () => {
    const resolver = resolverOf({ "d.js": `foo({ cb: function named() {} });\nfunction run() { named(); }` });
    expect(resolver.callsFrom(ref("d.js", "run"))).toEqual([]);
  });

  it("a declared function and a same-named CJS export: the bare call resolves to the declaration", () => {
    const resolver = resolverOf({ "f.js": `function list() { return 1; }\nexports.list = function () { return list(); };` });
    const idx = resolver.fileIndex("f.js")!;
    expect(idx.symbols.filter((s) => s.name === "list").map((s) => s.binding)).toEqual([true, false]);
    const calls = resolver.callsFrom(ref("f.js", "list"));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ target: { file: "f.js", symbol: "list" }, confidence: "exact", via: "local" });
    expect(calls[0]!.target).toEqual(ref("f.js", "list"));
    // the target is the declaration (line 1), not the CJS export (line 2)
    expect(idx.symbols.find((s) => s.name === "list" && s.binding)!.lines).toEqual([1, 1]);
  });
});

describe("no unique-method guess onto an external type (Task 12 review fix 5)", () => {
  const USERS_REPO = `export class UsersRepo { findActiveUser(id: number) { return id; } }`;

  it("this.field.m() on a field typed with a library class (Repository<User>) stays unresolved", () => {
    const resolver = resolverOf({
      "repos/users.ts": USERS_REPO,
      "svc.ts": `
        import { Repository } from "typeorm";
        export class UserService {
          constructor(private repo: Repository<User>) {}
          get(id: number) { return this.repo.findActiveUser(id); }
        }
      `,
    });
    expect(siteAt(resolver, "svc.ts", "UserService.get")).toBeNull();
  });

  it("the same with a type-only import", () => {
    const resolver = resolverOf({
      "repos/users.ts": USERS_REPO,
      "svc.ts": `
        import type { Repository } from "typeorm";
        export class UserService {
          constructor(private repo: Repository<User>) {}
          get(id: number) { return this.repo.findActiveUser(id); }
        }
      `,
    });
    expect(siteAt(resolver, "svc.ts", "UserService.get")).toBeNull();
  });

  it("this.field.m() on a field typed with a global class stays unresolved", () => {
    const resolver = resolverOf({
      "repos/users.ts": USERS_REPO,
      "svc.ts": `export class C { private m: Map<string, number> = new Map(); run() { return this.m.findActiveUser("x"); } }`,
    });
    expect(siteAt(resolver, "svc.ts", "C.run")).toBeNull();
  });

  it("still guesses when the field has no usable type", () => {
    const resolver = resolverOf({
      "repos/users.ts": USERS_REPO,
      "svc.ts": `export class C { constructor(private usersRepo) {} run() { return this.usersRepo.findActiveUser(1); } }`,
    });
    expect(siteAt(resolver, "svc.ts", "C.run")).toMatchObject({ target: { symbol: "UsersRepo.findActiveUser" }, confidence: "guess" });
  });

  it("still guesses when the field's type is a repo class without that method (it may be inherited)", () => {
    const resolver = resolverOf({
      "repos/users.ts": USERS_REPO,
      "repos/base.ts": `export class BaseRepo {}`,
      "svc.ts": `
        import { BaseRepo } from "./repos/base.js";
        export class C { constructor(private usersRepo: BaseRepo) {} run() { return this.usersRepo.findActiveUser(1); } }
      `,
    });
    expect(siteAt(resolver, "svc.ts", "C.run")).toMatchObject({ target: { symbol: "UsersRepo.findActiveUser" }, confidence: "guess" });
  });

  it("new X().m() on an imported library class or a global class stays unresolved", () => {
    const resolver = resolverOf({
      "repos/users.ts": USERS_REPO,
      "a.ts": `import { Client } from "some-lib"; export function run() { return new Client().findActiveUser(1); }`,
      "b.ts": `export function run() { return new Map().findActiveUser(1); }`,
    });
    expect(siteAt(resolver, "a.ts", "run")).toBeNull();
    expect(siteAt(resolver, "b.ts", "run")).toBeNull();
  });
});

describe("JSX references (H3)", () => {
  it("resolves a jsx-ref like a call, at most param, via jsx-ref, and callersOf follows it", () => {
    const resolver = resolverOf({
      "src/app/create/page.tsx": `
export default function Draft() {
  const submitData = async () => { await fetch("/api/post", { method: "POST" }) }
  return <form onSubmit={submitData} />
}
`,
    });
    const callers = resolver.callersOf(ref("src/app/create/page.tsx", "submitData"));
    expect(callers).toHaveLength(1);
    expect(callers[0]!.from.symbol).toBe("Draft");
    expect(callers[0]!.call).toMatchObject({ confidence: "param", via: "jsx-ref" });
  });

  it("follows a component tag to an imported component (param)", () => {
    const resolver = resolverOf({
      "src/components/PostDetails.tsx": `export default function PostDetails() { return null }`,
      "src/app/p/page.tsx": `
import PostDetails from "../../components/PostDetails";
export default async function Post() { return <PostDetails {...post} /> }
`,
    });
    const steps = walkCallers(resolver, ref("src/components/PostDetails.tsx", "PostDetails"));
    expect(steps.map((s) => [s.ref.symbol, s.via?.confidence])).toEqual([["PostDetails", undefined], ["Post", "param"]]);
  });

  it("never guesses a jsx-ref onto a same-named method elsewhere", () => {
    const resolver = resolverOf({
      "src/styles.ts": `export const theme = { button() { return 1 } }`,
      "src/page.tsx": `
import styles from "./Post.module.css";
export default function Page() { return <button className={styles.button} /> }
`,
    });
    expect(resolver.callersOf(ref("src/styles.ts", "theme.button"))).toEqual([]);
  });
});

describe("default-export object calls (H3b)", () => {
  const AGENT = `
const requests = { get: (url) => fetch(url) };
const Articles = {
  all: (page) => requests.get("/articles"),
  get: (slug) => requests.get("/articles/" + slug),
};
const Auth = { current: () => requests.get("/user") };
const Tags = { getAll: () => requests.get("/tags") };
export default {
  Articles,
  Auth,
  Labels: Tags,
  setToken: (t) => { token = t; },
};
`;

  it("agent.Articles.all() resolves to Articles.all in agent.js (shorthand property)", () => {
    const resolver = resolverOf({
      "src/agent.js": AGENT,
      "src/components/Home.js": `
import agent from "../agent";
export function load() { return agent.Articles.all(1); }
`,
    });
    expect(siteAt(resolver, "src/components/Home.js", "load")).toMatchObject({
      target: { file: "src/agent.js", symbol: "Articles.all" }, confidence: "exact", via: "object",
    });
  });

  it("a renamed property (`Labels: Tags`) resolves to the bound object", () => {
    const resolver = resolverOf({
      "src/agent.js": AGENT,
      "src/x.js": `
import api from "./agent";
export function tags() { return api.Labels.getAll(); }
`,
    });
    expect(siteAt(resolver, "src/x.js", "tags")).toMatchObject({ target: { file: "src/agent.js", symbol: "Tags.getAll" } });
  });

  it("callersOf Articles.all sees the call through the default object", () => {
    const resolver = resolverOf({
      "src/agent.js": AGENT,
      "src/Home.js": `
import agent from "./agent";
export function load() { return agent.Articles.all(1); }
`,
    });
    expect(resolver.callersOf(ref("src/agent.js", "Articles.all")).map((c) => c.from.symbol)).toEqual(["load"]);
  });

  it("follows two property levels (`export default { v1 }`, `const v1 = { Articles }`)", () => {
    const resolver = resolverOf({
      "src/agent.js": `
const Articles = { all: () => fetch("/a") };
const v1 = { Articles };
export default { v1 };
`,
      "src/Home.js": `
import agent from "./agent";
export function load() { return agent.v1.Articles.all(); }
`,
    });
    expect(siteAt(resolver, "src/Home.js", "load")).toMatchObject({ target: { file: "src/agent.js", symbol: "Articles.all" } });
  });

  it("a property bound to a non-object (or an unknown prop) does not resolve", () => {
    const resolver = resolverOf({
      "src/agent.js": `
const Articles = { all: () => fetch("/a") };
const helper = () => 1;
export default { Articles, helper };
`,
      "src/Home.js": `
import agent from "./agent";
export function a() { return agent.helper.all(); }
export function b() { return agent.Missing.all(); }
export function c() { return agent.Articles.nope(); }
`,
    });
    expect(siteAt(resolver, "src/Home.js", "a")).toBeNull();
    expect(siteAt(resolver, "src/Home.js", "b")).toBeNull();
    expect(siteAt(resolver, "src/Home.js", "c")).toBeNull();
  });

  it("a chained library receiver (`prisma.user.create()`) still resolves to nothing", () => {
    const resolver = resolverOf({
      "src/repo.ts": `export const users = { create: () => 1 };`,
      "src/svc.ts": `
import { PrismaClient } from "@prisma/client";
const prisma = new PrismaClient();
export function make() { return prisma.users.create(); }
`,
    });
    expect(siteAt(resolver, "src/svc.ts", "make")).toBeNull();
  });

  it("a same-file object of objects resolves locally", () => {
    const resolver = resolverOf({
      "src/agent.js": `
const Articles = { all: () => fetch("/a") };
const agent = { Articles };
export function load() { return agent.Articles.all(); }
`,
    });
    expect(siteAt(resolver, "src/agent.js", "load")).toMatchObject({ target: { file: "src/agent.js", symbol: "Articles.all" } });
  });
});

describe("H4: no guesses from built-in method names or test files", () => {
  it("keeps the built-in / ORM method names in one exported list", () => {
    for (const name of ["map", "filter", "forEach", "reduce", "find", "includes", "push", "get", "set", "has", "add", "delete",
      "then", "catch", "finally", "toString", "trim", "split", "replace", "startsWith", "endsWith",
      "load", "preload", "merge", "fill", "save", "create", "update", "first", "query", "where", "exec", "findOrFail", "findBy"]) {
      expect(BUILTIN_METHOD_NAMES.has(name), name).toBe(true);
    }
    expect(BUILTIN_METHOD_NAMES.has("issueInvoice")).toBe(false);
  });

  it("arr.map() with a unique repo `map` method stays unresolved (no guess)", () => {
    const resolver = resolverOf({
      "src/mappers/customer-mapper.ts": `export class CustomerMapper { map(row: unknown) { return row; } save() { return 1; } }`,
      "src/controllers/customers.ts": `
        export function list(rows: any) { return rows.map((r: any) => r.id); }
        export function store(customer: any) { return customer.save(); }
        export class C { run() { return this.repo.map(1); } other() { return this.save(); } }
      `,
    });
    expect(siteAt(resolver, "src/controllers/customers.ts", "list")).toBeNull();
    expect(siteAt(resolver, "src/controllers/customers.ts", "store")).toBeNull();
    expect(siteAt(resolver, "src/controllers/customers.ts", "C.run")).toBeNull();
    expect(siteAt(resolver, "src/controllers/customers.ts", "C.other")).toBeNull();
  });

  it("no guess when the receiver is a local array/object literal, a new of a non-repo class, or a param typed as a non-repo type", () => {
    const resolver = resolverOf({
      "src/services/invoice-service.ts": `export class InvoiceService { issueInvoice(id: number) { return id; } }`,
      "src/controllers/invoices.ts": `
        import { Queue } from "some-queue-lib";
        export function fromArray() { const ids = [1, 2]; return ids.issueInvoice(1); }
        export function fromObject() { const opts = { a: 1 }; return opts.issueInvoice(1); }
        export function fromNew() { const q = new Queue(); return q.issueInvoice(1); }
        export function fromGlobalNew() { const m = new Map(); return m.issueInvoice(1); }
        export function fromParam(q: Queue) { return q.issueInvoice(1); }
        export function fromArrayParam(ids: number[]) { return ids.issueInvoice(1); }
        export function fromStringParam(s: string) { return s.issueInvoice(1); }
        export function stillGuesses(invoiceService: any) { return invoiceService.issueInvoice(1); }
      `,
    });
    const at = (s: string) => siteAt(resolver, "src/controllers/invoices.ts", s);
    for (const s of ["fromArray", "fromObject", "fromNew", "fromGlobalNew", "fromParam", "fromArrayParam", "fromStringParam"]) {
      expect(at(s), s).toBeNull();
    }
    expect(at("stillGuesses")).toMatchObject({ target: { symbol: "InvoiceService.issueInvoice" }, confidence: "guess" });
  });

  it("a param typed as a repo class keeps the guess (the method may be inherited)", () => {
    const resolver = resolverOf({
      "src/services/invoice-service.ts": `export class InvoiceService { issueInvoice(id: number) { return id; } }`,
      "src/services/base.ts": `export class BaseService {}`,
      "src/controllers/invoices.ts": `
        import { BaseService } from "../services/base.js";
        export function run(invoiceService: BaseService) { return invoiceService.issueInvoice(1); }
      `,
    });
    expect(siteAt(resolver, "src/controllers/invoices.ts", "run")).toMatchObject({ confidence: "guess" });
  });

  it("recognises test and fixture files", () => {
    for (const f of ["test/a.ts", "src/tests/a.ts", "src/__tests__/a.ts", "fixtures/a.ts", "src/__mocks__/a.ts", "src/a.test.ts", "src/a.spec.tsx", "test/fixtures/x.js"]) {
      expect(isTestFile(f), f).toBe(true);
    }
    for (const f of ["src/a.ts", "src/testing-utils.ts", "src/contest/a.ts", "src/latest.ts"]) expect(isTestFile(f), f).toBe(false);
  });

  it("a production call that would only match a fixture's method stays unresolved", () => {
    const resolver = resolverOf({
      "test/fixtures/fake-invoices.ts": `export class FakeInvoices { issueInvoice(id: number) { return id; } }`,
      "src/controllers/invoices.ts": `export function run(svc: any) { return svc.issueInvoice(1); }`,
    });
    expect(siteAt(resolver, "src/controllers/invoices.ts", "run")).toBeNull();
  });

  it("a fixture's method does not make the production method ambiguous", () => {
    const resolver = resolverOf({
      "src/services/invoice-service.ts": `export class InvoiceService { issueInvoice(id: number) { return id; } }`,
      "src/__mocks__/invoice-service.ts": `export class InvoiceService { issueInvoice(id: number) { return 0; } }`,
      "src/controllers/invoices.ts": `export function run(invoiceService: any) { return invoiceService.issueInvoice(1); }`,
    });
    expect(siteAt(resolver, "src/controllers/invoices.ts", "run")).toMatchObject({ target: { file: "src/services/invoice-service.ts" } });
  });

  it("production code never resolves into a test file, even through an import", () => {
    const resolver = resolverOf({
      "src/__tests__/helpers.ts": `export function makeCustomer() { return 1; }`,
      "src/seed.ts": `import { makeCustomer } from "./__tests__/helpers.js"; export function seed() { return makeCustomer(); }`,
      "src/__tests__/a.test.ts": `import { makeCustomer } from "./helpers.js"; export function t() { return makeCustomer(); }`,
    });
    expect(siteAt(resolver, "src/seed.ts", "seed")).toBeNull();
    expect(siteAt(resolver, "src/__tests__/a.test.ts", "t")).toMatchObject({ target: { symbol: "makeCustomer" }, confidence: "exact" });
  });
});

describe("this inside a nested function() {} is rebound (final review §7)", () => {
  it("this.check() in a function expression inside a method is never exact via the class; an arrow keeps the class", () => {
    const r = resolverOf({
      "services/customer.ts": [
        "export class CustomerService {",
        "  saveAll(items: unknown[]) {",
        "    items.forEach(function (x) { this.checkInvoice(x); });",
        "    items.forEach((x) => this.checkInvoice(x));",
        "  }",
        "  checkInvoice(x: unknown) { return x; }",
        "}",
      ].join("\n"),
    });
    const calls = r.callsFrom(ref("services/customer.ts", "CustomerService.saveAll")).map((c) => `${c.site.line}:${c.target.symbol} (${c.confidence})`);
    expect(calls).toContain("4:CustomerService.checkInvoice (exact)");
    expect(calls.filter((c) => c.startsWith("3:")).every((c) => !c.endsWith("(exact)"))).toBe(true);
  });
});

describe("exported class instances (singletons)", () => {
  const LOOKUP = `class CustomerLookup {\n  find(id: number) { return { id }; }\n}\n`;
  const caller = (imp: string) => `${imp}\nexport class CustomersController {\n  show() { return lookup.find(1); }\n}\n`;
  const shapes: Array<[string, string, string]> = [
    ["export default new C()", `${LOOKUP}export default new CustomerLookup();`, `import lookup from "./lookup.js";`],
    ["const x = new C(); export default x", `${LOOKUP}const lookup = new CustomerLookup();\nexport default lookup;`, `import lookup from "./lookup.js";`],
    ["export const x = new C()", `${LOOKUP}export const customerLookup = new CustomerLookup();`, `import { customerLookup as lookup } from "./lookup.js";`],
    ["const x = new C(); export { x }", `${LOOKUP}const customerLookup = new CustomerLookup();\nexport { customerLookup };`, `import { customerLookup as lookup } from "./lookup.js";`],
    ["module.exports = new C()", `${LOOKUP}module.exports = new CustomerLookup();`, `const lookup = require("./lookup.js");`],
  ];
  for (const [name, lookup, imp] of shapes) {
    it(`follows an imported instance's method to its class: ${name}`, () => {
      const resolver = resolverOf({ "lookup.ts": lookup, "controller.ts": caller(imp) });
      expect(siteAt(resolver, "controller.ts", "CustomersController.show")).toMatchObject({
        target: { file: "lookup.ts", symbol: "CustomerLookup.find" }, confidence: "exact",
      });
    });
  }

  it("does not treat an instance of an imported (library) class as a repo class", () => {
    const resolver = resolverOf({
      "client.ts": `import Redis from "ioredis";\nexport default new Redis();`,
      "controller.ts": `import client from "./client.js";\nexport class C {\n  show() { return client.get("k"); }\n}\n`,
    });
    expect(siteAt(resolver, "controller.ts", "C.show")).toBeNull();
  });
});

describe("a destructured parameter of a library type", () => {
  const files = (sig: string, imp: string) => ({
    "app/Controllers/Http/InvoicesController.ts": `export default class InvoicesController {\n  public async status() { return 1; }\n}\n`,
    "app/Controllers/Http/OrdersController.ts": `${imp}\nexport default class OrdersController {\n  public async index(${sig}) { return response.status(200); }\n}\n`,
  });

  it("never guesses its method onto a same-named repo method (Adonis `{ response }: HttpContextContract`)", () => {
    const resolver = resolverOf(files("{ response }: HttpContextContract", `import type { HttpContextContract } from "@ioc:Adonis/Core/HttpContext";`));
    expect(siteAt(resolver, "app/Controllers/Http/OrdersController.ts", "OrdersController.index")).toBeNull();
  });

  it("follows `const { response } = ctx` back to the parameter's library type", () => {
    const resolver = resolverOf({
      "app/Controllers/Http/InvoicesController.ts": `export default class InvoicesController {\n  public async status() { return 1; }\n}\n`,
      "app/Services/Receipts.ts": `import type { HttpContextContract } from "@ioc:Adonis/Core/HttpContext";
export const sendReceipt = async (ctx: HttpContextContract) => {
  const { request, response } = ctx;
  return response
    .status(200);
};
`,
    });
    expect(siteAt(resolver, "app/Services/Receipts.ts", "sendReceipt")).toBeNull();
  });

  it("still guesses when the parameter's type is the repo's own or unknown", () => {
    // (0.7 §4: a class method is guessed only with a second signal — here the caller imports the class.)
    const signal = `import type InvoicesController from "./InvoicesController";`;
    for (const [sig, imp] of [["{ response }: Ctx", `${signal}\ninterface Ctx { response: any }`], ["{ response }", signal]]) {
      const resolver = resolverOf(files(sig!, imp!));
      expect(siteAt(resolver, "app/Controllers/Http/OrdersController.ts", "OrdersController.index")).toMatchObject({
        target: { symbol: "InvoicesController.status" }, confidence: "guess",
      });
    }
  });
});

describe("a receiver imported from a package", () => {
  const repo = {
    "app/Controllers/Http/OrdersController.ts": `export default class OrdersController {\n  public async ship() { return 1; }\n  public async send() { return 2; }\n}\n`,
  };

  it("never guesses its method onto a same-named repo method (`Event.emit`, `Mail.send`)", () => {
    const resolver = resolverOf({
      ...repo,
      "app/Services/Shipping.ts": `import Event from "@ioc:Adonis/Core/Event";
import Mail from "@ioc:Adonis/Addons/Mail";
export async function render() {
  await Event.emit("order:shipped", {});
  return Mail.send(() => {});
}
`,
    });
    expect(resolver.callsFrom({ repo: "api", file: "app/Services/Shipping.ts", symbol: "render" })).toEqual([]);
  });

  it("still guesses for an import codeloom cannot place (an alias or relative path it does not resolve)", () => {
    for (const spec of ["../missing/lib.js", "@/lib/store", "~/lib/store"]) {
      const resolver = resolverOf({
        ...repo,
        "app/Services/Shipping.ts": `import store from "${spec}";\nexport async function render() {\n  return store.ship();\n}\n`,
      });
      expect(siteAt(resolver, "app/Services/Shipping.ts", "render")).toMatchObject({ target: { symbol: "OrdersController.ship" }, confidence: "guess" });
    }
  });
});

describe("a receiver imported from a package: the repo's own packages and shadowing", () => {
  const SERVICE = `export class CustomerService {\n  listCustomers() { return 1; }\n}\nexport const customerService = new CustomerService();\n`;

  it("keeps the guess for an import of a workspace package of this repo (monorepo)", async () => {
    const { loadAliases } = await import("../src/indexer/resolve-imports.js");
    const repo = makeRepo({
      "package.json": JSON.stringify({ name: "demo-shop-mono", private: true, workspaces: ["packages/*"] }),
      "packages/shared/package.json": JSON.stringify({ name: "@demo/shared", main: "src/index.ts" }),
      "packages/shared/src/index.ts": SERVICE,
      "packages/api/package.json": JSON.stringify({ name: "@demo/api", dependencies: { "@demo/shared": "workspace:*" } }),
      "packages/api/src/app.ts": `import { customerService } from "@demo/shared";\nimport Event from "@ioc:Adonis/Core/Event";\nexport function list() {\n  Event.emit("x");\n  return customerService.listCustomers();\n}\n`,
    });
    const rels = ["package.json", "packages/shared/package.json", "packages/shared/src/index.ts", "packages/api/package.json", "packages/api/src/app.ts"];
    const { index, files } = repoOf(Object.fromEntries(rels.map((r) => [r, readFileSync(join(repo, r), "utf8")])));
    const resolver = createCallResolver({ repo: "api", index, files, aliases: loadAliases(repo, rels) });
    expect(resolver.callsFrom({ repo: "api", file: "packages/api/src/app.ts", symbol: "list" }).map((c) => `${c.target.symbol} ${c.confidence}`))
      .toEqual(["CustomerService.listCustomers guess"]);
  });

  it("keeps the guess for a bare import of a folder of the repo (`services/customer` with no baseUrl)", () => {
    const resolver = resolverOf({
      "src/services/customer.ts": SERVICE,
      "src/app.ts": `import { customerService } from "services/customer";\nexport function list() { return customerService.listCustomers(); }\n`,
    });
    expect(siteAt(resolver, "src/app.ts", "list")).toMatchObject({ target: { symbol: "CustomerService.listCustomers" }, confidence: "guess" });
  });

  it("keeps the guess for a field of a library type that the repo exports by that name (a decorated Request)", () => {
    for (const body of [
      `import type { Request } from "express";\nexport function list({ customerService }: Request) { return customerService.listCustomers(); }\n`,
      `import { Request } from "express";\nexport function list(req: Request) { const { customerService } = req; return customerService.listCustomers(); }\n`,
    ]) {
      const resolver = resolverOf({ "src/svc.ts": SERVICE, "src/app.ts": body });
      expect(siteAt(resolver, "src/app.ts", "list")).toMatchObject({ target: { symbol: "CustomerService.listCustomers" }, confidence: "guess" });
    }
  });

  it("does not apply to a parameter that shadows a package import", () => {
    const resolver = resolverOf({
      "src/svc.ts": SERVICE,
      "src/app.ts": `import customerService from "some-pkg";\nexport function list() { return [1].map((customerService: any) => customerService.listCustomers()); }\n`,
    });
    expect(resolver.callsFrom({ repo: "api", file: "src/app.ts", symbol: "list" }).map((c) => c.target.symbol)).toContain("CustomerService.listCustomers");
  });
});
