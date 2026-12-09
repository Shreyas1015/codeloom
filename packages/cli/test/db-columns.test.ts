import { describe, expect, it } from "vitest";
import { detectDb } from "../src/adapters/db.js";
import { finalizeEndpoints, runAdapters } from "../src/adapters/run.js";
import type { ColumnDef, TableDef } from "../src/store/schemas.js";
import { ctxWith, parsed } from "./adapter-helpers.js";

const LUCID = "@adonisjs/lucid";
const tablesOf = (rel: string, code: string, ...deps: string[]) => detectDb(parsed(rel, code), ctxWith(...deps)).tables;
/** A column as one short string: `name type [null|not null] [=default] [gen] @line`. */
const col = (c: ColumnDef) => [
  c.name, c.type ?? "?", c.nullable === undefined ? "" : c.nullable ? "null" : "not null",
  c.default !== undefined ? `=${c.default}` : "", c.generated ? "gen" : "", `@${c.file ? `${c.file}:` : ""}${c.line}`,
].filter(Boolean).join(" ");
const cols = (t: TableDef | undefined) => t?.columns?.map(col);
/** Index several files as one repo and return its tables. */
const repoTables = (files: Record<string, string>, ...deps: string[]) => finalizeEndpoints(
  "demo-api", Object.entries(files).map(([rel, code]) => runAdapters(rel, code, ctxWith(...deps))),
).tables;

describe("knex / Lucid migration columns", () => {
  it("reads createTable column chains, increments and timestamps; skips index/primary/unique/foreign", () => {
    const [t] = tablesOf("database/migrations/1_customers.ts", `
      import { BaseSchema } from "@adonisjs/lucid/schema";
      export default class extends BaseSchema {
        async up() {
          this.schema.createTable("customers", (table) => {
            table.bigIncrements("id")
            table.string("name", 40).notNullable()
            table.string("email").nullable().unique()
            table.decimal("credit", 12, 2).defaultTo(0)
            table.integer("version").notNullable().defaultTo(1)
            table.string("status", 12).notNullable().defaultTo("open") // open | closed
            table.enum("tier", ["gold", "silver"])
            table.specificType("tags", "text[]")
            table.timestamp("created_at", { useTz: true }).notNullable().defaultTo(this.now())
            table.bigInteger("owner_id").unsigned().notNullable().references("id").inTable("users").onDelete("CASCADE")
            table.index(["name"])
            table.primary(["id"])
            table.unique(["email"])
            table.foreign("owner_id").references("users.id")
          })
        }
        async down() { this.schema.dropTable("customers") }
      }
    `, LUCID);
    expect(t?.name).toBe("customers");
    expect(cols(t)).toEqual([
      "id bigIncrements not null @6",
      "name string(40) not null @7",
      "email string null @8",
      "credit decimal(12,2) null =0 @9",
      "version integer not null =1 @10",
      "status string(12) not null =open @11",
      "tier enum(gold|silver) null @12",
      "tags text[] null @13",
      "created_at timestamp not null =now() @14",
      "owner_id bigInteger not null @15",
    ]);
  });

  it("reads knex exports.up and a function callback; a table name from this.tableName", () => {
    const [a] = tablesOf("migrations/2_invoices.js", `
      exports.up = function (knex) {
        return knex.schema.createTable("invoices", function (t) {
          t.increments();
          t.integer("customer_id").notNullable();
          t.timestamps();
        });
      };
      exports.down = (knex) => knex.schema.dropTable("invoices");
    `, "knex");
    expect(cols(a)).toEqual(["id increments not null @4", "customer_id integer not null @5", "created_at datetime null @6", "updated_at datetime null @6"]);
    const [b] = tablesOf("database/migrations/3_orders.ts", `
      export default class extends BaseSchema {
        protected tableName = "orders"
        async up() { this.schema.createTable(this.tableName, (table) => { table.increments("id") }) }
      }
    `, LUCID);
    expect(b?.name).toBe("orders");
    expect(cols(b)).toEqual(["id increments not null @4"]);
  });

  it("leaves columns unknown when the callback does something it cannot read", () => {
    const [t] = tablesOf("database/migrations/4_x.ts", `
      export default class extends BaseSchema {
        async up() {
          this.schema.createTable("customers", (table) => {
            table.increments("id")
            addStamps(table)
          })
        }
      }
    `, LUCID);
    expect(t?.name).toBe("customers");
    expect(t?.columns).toBeUndefined();
  });

  it("follows a same-file helper the callback passes the table to", () => {
    const [t] = tablesOf("database/migrations/6_x.ts", `
      export default class extends BaseSchema {
        async up() {
          const stamps = (table: any) => {
            table.timestamp("created_at", { useTz: true }).notNullable()
          }
          this.schema.createTable("customers", (table) => {
            table.increments("id")
            stamps(table)
          })
        }
      }
    `, LUCID);
    expect(cols(t)).toEqual(["id increments not null @8", "created_at timestamp not null @5"]);
  });

  it("an empty createTable is known to have no columns", () => {
    const [t] = tablesOf("database/migrations/5_x.ts", `this.schema.createTable("empty_things", (table) => {})`, LUCID);
    expect(t?.columns).toEqual([]);
  });

  it("follows later alterTable adds, drops, renames and .alter() across files; down() is ignored", () => {
    const tables = repoTables({
      "database/migrations/1_customers.ts": `
        export default class extends BaseSchema {
          async up() {
            this.schema.createTable("customers", (table) => {
              table.increments("id")
              table.string("name", 40).notNullable()
              table.string("fax").nullable()
              table.integer("credit")
            })
          }
          async down() { this.schema.dropTable("customers") }
        }`,
      "database/migrations/2_add_email.ts": `
        export default class extends BaseSchema {
          protected tableName = "customers"
          async up() {
            this.schema.alterTable(this.tableName, (table) => {
              table.string("email", 120).nullable()
              table.dropColumn("fax")
              table.renameColumn("name", "full_name")
              table.bigInteger("credit").notNullable().alter()
              table.index(["email"])
            })
          }
          async down() {
            this.schema.alterTable(this.tableName, (table) => {
              table.dropColumn("email")
              table.string("fax")
            })
          }
        }`,
    }, LUCID);
    const t = tables.find((x) => x.name === "customers");
    expect(t?.file).toBe("database/migrations/1_customers.ts");
    expect(cols(t)).toEqual([
      "id increments not null @5",
      "full_name string(40) not null @6",
      "credit bigInteger not null @8",
      "email string(120) null @database/migrations/2_add_email.ts:6",
    ]);
    expect(t?.alters).toEqual([{ file: "database/migrations/2_add_email.ts", line: 5, columns: [
      { name: "email", type: "string(120)", nullable: true, line: 6 },
    ] }]);
  });

  it("a table only altered in the repo is listed with its alters and unknown columns", () => {
    const tables = repoTables({
      "database/migrations/9_add_note.ts": `
        export default class extends BaseSchema {
          async up() { this.schema.alterTable("orders", (table) => { table.text("note") }) }
        }`,
    }, LUCID);
    expect(tables).toEqual([{
      name: "orders", file: "database/migrations/9_add_note.ts", line: 3, source: "migration",
      alters: [{ file: "database/migrations/9_add_note.ts", line: 3, columns: [{ name: "note", type: "text", nullable: true, line: 3 }] }],
    }]);
  });
});

describe("raw SQL DDL columns", () => {
  it("reads CREATE TABLE in a .sql file: types, NOT NULL, defaults, generated, CHECK enums; skips constraints", () => {
    const [t] = tablesOf("db/schema.sql", [
      "-- demo schema",
      "CREATE TABLE IF NOT EXISTS public.invoices (",
      "  id bigserial PRIMARY KEY,",
      "  customer_id bigint NOT NULL REFERENCES customers (id),",
      "  status text NOT NULL DEFAULT 'Open' CHECK (status IN ('Open','Paid')),",
      "  total_c bigint, paid_c bigint,",
      "  due_c bigint GENERATED ALWAYS AS (COALESCE(total_c, 0) - COALESCE(paid_c, 0)) STORED,",
      "  seq bigint GENERATED BY DEFAULT AS IDENTITY,",
      "  rate numeric(12,6),",
      "  created_at timestamp with time zone DEFAULT now(),",
      "  \"note\" text NULL,",
      "  CONSTRAINT invoices_total CHECK (total_c >= 0),",
      "  UNIQUE (id, customer_id),",
      "  FOREIGN KEY (customer_id) REFERENCES customers (id)",
      ");",
    ].join("\n"));
    expect(t?.name).toBe("invoices");
    expect(t?.line).toBe(2);
    expect(cols(t)).toEqual([
      "id bigserial not null @3",
      "customer_id bigint not null @4",
      "status enum(Open|Paid) not null =Open @5",
      "total_c bigint null @6",
      "paid_c bigint null @6",
      "due_c bigint null gen @7",
      "seq bigint not null @8",
      "rate numeric(12,6) null @9",
      "created_at timestamp with time zone null =now() @10",
      "note text null @11",
    ]);
  });

  it("a CREATE TABLE without a column list keeps its columns unknown", () => {
    const [t] = tablesOf("db/x.sql", "CREATE TABLE invoices_copy AS SELECT * FROM invoices;");
    expect(t?.name).toBe("invoices_copy");
    expect(t?.columns).toBeUndefined();
  });

  it("follows ALTER TABLE ADD / DROP / RENAME / ALTER COLUMN in later .sql files", () => {
    const tables = repoTables({
      "db/001_orders.sql": "CREATE TABLE orders (id serial PRIMARY KEY, note text, fax text, total int);",
      "db/002_more.sql": [
        "ALTER TABLE orders ADD COLUMN shipped_at timestamptz, ADD COLUMN IF NOT EXISTS carrier varchar(40) NOT NULL DEFAULT 'post';",
        "ALTER TABLE ONLY orders DROP COLUMN IF EXISTS fax, ADD CONSTRAINT orders_total CHECK (total > 0);",
        "ALTER TABLE orders RENAME COLUMN note TO remarks;",
        "ALTER TABLE orders ALTER COLUMN total TYPE bigint USING total::bigint, ALTER COLUMN total SET NOT NULL;",
      ].join("\n"),
    });
    const t = tables.find((x) => x.name === "orders");
    expect(cols(t)).toEqual([
      "id serial not null @1",
      "remarks text null @1",
      "total bigint not null @1",
      "shipped_at timestamptz null @db/002_more.sql:1",
      "carrier varchar(40) not null =post @db/002_more.sql:1",
    ]);
    expect(t?.alters?.map((a) => `${a.file}:${a.line} ${a.columns.map((c) => c.name).join(",")}`)).toEqual(["db/002_more.sql:1 shipped_at,carrier"]);
  });

  it("reads CREATE TABLE inside schema.raw template literals, expanding a same-file shared-columns const", () => {
    const [t] = tablesOf("database/migrations/1_invoices.ts", `
const STAMPS = \`
  extra jsonb NOT NULL DEFAULT '{}'::jsonb,
  version int NOT NULL DEFAULT 1,
  created_by text, updated_by text\`

export default class extends BaseSchema {
  async up() {
    this.schema.raw(\`
      CREATE TABLE invoices (
        id text PRIMARY KEY, customer_id text NOT NULL,
        status text NOT NULL DEFAULT 'Open' CHECK (status IN ('Open','Paid')),
        remarks text, \${STAMPS},
        UNIQUE (id, customer_id))
    \`)
  }
  async down() { this.schema.raw("DROP TABLE invoices") }
}`, LUCID);
    expect(t?.name).toBe("invoices");
    expect(t?.line).toBe(10);
    expect(cols(t)).toEqual([
      "id text not null @11",
      "customer_id text not null @11",
      "status enum(Open|Paid) not null =Open @12",
      "remarks text null @13",
      "extra jsonb not null ='{}'::jsonb @3",
      "version int not null =1 @4",
      "created_by text null @5",
      "updated_by text null @5",
    ]);
  });

  it("an interpolation it cannot read makes the columns unknown, or skips a table it cannot name", () => {
    const tables = tablesOf("database/migrations/2_x.ts", `
      import { STAMPS } from "./stamps"
      export default class extends BaseSchema {
        async up() {
          await this.db.rawQuery(\`CREATE TABLE orders (id int, \${STAMPS})\`)
          await this.db.rawQuery(\`CREATE TABLE \${name} (id int)\`)
        }
      }`, LUCID);
    expect(tables.map((t) => [t.name, t.columns])).toEqual([["orders", undefined]]);
  });

  it("raw ALTER TABLE in a TS migration (with this.tableName) is a change; in down() it is ignored", () => {
    const tables = repoTables({
      "database/migrations/1_customers.ts": `this.schema.createTable("customers", (table) => { table.increments("id") })`,
      "database/migrations/2_customers_email.ts": `
        export default class extends BaseSchema {
          protected tableName = "customers"
          async up() { this.schema.raw(\`ALTER TABLE \${this.tableName} ADD COLUMN email text NOT NULL\`) }
          async down() { this.schema.raw("ALTER TABLE customers DROP COLUMN id") }
        }`,
    }, LUCID);
    expect(cols(tables.find((x) => x.name === "customers"))).toEqual([
      "id increments not null @1",
      "email text not null @database/migrations/2_customers_email.ts:4",
    ]);
  });
});

describe("schema and model columns", () => {
  it("reads Prisma model fields: @map, optional, defaults, @db types, enums; relations are not columns", () => {
    const [t] = tablesOf("prisma/schema.prisma", [
      "enum InvoiceStatus {",
      "  Open",
      "  Paid",
      "}",
      "model Invoice {",
      "  id         Int      @id @default(autoincrement())",
      "  customerId Int      @map(\"customer_id\")",
      "  customer   Customer @relation(fields: [customerId], references: [id])",
      "  status     InvoiceStatus @default(Open)",
      "  note       String?  @db.VarChar(200)",
      "  tags       String[]",
      "  createdAt  DateTime @default(now()) @map(\"created_at\")",
      "  // a comment",
      "  @@map(\"invoices\")",
      "}",
      "model Customer {",
      "  id Int @id",
      "}",
    ].join("\n"));
    expect(t?.name).toBe("invoices");
    expect(cols(t)).toEqual([
      "id Int not null =autoincrement() @6",
      "customer_id Int not null @7",
      "status enum(Open|Paid) not null =Open @9",
      "note VarChar(200) null @10",
      "tags String[] not null @11",
      "created_at DateTime not null =now() @12",
    ]);
  });

  it("a Prisma field whose type it does not know leaves the columns unknown", () => {
    const [t] = tablesOf("prisma/schema.prisma", "model Order {\n  id Int @id\n  shipTo Address\n}\n");
    expect(t?.columns).toBeUndefined();
  });

  it("reads Drizzle table objects", () => {
    const [t] = tablesOf("src/db/schema.ts", `
      import { pgTable, pgEnum, serial, varchar, integer, timestamp, numeric } from "drizzle-orm/pg-core";
      export const statusEnum = pgEnum("invoice_status", ["open", "paid"]);
      export const invoices = pgTable("invoices", {
        id: serial("id").primaryKey(),
        customerId: integer("customer_id").notNull().references(() => customers.id),
        status: statusEnum("status").default("open").notNull(),
        note: varchar("note", { length: 200 }),
        rate: numeric("rate", { precision: 12, scale: 6 }),
        createdAt: timestamp("created_at").defaultNow(),
        total: integer(),
      });
    `, "drizzle-orm");
    expect(cols(t)).toEqual([
      "id serial not null @5",
      "customer_id integer not null @6",
      "status enum(open|paid) not null =open @7",
      "note varchar(200) null @8",
      "rate numeric(12,6) null @9",
      "created_at timestamp null =now() @10",
      "total integer null @11",
    ]);
    const [u] = tablesOf("src/db/schema2.ts", `export const orders = pgTable("orders", { customerId: integer() });`, "drizzle-orm");
    expect(u?.columns).toBeUndefined();
  });

  it("reads TypeORM @Column / @PrimaryGeneratedColumn / @JoinColumn into the entity's table", () => {
    const tables = repoTables({
      "src/entities/invoice.ts": `
        import { Entity, Column, PrimaryGeneratedColumn, ManyToOne, JoinColumn, OneToMany, CreateDateColumn } from "typeorm";
        @Entity("invoices")
        export class Invoice {
          @PrimaryGeneratedColumn() id: number;
          @Column({ type: "varchar", length: 40, nullable: true }) number: string;
          @Column("int", { default: 0 }) total: number;
          @Column({ name: "paid_at", nullable: true }) paidAt: Date;
          @ManyToOne(() => Customer) @JoinColumn({ name: "customer_id" }) customer: Customer;
          @OneToMany(() => Line, (l) => l.invoice) lines: Line[];
          @CreateDateColumn() createdAt: Date;
          helper = 1;
        }`,
      "src/entities/order.ts": `
        @Entity()
        export class Order {
          @PrimaryGeneratedColumn() id: number;
          @ManyToOne(() => Customer) customer: Customer;
        }`,
    }, "typeorm");
    expect(cols(tables.find((t) => t.name === "invoices"))).toEqual([
      "id ? not null @5",
      "number varchar(40) null @6",
      "total int not null =0 @7",
      "paid_at ? null @8",
      "customer_id ? null @9",
      "createdAt ? not null @11",
    ]);
    expect(tables.find((t) => t.name === "order")?.columns).toBeUndefined();
  });

  it("reads Lucid model @column names (snake_case unless columnName), only for a plain BaseModel", () => {
    const tables = repoTables({
      "app/models/customer.ts": `
        import { BaseModel, column } from "@adonisjs/lucid/orm";
        export default class Customer extends BaseModel {
          @column({ isPrimary: true }) declare id: number
          @column() declare fullName: string
          @column({ columnName: "mail" }) declare email: string
          @column.dateTime({ autoCreate: true }) declare createdAt: DateTime
          @computed() get label() { return "" }
        }`,
      "app/models/order.ts": `
        import { BaseModel, column } from "@adonisjs/lucid/orm";
        export default class Order extends compose(BaseModel, SoftDeletes) {
          @column() declare id: number
        }`,
    }, LUCID);
    expect(cols(tables.find((t) => t.name === "customers"))).toEqual([
      "id ? @4", "full_name ? @5", "mail ? @6", "created_at datetime @7",
    ]);
    expect(tables.find((t) => t.name === "orders")?.columns).toBeUndefined();
  });

  it("reads Mongoose schema paths, with _id, timestamps and __v", () => {
    const tables = repoTables({
      "src/models/customer.ts": `
        import mongoose, { Schema } from "mongoose";
        const customerSchema = new Schema({
          name: { type: String, required: true },
          email: String,
          address: { city: String, zip: { type: String, default: "000" } },
          tags: [String],
        }, { timestamps: true });
        export const Customer = mongoose.model("Customer", customerSchema);
      `,
    }, "mongoose");
    expect(cols(tables.find((t) => t.name === "customers"))).toEqual([
      "_id ObjectId @3", "name String not null @4", "email String @5", "address.city String @6", "address.zip String =000 @6",
      "tags [String] @7", "createdAt Date @8", "updatedAt Date @8", "__v Number @3",
    ]);
  });
});

describe("DbAccess.columns", () => {
  const accessCols = (rel: string, code: string, ...deps: string[]) =>
    detectDb(parsed(rel, code), ctxWith(...deps)).dbAccess.map((a) => `${a.op} ${a.table ?? `model:${a.model}`}: ${(a.columns ?? ["?"]).join(",")}`);

  it("reads literal keys and column names along a query-builder chain", () => {
    expect(accessCols("app/services/invoice_service.ts", `
      import db from "@adonisjs/lucid/services/db";
      export class InvoiceService {
        async save(trx: any, id: number, by: string, data: any) {
          await trx.table("invoices").insert({ customer_id: 1, status: "Open", "total_c": 5, created_by: by, ...data })
          await trx.from("invoices").where("id", id).whereNull("deleted_at").update({ deleted_at: new Date(), updated_by: by })
          await db.from("invoices as i").where({ customer_id: 1, "i.status": "Open" }).select("i.id", "total_c as total", db.raw("now()")).orderBy("created_at")
          await db.from("invoices").whereIn("status", ["Open"]).max("version as v").count("* as n").first()
          await db.from("invoices").join("customers as c", "c.id", "invoices.customer_id").select("c.name", "invoices.total_c", "status")
          await db.from("orders").where((q: any) => q.where("x", 1))
        }
      }
    `, LUCID)).toEqual([
      "insert invoices: customer_id,status,total_c,created_by",
      "update invoices: id,deleted_at,updated_by",
      "read invoices: customer_id,status,id,total_c,created_at",
      "read invoices: status,version",
      "read customers: ?",
      "read invoices: total_c",
      "read orders: ?",
    ]);
  });

  it("reads Lucid model create / findBy / query chains (snake_case keys) and knex('t') calls", () => {
    expect(accessCols("app/services/customer_service.ts", `
      import Customer from "#models/customer";
      export const a = () => Customer.create({ fullName: "A", email: "a@x" })
      export const b = () => Customer.findBy("email", "a@x")
      export const c = () => Customer.query().where("isActive", true).update({ lastSeenAt: null })
      export const d = () => Customer.updateOrCreate({ email: "a@x" }, { fullName: "B" })
    `, LUCID)).toEqual([
      "insert model:Customer: full_name,email",
      "read model:Customer: email",
      "update model:Customer: is_active,last_seen_at",
      "update model:Customer: email,full_name",
    ]);
    expect(accessCols("src/orders.js", `export const f = (knex) => knex("orders").where("id", 1).update({ status: "paid" });`, "knex"))
      .toEqual(["update orders: id,status"]);
  });

  it("reads Prisma data / where / select keys, mapped to @map column names", () => {
    const files = {
      "prisma/schema.prisma": "model Invoice {\n  id Int @id\n  customerId Int @map(\"customer_id\")\n  total Int\n  customer Customer @relation(fields: [customerId], references: [id])\n  @@map(\"invoices\")\n}\nmodel Customer {\n  id Int @id\n}\n",
      "src/invoices.ts": `
        export const f = (prisma: any) => prisma.invoice.create({ data: { customerId: 1, total: 5, customer: { connect: { id: 1 } } }, select: { id: true } })
        export const g = (prisma: any) => prisma.invoice.findMany({ where: { total: { gt: 5 }, OR: [{ id: 1 }] } })
      `,
    };
    const access = finalizeEndpoints("demo-api", Object.entries(files).map(([rel, code]) => runAdapters(rel, code, ctxWith("@prisma/client")))).dbAccess;
    expect(access.map((a) => `${a.op} ${a.table}: ${(a.columns ?? ["?"]).join(",")}`)).toEqual([
      "insert invoices: customer_id,total,id",
      "read invoices: total",
    ]);
  });

  it("reads raw SQL INSERT column lists, UPDATE SET targets and simple SELECT lists", () => {
    expect(accessCols("src/sql.ts", `
      export const a = (db: any) => db.query("INSERT INTO invoices (customer_id, total_c) VALUES ($1, $2)")
      export const b = (db: any) => db.query("UPDATE invoices SET status = 'Paid', paid_on = now(), (a, b) = (1, 2) WHERE id = $1")
      export const c = (db: any) => db.query("SELECT id, i.total_c, status AS s, count(*) FROM invoices i WHERE id = $1")
      export const d = (db: any) => db.query("SELECT * FROM invoices")
      export const e = (db: any) => db.query("SELECT c.name, i.id FROM invoices i JOIN customers c ON c.id = i.customer_id")
    `, "pg")).toEqual([
      "insert invoices: customer_id,total_c",
      "update invoices: status,paid_on",
      "read invoices: id,total_c,status",
      "read invoices: ?",
      "read invoices: ?",
      "read customers: ?",
    ]);
  });
});
