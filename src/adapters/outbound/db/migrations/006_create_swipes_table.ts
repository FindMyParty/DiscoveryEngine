import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("swipes")
    .addColumn("requester_id", "uuid", (col) => col.notNull())
    .addColumn("target_id", "uuid", (col) => col.notNull())
    .addColumn("liked", "boolean", (col) => col.notNull())
    .addColumn("swiped_at", "timestamptz", (col) => col.notNull().defaultTo(sql`now()`))
    .addPrimaryKeyConstraint("swipes_pkey", ["requester_id", "target_id"])
    .addCheckConstraint("swipes_not_self_check", sql`requester_id <> target_id`)
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("swipes").execute();
}
